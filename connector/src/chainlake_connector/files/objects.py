"""Narrow MinIO object metadata, streaming checksum, and cleanup helpers.

DuckDB remains the only data reader/writer. This module uses the MinIO SDK
only for object stat, bounded streaming SHA-256, and removing a failed output.
Credentials are resolved from the Connector environment, never from requests.
"""

from __future__ import annotations

import hashlib
import time
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlparse

from minio import Minio
from minio.error import S3Error
from urllib3 import PoolManager
from urllib3.util import Timeout

from .s3 import resolve_s3_config

OBJECT_STREAM_CHUNK_BYTES = 1024 * 1024
OBJECT_HTTP_TIMEOUT_SECONDS = 5


class ObjectStoreError(RuntimeError):
    """Sanitized object-store failure with no endpoint or credential text."""

    def __init__(self, operation: str, failure_type: str):
        super().__init__(f"Object storage {operation} failed.")
        self.operation = operation
        self.failure_type = failure_type


class ObjectNotFoundError(ObjectStoreError):
    def __init__(self):
        RuntimeError.__init__(self, "Authorized object was not found.")
        self.operation = "stat"
        self.failure_type = "ObjectNotFound"


class ObjectTooLargeError(RuntimeError):
    def __init__(self, size: int, maximum: int):
        super().__init__(f"Object exceeds the {maximum}-byte limit.")
        self.size = size
        self.maximum = maximum


class ObjectTimeoutError(RuntimeError):
    """The object operation exceeded its enclosing transform deadline."""


@dataclass(frozen=True)
class ObjectDigest:
    byte_size: int
    checksum_sha256: str


def _new_client(deadline: float | None = None) -> Minio:
    """Build a MinIO client from the existing, server-only environment config."""
    try:
        timeout_seconds = OBJECT_HTTP_TIMEOUT_SECONDS
        if deadline is not None:
            timeout_seconds = min(timeout_seconds, deadline - time.monotonic())
            if timeout_seconds <= 0:
                raise ObjectTimeoutError("Object request exceeded its operation deadline.")
        config = resolve_s3_config()
        endpoint = config["endpoint"]
        parsed = urlparse(endpoint if "://" in endpoint else f"//{endpoint}")
        host = parsed.netloc or parsed.path.split("/")[0]
        if not host:
            raise ValueError("Missing MinIO endpoint host")
        secure = parsed.scheme.casefold() == "https"
        http_client = PoolManager(
            timeout=Timeout(
                total=timeout_seconds,
                connect=timeout_seconds,
                read=timeout_seconds,
            )
        )
        return Minio(
            host,
            config["access_key"],
            config["secret_key"],
            secure=secure,
            http_client=http_client,
        )
    except ObjectTimeoutError:
        raise
    except Exception as exc:
        raise ObjectStoreError("client configuration", type(exc).__name__) from None


def _translate_error(operation: str, exc: Exception) -> ObjectStoreError:
    if isinstance(exc, S3Error) and exc.code in {"NoSuchKey", "NoSuchBucket", "NoSuchObject"}:
        return ObjectNotFoundError()
    if getattr(exc, "status_code", None) == 404:
        return ObjectNotFoundError()
    return ObjectStoreError(operation, type(exc).__name__)


def _close_client(client: Any, owned: bool) -> None:
    if not owned:
        return
    http_client = getattr(client, "_http", None)
    clear = getattr(http_client, "clear", None)
    if callable(clear):
        try:
            clear()
        except Exception:
            pass


def stat_object(
    bucket: str,
    key: str,
    *,
    deadline: float | None = None,
    client: Any | None = None,
) -> int:
    """Return an object's content length without downloading its contents."""
    if deadline is not None and time.monotonic() >= deadline:
        raise ObjectTimeoutError("Object stat exceeded its operation deadline.")
    owned_client = client is None
    minio_client = client if client is not None else _new_client(deadline)
    try:
        if deadline is not None and time.monotonic() >= deadline:
            raise ObjectTimeoutError("Object stat exceeded its operation deadline.")
        size = int(minio_client.stat_object(bucket, key).size)
        if deadline is not None and time.monotonic() >= deadline:
            raise ObjectTimeoutError("Object stat exceeded its operation deadline.")
        return size
    except ObjectTimeoutError:
        raise
    except Exception as exc:
        raise _translate_error("stat", exc) from None
    finally:
        _close_client(minio_client, owned_client)


def stream_object_sha256(
    bucket: str,
    key: str,
    *,
    max_bytes: int,
    deadline: float | None = None,
    client: Any | None = None,
) -> ObjectDigest:
    """Stat first, then hash fixed-size response chunks with bounded memory."""
    if max_bytes < 0:
        raise ValueError("max_bytes must be non-negative")
    owned_client = client is None
    minio_client = client if client is not None else _new_client(deadline)
    if deadline is not None and time.monotonic() >= deadline:
        _close_client(minio_client, owned_client)
        raise ObjectTimeoutError("Object checksum exceeded its operation deadline.")
    try:
        size = stat_object(bucket, key, deadline=deadline, client=minio_client)
    except Exception:
        _close_client(minio_client, owned_client)
        raise
    if size > max_bytes:
        _close_client(minio_client, owned_client)
        raise ObjectTooLargeError(size, max_bytes)
    if deadline is not None and time.monotonic() >= deadline:
        _close_client(minio_client, owned_client)
        raise ObjectTimeoutError("Object checksum exceeded its operation deadline.")

    response = None
    digest = hashlib.sha256()
    streamed_size = 0
    try:
        response = minio_client.get_object(bucket, key)
        for chunk in response.stream(OBJECT_STREAM_CHUNK_BYTES):
            if deadline is not None and time.monotonic() >= deadline:
                raise ObjectTimeoutError("Object checksum exceeded its operation deadline.")
            if not chunk:
                continue
            streamed_size += len(chunk)
            if streamed_size > max_bytes:
                raise ObjectTooLargeError(streamed_size, max_bytes)
            digest.update(chunk)
    except ObjectTooLargeError:
        raise
    except ObjectTimeoutError:
        raise
    except Exception as exc:
        raise _translate_error("stream", exc) from None
    finally:
        if response is not None:
            try:
                response.close()
            except Exception:
                pass
            try:
                response.release_conn()
            except Exception:
                pass
        _close_client(minio_client, owned_client)

    if streamed_size != size:
        raise ObjectStoreError("stream verification", "ContentLengthMismatch")
    return ObjectDigest(byte_size=streamed_size, checksum_sha256=digest.hexdigest())


def remove_object(bucket: str, key: str, *, client: Any | None = None) -> None:
    """Remove exactly one object key, used only for failed materializations."""
    owned_client = client is None
    minio_client = client if client is not None else _new_client()
    try:
        minio_client.remove_object(bucket, key)
    except Exception as exc:
        raise _translate_error("cleanup", exc) from None
    finally:
        _close_client(minio_client, owned_client)
