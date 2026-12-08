"""Concurrency + de-dup gate for the docling path of ``POST /files/parse``.

Why this exists: docling layout/TableFormer inference saturates all CPU
for minutes per large PDF. Without a gate, N simultaneous big uploads (or
one upload + its gateway retries) each spawn a full conversion and grind
each other to a halt.

What it does:
* ``DOCLING_MAX_CONCURRENCY`` (default 1): at most this many docling
  conversions run at once; the rest wait.
* ``DOCLING_QUEUE_TIMEOUT_SECS`` (default 120): waiting longer than this
  raises ``TimeoutError`` (mapped to HTTP 503 with a ``Retry-After`` hint)
  so the gateway treats it as backoff-and-retry instead of piling on.
* In-flight de-dup: concurrent requests for the same key share one run
  instead of running it twice, including ``engine`` in the key so a
  ``fast`` caller can never inherit a ``docling`` result or vice versa.
* Result cache: a finished conversion is kept for ``DOCLING_RESULT_TTL_SECS``
  (default 5400 = 90 min, covers the 45-min gateway enhance timeout plus the
  sweeper orphan horizon) so a retry after a gateway timeout reuses the
  artifacts instead of re-running docling. Bounded (``DOCLING_RESULT_CACHE_MAX``
  entries, results over ~2 MB are not cached); entries are keyed by content
  addressing inputs ((bucket, key, mime, include_json, engine)), so no
  cross-tenant or cross-file leakage is possible. Served hits carry
  ``cached: True`` in the result for observability.
  (``engine="fast"`` never enters this gate — it holds no semaphore.)

Cancellation safety: the conversion runs as a detached ``asyncio.Task``,
independent of any single request. A waiter that disconnects only stops
waiting (via ``asyncio.shield``); it can neither cancel the shared work
nor release the semaphore early — the permit is released by the task's own
``finally`` when the conversion truly finishes. Queue-timeout accounting
happens inside that task (wait_for around acquire), so a timed-out waiter
leaves no broken semaphore state behind.

What it deliberately does NOT do: preemptively kill a running conversion
when the client disconnects. ``asyncio.to_thread`` threads cannot be
killed safely from asyncio, and docling has no cancellation hook. The
bounded waste is at most one stray run (concurrency cap 1 + dedup), which
is cheaper than the alternative — a dedicated worker process would need
the multi-GB model reloaded per restart (the Dockerfile prewarm only
caches weights on disk; each process still pays load time + RAM), plus
IPC for multi-MB file bytes and crash recovery. If stray runs ever become
a real problem, that worker-process design is the documented next step,
not thread killing.
"""

from __future__ import annotations

import asyncio
import logging
import os
import time
from typing import Any, Awaitable, Callable, Dict, Hashable, Tuple

logger = logging.getLogger(__name__)

DOCLING_MAX_CONCURRENCY_ENV = "DOCLING_MAX_CONCURRENCY"
DOCLING_QUEUE_TIMEOUT_ENV = "DOCLING_QUEUE_TIMEOUT_SECS"
DOCLING_RESULT_TTL_ENV = "DOCLING_RESULT_TTL_SECS"
DOCLING_RESULT_CACHE_MAX_ENV = "DOCLING_RESULT_CACHE_MAX"

DOCLING_RESULT_TTL_DEFAULT = 5400.0
DOCLING_RESULT_CACHE_MAX_DEFAULT = 4
DOCLING_RESULT_CACHE_MAX_BYTES_ENV = "DOCLING_RESULT_CACHE_MAX_BYTES"
#: Results larger than this are not cached in memory (docling native JSON
#: for huge documents can be tens of MB; the TTL cache is a retry aid, not
#: storage). S3-persisted results bypass this cap — see files/parse.py.
DOCLING_RESULT_CACHE_MAX_BYTES_DEFAULT = 16 * 1024 * 1024


def max_concurrency() -> int:
    try:
        return max(1, int(os.environ.get(DOCLING_MAX_CONCURRENCY_ENV, "") or 1))
    except ValueError:
        return 1


def queue_timeout_secs() -> float:
    try:
        return max(1.0, float(os.environ.get(DOCLING_QUEUE_TIMEOUT_ENV, "") or 120))
    except ValueError:
        return 120.0


def _result_ttl_secs() -> float:
    try:
        return max(60.0, float(os.environ.get(DOCLING_RESULT_TTL_ENV, "") or DOCLING_RESULT_TTL_DEFAULT))
    except ValueError:
        return DOCLING_RESULT_TTL_DEFAULT


def _result_cache_max() -> int:
    try:
        return max(1, int(os.environ.get(DOCLING_RESULT_CACHE_MAX_ENV, "") or DOCLING_RESULT_CACHE_MAX_DEFAULT))
    except ValueError:
        return DOCLING_RESULT_CACHE_MAX_DEFAULT


def _result_cache_max_bytes() -> int:
    try:
        return max(
            1024,
            int(os.environ.get(DOCLING_RESULT_CACHE_MAX_BYTES_ENV, "") or DOCLING_RESULT_CACHE_MAX_BYTES_DEFAULT),
        )
    except ValueError:
        return DOCLING_RESULT_CACHE_MAX_BYTES_DEFAULT


_semaphore: asyncio.Semaphore | None = None
_in_flight: Dict[Hashable, "asyncio.Future[Any]"] = {}
# key -> (expires_at_monotonic, result). Completed docling outputs only;
# failures are never cached (a retry must actually retry).
_result_cache: Dict[Hashable, Tuple[float, Any]] = {}


def _get_semaphore() -> asyncio.Semaphore:
    global _semaphore
    if _semaphore is None:
        _semaphore = asyncio.Semaphore(max_concurrency())
    return _semaphore


def _cache_get(key: Hashable) -> Any | None:
    entry = _result_cache.get(key)
    if entry is None:
        return None
    expires_at, result = entry
    if expires_at <= time.monotonic():
        _result_cache.pop(key, None)
        return None
    if isinstance(result, dict):
        return {**result, "cached": True}
    return result


def _cache_put(key: Hashable, result: Any) -> None:
    # Size-guard the in-memory cache without materializing str(result)
    # for multi-MB docling JSON (str() would duplicate the payload). Use
    # the known large fields: text + docling_json dominate the size.
    try:
        if isinstance(result, dict):
            approx = 0
            for field in ("text", "docling_json"):
                value = result.get(field)
                if isinstance(value, str):
                    approx += len(value)
            # Fallback for unexpected shapes: single json.dumps, not str().
            if approx == 0:
                import json as _json

                approx = len(_json.dumps(result, ensure_ascii=False))
        else:
            import json as _json

            approx = len(_json.dumps(result, ensure_ascii=False))
    except Exception:
        return
    if approx > _result_cache_max_bytes():
        return
    while len(_result_cache) >= _result_cache_max():
        oldest = min(_result_cache, key=lambda k: _result_cache[k][0])
        _result_cache.pop(oldest, None)
    _result_cache[key] = (time.monotonic() + _result_ttl_secs(), result)


async def _run_guarded(key: Hashable, fn: Callable[[], Awaitable[Any]]) -> Any:
    """The shared unit of work: acquire, convert, release, cache.

    Runs detached from any single waiter — cancellation of a waiter never
    reaches this coroutine. The semaphore is released here, exactly once,
    when the conversion truly finishes.
    """
    sem = _get_semaphore()
    try:
        try:
            await asyncio.wait_for(sem.acquire(), timeout=queue_timeout_secs())
        except (asyncio.TimeoutError, TimeoutError) as e:
            raise TimeoutError(
                "Docling overloaded: too many concurrent conversions, retry shortly."
            ) from e
        try:
            result = await fn()
        finally:
            sem.release()
    except BaseException:
        raise
    # Cache before detaching waiters: a request arriving in this window
    # must see the result, not start a duplicate conversion.
    _cache_put(key, result)
    return result


def _detach(key: Hashable, task: "asyncio.Task[Any]") -> None:
    """Done-callback: forget the task and silence orphaned failures.

    Runs exactly once per task, after completion. Popping the map here
    (not in any waiter path) is what keeps a cancelled waiter from
    releasing the semaphore early or orphaning the shared result.
    ``task.exception()`` marks the outcome retrieved so a run whose
    waiters all detached does not log "exception was never retrieved"
    (harmless when a waiter already consumed it via shield).
    """
    if _in_flight.get(key) is task:
        _in_flight.pop(key, None)
    if task.done() and not task.cancelled():
        try:
            task.exception()
        except asyncio.CancelledError:
            pass


async def run_gated(key: Hashable, fn: Callable[[], Awaitable[Any]]) -> Any:
    """Run ``fn`` under the docling gate, de-duplicated by ``key``.

    Concurrent callers with an equal key await the same task: the
    conversion executes exactly once. A cancelled waiter only stops
    waiting — the shared work and the semaphore are unaffected (the
    permit is released when the conversion truly finishes, never by a
    departing waiter). Raises ``TimeoutError`` (mapped to HTTP 503) when
    the queue wait exceeds the timeout.
    """
    cached = _cache_get(key)
    if cached is not None:
        logger.debug("docling gate cache hit", extra={"key": str(key)[:120]})
        return cached
    existing = _in_flight.get(key)
    if existing is not None:
        return await asyncio.shield(existing)
    task = asyncio.ensure_future(_run_guarded(key, fn))
    _in_flight[key] = task
    task.add_done_callback(lambda t: _detach(key, t))
    try:
        return await asyncio.shield(task)
    except BaseException:
        # Detach only: the shared task keeps running for other waiters.
        raise


def gate_key(
    bucket: str, key: str, mime: str, include_json: bool, engine: str = "auto", ocr: bool = False
) -> Tuple[str, str, str, bool, str, bool]:
    # P3: ocr is part of the identity — an OCR run must never share (or
    # poison) the non-OCR in-flight run / cached result for the same file.
    return (bucket, key, mime, include_json, engine, ocr)


def reset_for_tests() -> None:
    """Drop gate state (tests only — never call in serving code)."""
    globals()["_semaphore"] = None
    _in_flight.clear()
    _result_cache.clear()
