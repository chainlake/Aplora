"""chainlake-connector API server.

Two core endpoints:
  GET  /connectors/types   → supported DB types with parameter schemas
  POST /connectors/test    → test a database connection
  POST /connectors/execute → execute a read-only SQL query
"""

from __future__ import annotations

import asyncio
import logging
import os
import re
from typing import Any, Dict, List

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field
from sqlalchemy import text as sa_text

from .connectors.registry import get_registry
from .files.docling_gate import gate_key, queue_timeout_secs, run_gated
from .files.parse import (
    DOCUMENT_MIMES,
    PREVIEW_CONVERT_MIMES,
    convert_office_to_pdf,
    normalize_mime,
    parse_table,
)
from .files.s3 import build_s3_secret_statements, ensure_httpfs_loaded
from .files import ssrf as ssrf_module
from .files import web as web_module
from .files.transform import (
    InputLimitError,
    MaterializeRequest,
    MaterializeResponse,
    MissingSourceError,
    OperationTimeoutError,
    OutputLimitError,
    OutputCleanupError,
    PreviewRequest,
    PreviewResponse,
    ProfileRequest,
    ProfileResponse,
    materialize as materialize_transform,
    preview as preview_transform,
    profile as profile_sources,
)

logger = logging.getLogger(__name__)

app = FastAPI(
    title="chainlake-connector",
    version="0.1.0",
    description="Lightweight DB connector bridge for chainlake-console/gateway",
)

_INTERNAL_TOKEN = os.environ.get("CONNECTOR_INTERNAL_TOKEN")
if not _INTERNAL_TOKEN:
    # Previously this service had NO authentication of its own at all and
    # relied entirely on network topology (only gateway should be able to
    # reach it) — that assumption broke silently when a Cloudflare Tunnel
    # ingress rule made this service briefly reachable from the public
    # internet. This env
    # var is the app-level backstop so a topology mistake like that one
    # isn't the only thing standing between /connectors/execute (accepts
    # caller-supplied DB host/port/credentials) and the open internet.
    # Unset = warn and allow everything through, so local dev isn't broken
    # by default — but this MUST be set before any environment that could
    # plausibly be reachable from anywhere but the gateway pod.
    logger.warning(
        "CONNECTOR_INTERNAL_TOKEN is not set — every endpoint except /health is "
        "unauthenticated. Set it in every environment reachable from outside "
        "the gateway pod."
    )


@app.middleware("http")
async def require_internal_token(request: Request, call_next):
    if _INTERNAL_TOKEN and request.url.path != "/health":
        if request.headers.get("X-Internal-Token") != _INTERNAL_TOKEN:
            # NOTE: raising HTTPException here would NOT be caught cleanly —
            # FastAPI's exception handling wraps route handlers, not
            # middleware, so it would surface as an unhandled 500 instead of
            # a 401. Returning a JSONResponse directly is the correct
            # pattern for auth checks implemented as middleware.
            return JSONResponse(status_code=401, content={"detail": "Missing or invalid internal token."})
    return await call_next(request)


# ------------------------------------------------------------------
#  Request / Response models
# ------------------------------------------------------------------


class ConnectorTypeModel(BaseModel):
    name: str
    label: str
    parameters: List[Dict[str, Any]]
    supports_schemas: bool = False
    supports_catalogs: bool = False


class TestConnectionRequest(BaseModel):
    type: str = Field(..., description="Database type, e.g. mysql, postgresql")
    parameters: Dict[str, Any] = Field(
        ..., description="Connection parameters: host, port, user, password, database"
    )


class ExecuteQueryRequest(BaseModel):
    type: str = Field(..., description="Database type")
    parameters: Dict[str, Any] = Field(
        ..., description="Connection parameters"
    )
    sql: str = Field(..., description="SQL query to execute (SELECT only)")
    # Ordered bind-parameter values forwarded by the gateway (e.g. metric filter
    # values). The gateway emits positional `?` placeholders in `sql`; this bag
    # carries the corresponding values in the same order. It is intentionally
    # optional so legacy / inlined callers keep working. Pydantic silently drops
    # any body field that is not declared here — which is exactly the bug this
    # fix addresses, so do not remove the declaration.
    query_params: List[Any] | None = Field(
        None, description="Ordered bind-parameter values matching the '?' placeholders in sql"
    )
    # Batch-3 memory-exhaustion guard: server-side row cap for /execute.
    # The gateway LIMITs its own explorer queries, but direct/internal
    # callers had no bound while rows are fully materialized. The effective
    # cap is min(max_rows, CONNECTOR_MAX_ROWS); over-cap tails are dropped
    # and reported via truncated=true (row_count counts returned rows).
    max_rows: int | None = Field(
        None, description="Per-request row cap (clamped to CONNECTOR_MAX_ROWS)"
    )


#: Default server-side row cap for /connectors/execute (memory guard).
CONNECTOR_MAX_ROWS_DEFAULT = 100_000


def effective_max_rows(limit: int | None) -> int:
    """Resolve the applicable row cap. Env misconfiguration fails closed
    to the default rather than to unlimited."""
    try:
        env_cap = int(os.environ.get("CONNECTOR_MAX_ROWS", str(CONNECTOR_MAX_ROWS_DEFAULT)))
    except (TypeError, ValueError):
        env_cap = CONNECTOR_MAX_ROWS_DEFAULT
    env_cap = max(1, env_cap)
    if limit is None:
        return env_cap
    try:
        want = int(limit)
    except (TypeError, ValueError):
        return env_cap
    return max(1, min(want, env_cap))


class MetadataRequest(BaseModel):
    type: str
    parameters: Dict[str, Any]


class ParseFileRequest(BaseModel):
    bucket: str = Field(..., description="MinIO bucket holding the upload")
    key: str = Field(..., description="Object key within the bucket")
    mime: str = Field("", description="Stored upload MIME; routes CSV/XLSX/document parsing")
    sheet: str | None = Field(
        None, description="XLSX sheet name to parse; defaults to the first sheet"
    )
    derivedPrefix: str | None = Field(
        None,
        description="Derived Parquet key prefix (plan 010: derived/<orgId>/<slug>); "
        "defaults to legacy stem-derived keys when omitted",
    )
    includeJson: bool = Field(
        False,
        description="Documents only: also return the native docling JSON "
        "(docling_json, null for legacy engines) for knowledge-base persistence",
    )
    engine: str = Field(
        "auto",
        description='Document parse engine: "auto" (docling when enabled, '
        'legacy fallback), "fast" (legacy extractors only, never docling), '
        '"docling" (force docling, error when unavailable)',
    )
    resultKey: str | None = Field(
        None,
        description="S3 key for docling result persistence (derived/<org>/<slug>/docling-result.json); "
        "when set, connector checks S3 first and persists successful docling results",
    )
    ocr: bool = Field(
        False,
        description="Documents only: force docling with OCR on (separate lazily-built "
        "converter; first use downloads OCR weights). Default off — behavior unchanged. "
        "The gate/result cache keys include this flag, so OCR results never mix with non-OCR ones.",
    )
    contentSha256: str | None = Field(
        None, description="Source content SHA256 for cache validation (optional)"
    )


class PreviewFileRequest(BaseModel):
    bucket: str = Field(..., description="MinIO bucket holding the upload")
    key: str = Field(..., description="Object key within the bucket")
    mime: str = Field("", description="Stored upload MIME; Office docs convert to PDF")


class WebFetchRequest(BaseModel):
    url: str = Field(..., description="Seed page URL (http/https, SSRF-guarded)")
    mode: str = Field(
        "auto",
        description='"auto" (static, escalating once to dynamic for JS shells when the browser is available), "static", or "dynamic" (headless render of the seed page)',
    )
    max_pages: int = Field(1, ge=1, le=20, description="Page cap for bounded multi-page follows")
    max_depth: int = Field(0, ge=0, le=2, description="Link-follow depth from the seed page")
    allowed_domains: List[str] = Field(
        default_factory=list,
        description="Extra domains allowed for multi-page follows (exact or subdomain match)",
    )
    include_patterns: List[str] = Field(
        default_factory=list, description="Followed URLs must match one (regex); empty allows all"
    )
    exclude_patterns: List[str] = Field(
        default_factory=list, description="Followed URLs matching any are skipped (regex)"
    )
    wait_for_selector: str | None = Field(
        None,
        description="Static path: presence check only (warns on miss). Dynamic path: waits for attached state, bounded by the per-page timeout.",
    )
    extract: List[str] = Field(
        default_factory=lambda: ["markdown", "tables", "links"],
        description="Contract sections to populate: any of markdown, tables, links",
    )
    include_links: bool = Field(True, description="Populate links[] (ANDed with extract)")
    include_tables: bool = Field(True, description="Populate tables[] (ANDed with extract)")


class TestConnectionResponse(BaseModel):
    ok: bool
    error: str | None = None


class ExecuteQueryResponse(BaseModel):
    columns: List[str]
    column_types: List[str]
    rows: List[List[Any]]
    row_count: int
    stats: Dict[str, int] = {}
    # Batch-3 memory guard: True when rows were cut to the server-side cap.
    truncated: bool = False


# ------------------------------------------------------------------
#  DuckDB S3 read-path guard (plan 006)
#
# The httpfs SECRET preamble gives the DuckDB session S3 credentials, so
# statements that can exfiltrate (COPY .. TO), reconfigure the session
# (SET/PRAGMA), load code (INSTALL/LOAD/CALL) or reach other databases
# (ATTACH/DETACH/CREATE SECRET) must be rejected here — the existing
# SELECT/WITH/DESCRIBE/SHOW prefix check above stays as the first gate.
# Matching is case-insensitive against the statement with string literals,
# quoted identifiers and comments stripped, so `WHERE note = 'call me'`
# keeps working while `CALL ...` does not.
# ------------------------------------------------------------------

_DUCKDB_S3_BLOCKED_RES: tuple[tuple[str, "re.Pattern[str]"], ...] = (
    ("COPY .. TO", re.compile(r"\bCOPY\b.*\bTO\b", re.IGNORECASE | re.DOTALL)),
    ("INSTALL", re.compile(r"\bINSTALL\b", re.IGNORECASE)),
    ("LOAD", re.compile(r"\bLOAD\b", re.IGNORECASE)),
    ("CREATE SECRET", re.compile(r"\bCREATE\s+(?:OR\s+REPLACE\s+)?SECRET\b", re.IGNORECASE)),
    ("SET", re.compile(r"\bSET\b", re.IGNORECASE)),
    ("ATTACH", re.compile(r"\bATTACH\b", re.IGNORECASE)),
    ("DETACH", re.compile(r"\bDETACH\b", re.IGNORECASE)),
    ("CALL", re.compile(r"\bCALL\b", re.IGNORECASE)),
    ("PRAGMA", re.compile(r"\bPRAGMA\b", re.IGNORECASE)),
)

_STRIP_SQL_NOISE_RES = (
    re.compile(r"'(?:''|[^'])*'"),  # single-quoted literals (''-escaped)
    re.compile(r'"(?:""|[^"])*"'),  # double-quoted identifiers
    re.compile(r"--[^\n]*"),  # line comments
    re.compile(r"/\*.*?\*/", re.DOTALL),  # block comments
)


def find_blocked_duckdb_statement(sql: str) -> str | None:
    """Return the blocked-construct label in ``sql``, or ``None`` if clean."""
    scrubbed = sql
    for pattern in _STRIP_SQL_NOISE_RES:
        scrubbed = pattern.sub(" ", scrubbed)
    for label, pattern in _DUCKDB_S3_BLOCKED_RES:
        if pattern.search(scrubbed):
            return label
    return None


def _run_duckdb_s3_preamble(session: Any, parameters: Dict[str, Any]) -> None:
    """Run the httpfs SECRET preamble on an already-open DuckDB session.

    The session MUST be the same one the query later runs on: with
    ``NullPool`` every fresh ``:memory:`` session is a brand-new empty
    database, so a preamble run on any other session leaves the query's
    session without the secret (anonymous S3 reads → 404).
    """
    endpoint = parameters.get("s3_endpoint") or os.environ.get("MINIO_ENDPOINT", "")
    access_key = parameters.get("s3_access_key") or os.environ.get("MINIO_ACCESS_KEY", "")
    secret_key = parameters.get("s3_secret_key") or os.environ.get("MINIO_SECRET_KEY", "")
    region = parameters.get("s3_region") or os.environ.get("S3_REGION", "") or "us-east-1"
    missing = [
        name
        for name, value in (
            ("s3_endpoint", endpoint),
            ("s3_access_key", access_key),
            ("s3_secret_key", secret_key),
        )
        if not value
    ]
    if missing:
        raise HTTPException(
            status_code=400,
            detail=f"DuckDB S3 reads need {', '.join(missing)} (parameter or MINIO_* env).",
        )
    if session is None:
        raise HTTPException(status_code=500, detail="DuckDB connector cannot run the S3 preamble.")
    try:
        ensure_httpfs_loaded(lambda sql: session.execute(sa_text(sql)))
        for statement in build_s3_secret_statements(endpoint, access_key, secret_key, region):
            session.execute(sa_text(statement))
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"DuckDB S3 setup failed: {e}")


# ------------------------------------------------------------------
#  Endpoints
# ------------------------------------------------------------------


@app.get("/health")
async def health() -> Dict[str, str]:
    return {"status": "ok"}


def _data_prep_request_id(request: Request) -> str:
    """Return a log-safe request identifier without exposing request payloads."""
    raw = request.headers.get("X-Request-ID", "-")
    safe = re.sub(r"[^A-Za-z0-9._:-]", "_", raw[:128])
    return safe or "-"


def _log_data_prep_failure(request: Request, operation: str, source_count: int, exc: Exception) -> None:
    # Do not log exception text: DuckDB/S3 errors can contain object URLs or
    # endpoint details. Request ID, operation, and counts are sufficient.
    logger.error(
        "Data-prep operation failed request_id=%s operation=%s source_count=%d error_type=%s",
        _data_prep_request_id(request),
        operation,
        source_count,
        type(exc).__name__,
    )


def _data_prep_http_error(exc: Exception, request: Request, operation: str, source_count: int) -> HTTPException:
    if isinstance(exc, OutputCleanupError):
        logger.error(
            "Data-prep output cleanup failed request_id=%s cleanup_failure_type=%s",
            _data_prep_request_id(request),
            exc.cleanup_failure_type,
        )
        return HTTPException(
            status_code=500,
            detail="Data-prep operation failed and output cleanup could not be confirmed.",
        )
    _log_data_prep_failure(request, operation, source_count, exc)
    if isinstance(exc, InputLimitError):
        return HTTPException(status_code=413, detail="Data-prep input exceeds a server-side limit.")
    if isinstance(exc, ValueError):
        return HTTPException(status_code=400, detail=str(exc))
    if isinstance(exc, MissingSourceError):
        return HTTPException(status_code=404, detail="An authorized source object was not found.")
    if isinstance(exc, OutputLimitError):
        return HTTPException(status_code=413, detail="Transform output exceeds a server-side limit.")
    if isinstance(exc, OperationTimeoutError):
        return HTTPException(status_code=422, detail="The data-prep operation exceeded its time limit.")
    return HTTPException(status_code=500, detail="Data-prep operation failed.")


@app.post("/data-prep/profile", response_model=ProfileResponse)
async def data_prep_profile(req: ProfileRequest, request: Request) -> Dict[str, Any]:
    """Profile one or more Gateway-authorized CSV/Parquet inputs without writes."""
    try:
        return await asyncio.to_thread(profile_sources, req.inputs)
    except Exception as exc:
        raise _data_prep_http_error(exc, request, "profile", len(req.inputs)) from exc


@app.post("/data-prep/preview", response_model=PreviewResponse)
async def data_prep_preview(req: PreviewRequest, request: Request) -> Dict[str, Any]:
    """Preview a single validated SELECT; no result object is persisted."""
    try:
        return await asyncio.to_thread(preview_transform, req.inputs, req.sql)
    except Exception as exc:
        raise _data_prep_http_error(exc, request, "preview", len(req.inputs)) from exc


@app.post("/data-prep/materialize", response_model=MaterializeResponse)
async def data_prep_materialize(req: MaterializeRequest, request: Request) -> Dict[str, Any]:
    """Write a bounded transform to one Gateway-generated dataset version key."""
    try:
        return await asyncio.to_thread(
            materialize_transform, req.inputs, req.sql, req.destination_key
        )
    except Exception as exc:
        raise _data_prep_http_error(exc, request, "materialize", len(req.inputs)) from exc


@app.get("/connectors/types", response_model=List[ConnectorTypeModel])
async def list_connector_types() -> List[Dict[str, Any]]:
    """Return all supported database types with their parameter schemas.

    The Console uses this to render the ConfigurableForm for adding a
    new data source.
    """
    return get_registry().get_types()


@app.post("/connectors/test", response_model=TestConnectionResponse)
async def test_connection(req: TestConnectionRequest) -> Dict[str, Any]:
    """Test a database connection without persisting anything.

    Returns {ok: true} on success, {ok: false, error: "..."} on failure.
    """
    try:
        connector_cls = get_registry().get_connector(req.type)
        connector = connector_cls.from_config(req.parameters)
        try:
            ok = connector.ping()
            if ok:
                return {"ok": True, "error": None}
            else:
                return {"ok": False, "error": "Connection test returned False"}
        finally:
            connector.close()
    except ValueError as e:
        return {"ok": False, "error": str(e)}
    except Exception as e:
        logger.warning(f"Connection test failed ({req.type}): {e}")
        return {"ok": False, "error": str(e)}


@app.post("/connectors/execute", response_model=ExecuteQueryResponse)
async def execute_query(req: ExecuteQueryRequest) -> Dict[str, Any]:
    """Execute a read-only SQL query.

    Returns {columns: [...], rows: [[...], ...], row_count: N, truncated: bool}.
    Rows are capped server-side (see effective_max_rows); truncated tails
    report truncated=true.
    """
    sql_upper = req.sql.strip().upper()
    if not (
        sql_upper.startswith("SELECT")
        or sql_upper.startswith("WITH")
        or sql_upper.startswith("DESCRIBE")
        or sql_upper.startswith("SHOW")
    ):
        raise HTTPException(status_code=400, detail="Only read-only queries allowed")

    # Plan 006: DuckDB reads over agent-upload objects in MinIO. The caller
    # passes `s3_endpoint` (+ optionally `s3_access_key`/`s3_secret_key`,
    # else the MINIO_* env) alongside `type: "duckdb"`; the httpfs SECRET
    # preamble below makes `s3://` URLs readable before `run()`.
    use_duckdb_s3 = (
        req.type == "duckdb"
        and isinstance(req.parameters, dict)
        and bool(req.parameters.get("s3_endpoint"))
    )
    if use_duckdb_s3:
        blocked = find_blocked_duckdb_statement(req.sql)
        if blocked:
            raise HTTPException(
                status_code=400,
                detail=f"Statement not allowed on the DuckDB S3 read path: {blocked}",
            )

    try:
        connector_cls = get_registry().get_connector(req.type)
        params = dict(req.parameters)
        if use_duckdb_s3:
            # S3-only reads have no DB host; back the connector with an
            # in-memory DuckDB so from_config's host/database lookup holds.
            params.setdefault("host", "")
            if not params.get("database"):
                params["database"] = ":memory:"
        connector = connector_cls.from_config(params)
        try:
            if use_duckdb_s3:
                # Preamble + query share ONE session: NullPool gives every
                # fresh :memory: session its own empty database, so a secret
                # created on any other session is invisible to the query
                # (anonymous S3 reads → 404).
                with connector.session_scope() as session:
                    _run_duckdb_s3_preamble(session, req.parameters)
                    cols, types, rows, stats = connector.run(req.sql, params=req.query_params, session=session)
            else:
                cols, types, rows, stats = connector.run(req.sql, params=req.query_params)
            cap = effective_max_rows(req.max_rows)
            truncated = len(rows) > cap
            if truncated:
                rows = rows[:cap]
            return {
                "columns": list(cols),
                "column_types": list(types),
                "rows": [[v for v in row] for row in rows],
                "row_count": len(rows),
                "truncated": truncated,
                "stats": stats,
            }
        finally:
            connector.close()
    except HTTPException:
        raise
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        logger.error(f"Query execution failed ({req.type}): {e}")
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/files/parse")
async def parse_file(req: ParseFileRequest) -> Dict[str, Any]:
    """Parse an agent-uploaded object into schema/preview form.

    ``mime`` routes the parse (CSV/XLSX/tables, PDF/Word/PowerPoint/HTML
    documents; anything else is a 400).

    The parse itself runs in a worker thread: docling inference is
    synchronous CPU-bound work (tens of seconds) that would otherwise stall
    the event loop, starve `/health`, and get the pod liveness-killed
    mid-request (surfaced to callers as ECONNRESET).
    ``ValueError`` is caller error; ``RuntimeError`` is missing server-side
    S3 configuration. Auth comes from the X-Internal-Token middleware —
    no per-route auth here, same as /connectors/*.

    Docling-eligible document parses go through the concurrency gate
    (``files/docling_gate.py``): at most ``DOCLING_MAX_CONCURRENCY``
    conversions run at once, identical in-flight requests share one run,
    and queue overflows answer 503 so the gateway retries later instead
    of piling on. ``engine="fast"`` and table parses bypass the gate —
    they never touch docling and return in seconds.

    When ``resultKey`` is set (gateway-owned ``derived/<org>/<slug>/...``
    path), successful docling results are persisted to S3 and subsequent
    requests hit S3 before acquiring the gate — no semaphore consumed,
    cross-pod reuse, and bounded memory cache bypass for huge results.
    """
    engine = (req.engine or "auto").lower()
    if engine not in ("auto", "fast", "docling"):
        raise HTTPException(
            status_code=400,
            detail=f"Unknown parse engine: {req.engine!r} (expected auto, fast or docling).",
        )
    # Validate S3 result key early (400 before any S3 or gate work).
    if req.resultKey is not None:
        from .files.parse import is_valid_result_key

        if not is_valid_result_key(req.resultKey):
            raise HTTPException(status_code=400, detail=f"Invalid resultKey: {req.resultKey!r}")

    # S3 result reuse (before gate, no semaphore): docling results only.
    # Fast path and tables never use the result cache.
    is_docling_path = engine in ("auto", "docling") and normalize_mime(req.mime) in DOCUMENT_MIMES
    if is_docling_path and req.resultKey:
        try:
            from .files.parse import _duckdb_connect, read_parse_result, validate_cached_result
            from .files.s3 import configure_s3

            conn = _duckdb_connect()
            try:
                configure_s3(conn)
                record = await asyncio.to_thread(read_parse_result, req.bucket, req.resultKey, conn)
                if record is not None and validate_cached_result(
                    record, req.bucket, req.key, req.contentSha256
                ):
                    result = dict(record.get("result") or {})
                    result["cached"] = True
                    return result
            finally:
                conn.close()
        except HTTPException:
            raise
        except Exception as e:
            logger.debug(f"S3 result cache miss for {req.resultKey}: {e}")

    gated = engine != "fast" and normalize_mime(req.mime) in DOCUMENT_MIMES

    def _persist_if_docling(result: Dict[str, Any]) -> None:
        if not req.resultKey or result.get("engine") != "docling":
            return
        try:
            from .files.parse import RESULT_CACHE_VERSION, _duckdb_connect, write_parse_result

            conn2 = _duckdb_connect()
            try:
                record = {
                    "version": RESULT_CACHE_VERSION,
                    "source": {
                        "bucket": req.bucket,
                        "key": req.key,
                        "sha256": req.contentSha256,
                    },
                    "result": result,
                }
                write_parse_result(record, req.bucket, req.resultKey, conn2)
            finally:
                conn2.close()
        except Exception as e:
            logger.warning(f"S3 result persist failed for {req.resultKey}: {e}")

    try:
        if not gated:
            return await asyncio.to_thread(
                parse_table, req.bucket, req.key, req.mime, sheet=req.sheet, derived_prefix=req.derivedPrefix,
                include_json=req.includeJson, engine=engine, ocr=req.ocr,
            )
        result = await run_gated(
            gate_key(req.bucket, req.key, req.mime, req.includeJson, engine, req.ocr),
            lambda: asyncio.to_thread(
                parse_table, req.bucket, req.key, req.mime, sheet=req.sheet, derived_prefix=req.derivedPrefix,
                include_json=req.includeJson, engine=engine, ocr=req.ocr,
            ),
        )
        # Best-effort S3 persist for docling results (does not affect response).
        _persist_if_docling(result)
        return result
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except RuntimeError as e:
        raise HTTPException(status_code=500, detail=str(e))
    except TimeoutError as e:
        # Machine-readable backoff hint for the gateway (see
        # files/docling_gate.py): queue freed within ~DOCLING_QUEUE_TIMEOUT_SECS.
        raise HTTPException(
            status_code=503,
            detail=str(e),
            headers={"Retry-After": str(int(queue_timeout_secs()))},
        )
    except Exception as e:
        logger.error(f"File parse failed ({req.bucket}/{req.key}): {e}")
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/files/preview")
async def preview_file(req: PreviewFileRequest) -> Dict[str, Any]:
    """Convert an Office document to PDF bytes (base64) for human preview.

    Only Office MIMEs convert — PDFs/HTML/text preview from their original
    bytes (the gateway serves those directly). Runs in a worker thread:
    LibreOffice is a subprocess but can take a minute on large decks.
    ``ValueError`` is caller error (400); conversion failures are 500.
    """
    from .files.parse import _download_bytes
    from .files.s3 import configure_s3, s3_url

    if not req.bucket or not req.key:
        raise HTTPException(status_code=400, detail="bucket and key are required.")
    if normalize_mime(req.mime) not in PREVIEW_CONVERT_MIMES:
        raise HTTPException(status_code=400, detail=f"Preview conversion not supported for: {req.mime or 'unknown'}.")
    try:
        from .files.parse import _duckdb_connect

        conn = _duckdb_connect()
        try:
            configure_s3(conn)
            data = _download_bytes(req.bucket, req.key, conn)
        finally:
            conn.close()
        pdf = await asyncio.to_thread(convert_office_to_pdf, data, req.mime)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except RuntimeError as e:
        raise HTTPException(status_code=500, detail=str(e))
    except Exception as e:
        logger.error(f"File preview failed ({req.bucket}/{req.key}): {e}")
        raise HTTPException(status_code=500, detail=str(e))
    import base64

    return {"preview_base64": base64.b64encode(pdf).decode("ascii"), "size": len(pdf), "engine": "libreoffice"}


_WEB_FETCH_STATUS = {
    "unsupported_mode": 400,
    "blocked_ssrf": 400,
    "blocked_robots": 403,
    "fetch_failed": 502,
    "budget_exceeded": 504,
}


@app.post("/web/fetch")
async def web_fetch(req: WebFetchRequest) -> Dict[str, Any]:
    """Fetch bounded pages for an agent-supplied URL (Plans 008 + 012).

    Stateless like ``/files/parse``: the blocking fetch runs in a worker
    thread so slow upstreams never stall the event loop. ``ValueError`` is
    caller error (400); :class:`WebFetchError` carries a stable contract
    code mapped to status above with no upstream text in the detail.
    """
    try:
        return await asyncio.to_thread(
            web_module.fetch_pages,
            req.url,
            mode=req.mode,
            max_pages=req.max_pages,
            max_depth=req.max_depth,
            allowed_domains=req.allowed_domains,
            include_patterns=req.include_patterns,
            exclude_patterns=req.exclude_patterns,
            wait_for_selector=req.wait_for_selector,
            extract=req.extract,
            include_links=req.include_links,
            include_tables=req.include_tables,
        )
    except web_module.WebFetchError as e:
        raise HTTPException(
            status_code=_WEB_FETCH_STATUS.get(e.code, 500),
            detail={"code": e.code, "message": str(e)},
        )
    except ssrf_module.SSRFError as e:
        raise HTTPException(
            status_code=400, detail={"code": "blocked_ssrf", "message": str(e)}
        )
    except ValueError as e:
        raise HTTPException(
            status_code=400, detail={"code": "invalid_request", "message": str(e)}
        )
    except RuntimeError as e:
        raise HTTPException(status_code=500, detail=str(e))
    except Exception as e:
        logger.error(f"Web fetch failed ({req.url}): {e}")
        raise HTTPException(status_code=500, detail="Web fetch failed.")


@app.get("/connectors/metadata/tables")
async def list_tables(type: str, host: str, port: int,
                      user: str = "", password: str = "",
                      database: str = "", schema: str = ""):
    """List tables (and views) in the connected database.

    `database` selects which database to connect to (the gateway overrides the
    connection's default when browsing another database); `schema` narrows to a
    schema for dialects that have one (PostgreSQL).
    """
    params = {"host": host, "port": port, "user": user,
              "password": password, "database": database}
    try:
        connector_cls = get_registry().get_connector(type)
        connector = connector_cls.from_config(params)
        try:
            return {"tables": connector.get_tables(schema)}
        finally:
            connector.close()
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/connectors/metadata/columns")
async def list_columns(type: str, host: str, port: int,
                       user: str = "", password: str = "",
                       database: str = "", table: str = ""):
    """List columns and engine for a table."""
    params = {"host": host, "port": port, "user": user,
              "password": password, "database": database}
    try:
        connector_cls = get_registry().get_connector(type)
        connector = connector_cls.from_config(params)
        try:
            return {
                "columns": connector.get_columns(table),
                "engine": connector.get_table_engine(table),
            }
        finally:
            connector.close()
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/connectors/metadata/databases")
async def list_databases(type: str, host: str, port: int,
                         user: str = "", password: str = "",
                         database: str = ""):
    """List all databases."""
    params = {"host": host, "port": port, "user": user,
              "password": password, "database": database}
    try:
        connector_cls = get_registry().get_connector(type)
        connector = connector_cls.from_config(params)
        try:
            return {"databases": connector.get_databases()}
        finally:
            connector.close()
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/connectors/metadata/functions")
async def list_functions(type: str, host: str, port: int,
                         user: str = "", password: str = "",
                         database: str = ""):
    """List available SQL functions for the database."""
    params = {"host": host, "port": port, "user": user,
              "password": password, "database": database}
    try:
        connector_cls = get_registry().get_connector(type)
        connector = connector_cls.from_config(params)
        try:
            return {"functions": connector.get_function_names()}
        finally:
            connector.close()
    except NotImplementedError:
        return {"functions": []}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/connectors/metadata/schemas")
async def list_schemas(type: str, host: str, port: int,
                       user: str = "", password: str = "",
                       database: str = ""):
    """List schema names (for databases that support schemas)."""
    params = {"host": host, "port": port, "user": user,
              "password": password, "database": database}
    try:
        connector_cls = get_registry().get_connector(type)
        connector = connector_cls.from_config(params)
        try:
            return {"schemas": connector.get_schemas()}
        finally:
            connector.close()
    except NotImplementedError:
        return {"schemas": []}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


# ---------------------------------------------------------------------------
# Explorer metadata (dialect-aware tree / details / preview)
#
# These power the console's Data Explorer sidebar and the AI Agent's
# metadata tools. `schema` is the explorer tree node name (a database for
# MySQL/ClickHouse, a schema for PostgreSQL, 'main' for SQLite) — it is kept
# separate from the `database` connection param so the connector never
# mistakes the target namespace for the database it should connect to.
# ---------------------------------------------------------------------------


@app.get("/connectors/metadata/tree")
async def metadata_tree(type: str, host: str, port: int,
                        user: str = "", password: str = "",
                        database: str = ""):
    """Return the full explorer tree: databases/schemas with typed tables."""
    params = {"host": host, "port": port, "user": user,
              "password": password, "database": database}
    try:
        connector_cls = get_registry().get_connector(type)
        connector = connector_cls.from_config(params)
        try:
            return {"databases": connector.get_tree()}
        finally:
            connector.close()
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/connectors/metadata/database_details")
async def metadata_database_details(type: str, host: str, port: int,
                                    user: str = "", password: str = "",
                                    database: str = ""):
    """Stats for the connected database (engine, table_count, total_bytes).

    `database` selects which database to connect to, so the gateway can ask
    for details of any database it discovered in the tree.
    """
    params = {"host": host, "port": port, "user": user,
              "password": password, "database": database}
    try:
        connector_cls = get_registry().get_connector(type)
        connector = connector_cls.from_config(params)
        try:
            return {"details": connector.get_database_details()}
        finally:
            connector.close()
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/connectors/metadata/table_details")
async def metadata_table_details(type: str, host: str, port: int,
                                 user: str = "", password: str = "",
                                 database: str = "", schema: str = "",
                                 table: str = ""):
    """Column + engine + comment + row/size stats for one table."""
    params = {"host": host, "port": port, "user": user,
              "password": password, "database": database}
    try:
        connector_cls = get_registry().get_connector(type)
        connector = connector_cls.from_config(params)
        try:
            return {"details": connector.get_table_details(schema, table)}
        finally:
            connector.close()
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/connectors/metadata/table_preview")
async def metadata_table_preview(type: str, host: str, port: int,
                                 user: str = "", password: str = "",
                                 database: str = "", schema: str = "",
                                 table: str = "", limit: int = 10):
    """Sample rows from one table using dialect-correct identifier quoting.

    Response mirrors ``/connectors/execute``: ``{columns, column_types, rows,
    row_count, stats}`` so the gateway can reuse the same row/column mapping.
    """
    params = {"host": host, "port": port, "user": user,
              "password": password, "database": database}
    try:
        connector_cls = get_registry().get_connector(type)
        connector = connector_cls.from_config(params)
        try:
            cols, types, rows, stats = connector.get_table_preview(schema, table, limit)
            return {
                "columns": cols,
                "column_types": types,
                "rows": rows,
                "row_count": len(rows),
                "stats": stats,
            }
        finally:
            connector.close()
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))
