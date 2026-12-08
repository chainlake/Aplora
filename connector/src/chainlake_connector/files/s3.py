"""DuckDB httpfs S3 configuration plus shared endpoint credential resolution.

DuckDB remains the data read/write engine. The narrowly scoped
``files.objects`` MinIO SDK helper uses this module's config resolver only for
object stat, streamed checksums, and failed-output removal; it does not read or
write tabular data. ``USE_SSL`` is derived from the endpoint scheme so a move
to TLS needs no code change (beyond checking this branch, per plan 006).

Credentials resolve from explicit arguments first, then the ``MINIO_*``
environment (injected from Infisical ``/minio`` via ``connector-secret``),
plus ``S3_REGION`` (defaults to ``us-east-1`` for MinIO; Cloudflare R2
requires ``auto``).
"""

from __future__ import annotations

import os
from typing import Any, Dict, List, Optional
from urllib.parse import urlparse


def _quote(value: str) -> str:
    """Single-quote escaping for interpolated SQL string literals."""
    return value.replace("'", "''")


def build_s3_secret_statements(
    endpoint: str, access_key: str, secret_key: str, region: str = "us-east-1"
) -> List[str]:
    """Return the ``CREATE SECRET`` statement for ``endpoint``.

    ``region`` is signed into SigV4 requests: MinIO deployments accept the
    ``us-east-1`` default, Cloudflare R2 requires ``auto``.

    Extension loading is NOT part of this list — use
    :func:`ensure_httpfs_loaded` first (it prefers a zero-write ``LOAD``,
    which is the only thing that works when HOME is not writable).
    Pure (no DuckDB import, no network) so unit tests can assert the exact
    SQL without a database.
    """
    parsed = urlparse(endpoint)
    host = parsed.hostname or parsed.path.split("/")[0]
    port = f":{parsed.port}" if parsed.port else ""
    use_ssl = "true" if parsed.scheme == "https" else "false"
    return [
        "CREATE OR REPLACE SECRET chainlake_minio ("
        "TYPE S3, "
        f"KEY_ID '{_quote(access_key)}', "
        f"SECRET '{_quote(secret_key)}', "
        f"ENDPOINT '{_quote(host)}{_quote(port)}', "
        "URL_STYLE 'path', "
        f"REGION '{_quote(region)}', "
        f"USE_SSL {use_ssl})",
    ]


def ensure_httpfs_loaded(execute: Any) -> None:
    """Make ``httpfs`` usable through ``execute(sql)`` without assuming a
    writable ``HOME``.

    Production runs as uid 1000 with ``HOME=/`` (root-owned), so a blind
    ``INSTALL httpfs`` dies creating ``/.duckdb``. The image bakes the
    extension (see Dockerfile ``DUCKDB_HOME``), making ``LOAD`` sufficient;
    ``INSTALL`` runs only as a fallback for environments without the baked
    extension (e.g. local dev with a writable HOME).

    ``execute`` is any ``str -> None`` callable (native
    ``duckdb.DuckDBPyConnection.execute`` or
    ``session.execute(sa_text(...))``).
    """
    try:
        execute("LOAD httpfs")
        return
    except Exception:
        pass
    execute("INSTALL httpfs")
    execute("LOAD httpfs")


def upload_bytes_sql(bucket: str, key: str, payload_json: str) -> str:
    """COPY statement writing one JSON record to ``s3://bucket/key``.

    Pure SQL builder (no DuckDB import, no network) so tests assert the
    exact statement. The payload is wrapped as ``{"payload": ...}`` because
    DuckDB has no raw-text writer; readers unwrap one layer (see
    ``read_result_record`` in files/parse.py). Single quotes are the only
    JSON character needing SQL escaping, handled by doubling.
    """
    return (
        "COPY (SELECT '"
        + payload_json.replace("'", "''")
        + "' AS payload) TO '"
        + s3_url(bucket, key)
        + "' (FORMAT JSON)"
    )


def s3_url(bucket: str, key: str) -> str:
    """Join a bucket + key into the ``s3://`` URL DuckDB's httpfs reads."""
    return f"s3://{bucket}/{key.lstrip('/')}"


def resolve_s3_config(
    endpoint: Optional[str] = None,
    access_key: Optional[str] = None,
    secret_key: Optional[str] = None,
    region: Optional[str] = None,
) -> Dict[str, str]:
    """Fill missing S3 settings from the ``MINIO_*`` environment.

    ``region`` falls back to ``S3_REGION``, defaulting to ``us-east-1``
    (MinIO behavior preserved; set ``S3_REGION=auto`` for Cloudflare R2).

    Raises:
        RuntimeError: If any of endpoint / access key / secret key is still
            unknown — a server misconfiguration, never a caller error.
    """
    resolved = {
        "endpoint": endpoint or os.environ.get("MINIO_ENDPOINT", ""),
        "access_key": access_key or os.environ.get("MINIO_ACCESS_KEY", ""),
        "secret_key": secret_key or os.environ.get("MINIO_SECRET_KEY", ""),
        "region": region or os.environ.get("S3_REGION", "") or "us-east-1",
    }
    missing = sorted(name for name, value in resolved.items() if not value)
    if missing:
        raise RuntimeError(f"S3/MinIO is not configured (missing: {', '.join(missing)}).")
    return resolved


def configure_s3(
    conn: Any,
    endpoint: Optional[str] = None,
    access_key: Optional[str] = None,
    secret_key: Optional[str] = None,
    region: Optional[str] = None,
) -> None:
    """Run the ``httpfs`` preamble on an open DuckDB connection.

    ``conn`` is anything with an ``execute(sql)`` method (a native
    ``duckdb.DuckDBPyConnection`` in prod; a recording fake in tests).
    Statements run one at a time — the Python client's ``execute`` takes a
    single statement.
    """
    config = resolve_s3_config(endpoint, access_key, secret_key, region)
    ensure_httpfs_loaded(conn.execute)
    for statement in build_s3_secret_statements(
        config["endpoint"], config["access_key"], config["secret_key"], config["region"]
    ):
        conn.execute(statement)
