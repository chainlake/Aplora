"""Security and behavior tests for the bounded data-prep operations."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from chainlake_connector.files.transform import (
    MAX_INPUT_BYTES,
    MAX_OUTPUT_ROWS,
    MAX_PREVIEW_ROWS,
    MAX_SCHEMA_COLUMNS,
    MAX_PREVIEW_PAYLOAD_BYTES,
    MAX_CELL_BYTES,
    MAX_MATERIALIZED_BYTES,
    MAX_SOURCE_COUNT,
    MAX_OPERATION_SECONDS,
    InputLimitError,
    TransformInput,
    materialize,
    preview,
    profile,
    validate_inputs,
    validate_destination_key,
    validate_transform_sql,
)


def source(source_id: str = "orders") -> TransformInput:
    return TransformInput(
        source_id=source_id,
        bucket="tenant-data",
        key=f"uploads/{source_id}.csv",
        mime="text/csv",
    )


def test_transform_rewrites_only_allowlisted_logical_tables():
    validated = validate_transform_sql(
        "SELECT o.order_id, c.name FROM orders o JOIN customers c ON o.id = c.id",
        ["orders", "customers"],
    )

    assert "__cl_src_0" in validated.sql
    assert "__cl_src_1" in validated.sql
    assert validated.source_ids == ("orders", "customers")
    assert "s3://" not in validated.sql


def test_opaque_source_ids_can_be_quoted_as_logical_table_names():
    validated = validate_transform_sql('SELECT * FROM "upload-uuid-123"', ["upload-uuid-123"])
    assert "__cl_src_0" in validated.sql


def test_transform_accepts_select_with_cte_and_computed_expression():
    validated = validate_transform_sql(
        "WITH filtered AS (SELECT CAST(amount AS DOUBLE) * 2 AS total FROM orders) "
        "SELECT total FROM filtered",
        ["orders"],
    )
    assert "__cl_src_0" in validated.sql
    assert "CAST" in validated.sql.upper()


@pytest.mark.parametrize(
    "sql",
    [
        "DELETE FROM orders",
        "CREATE TABLE x AS SELECT * FROM orders",
        "SELECT * FROM orders; SELECT * FROM orders",
        "SELECT * FROM customers",
        "SELECT * FROM 's3://tenant-data/private.parquet'",
        "SELECT * FROM read_csv_auto('s3://tenant-data/private.csv')",
        "SELECT * FROM glob('*.csv')",
        "COPY (SELECT * FROM orders) TO '/tmp/out.parquet'",
        "ATTACH 'private.db' AS private",
        "INSTALL httpfs",
        "SET autoload_known_extensions = true",
        "CALL unsafe_function()",
        "PRAGMA version",
        "SELECT load_extension('httpfs') FROM orders",
        "SELECT * FROM parquet_scan('s3://tenant-data/private.parquet')",
    ],
)
def test_transform_rejects_non_select_external_or_unlisted_access(sql: str):
    with pytest.raises(ValueError):
        validate_transform_sql(sql, ["orders"])


def test_transform_rejects_malformed_sql():
    with pytest.raises(ValueError):
        validate_transform_sql("SELECT FROM orders", ["orders"])


def test_input_validation_rejects_empty_duplicate_and_unsupported_inputs():
    with pytest.raises(ValueError, match="at least one"):
        validate_inputs([])
    with pytest.raises(ValueError, match="duplicate"):
        validate_inputs([source(), source()])
    with pytest.raises(ValueError, match="MIME"):
        validate_inputs([source().model_copy(update={"mime": "image/png"})])


def test_input_count_cap_is_server_side():
    assert MAX_SOURCE_COUNT > 0
    with pytest.raises(InputLimitError, match="source limit"):
        validate_inputs([source(f"source_{i}") for i in range(MAX_SOURCE_COUNT + 1)])


def test_transform_limits_are_fixed_server_constants():
    assert MAX_INPUT_BYTES == 25 * 1024 * 1024
    assert MAX_PREVIEW_ROWS == 200
    assert MAX_OUTPUT_ROWS == 1_000_000
    assert MAX_OPERATION_SECONDS == 30
    assert MAX_SCHEMA_COLUMNS == 500
    assert MAX_PREVIEW_PAYLOAD_BYTES == 1024 * 1024
    assert MAX_CELL_BYTES == 4 * 1024
    assert MAX_MATERIALIZED_BYTES == 256 * 1024 * 1024


@pytest.fixture
def local_sources(monkeypatch, tmp_path):
    from chainlake_connector.files import transform

    csv_path = Path(__file__).resolve().parent / "fixtures" / "sample.csv"
    parquet_path = tmp_path / "sample.parquet"
    import duckdb

    conn = duckdb.connect()
    conn.execute(f"COPY (SELECT * FROM read_csv_auto('{csv_path}')) TO '{parquet_path}' (FORMAT PARQUET)")
    conn.close()

    paths = {"orders": str(csv_path), "customers": str(csv_path), "orders_parquet": str(parquet_path)}
    monkeypatch.setattr(transform, "_source_url", lambda item: paths[item.source_id])
    monkeypatch.setattr(
        transform,
        "stat_object",
        lambda _bucket, key, *, deadline=None: Path(paths[Path(key).stem]).stat().st_size,
    )
    monkeypatch.setattr(transform, "configure_s3", lambda _conn: None)
    return paths


def test_profile_csv_and_parquet_sources(local_sources):
    csv_result = profile([source("orders")])
    parquet_result = profile(
        [
            TransformInput(
                source_id="orders_parquet",
                bucket="tenant-data",
                key="uploads/orders_parquet.parquet",
                mime="application/parquet",
            )
        ]
    )

    for result in (csv_result, parquet_result):
        assert result["sources"][0]["row_count"] == 8
        assert result["sources"][0]["schema"][0]["name"] == "order_id"
        assert len(result["sources"][0]["preview_rows"]) == 8
        assert result["sources"][0]["truncated"] is False


def test_profile_enforces_per_source_byte_cap(local_sources, monkeypatch):
    from chainlake_connector.files import transform

    monkeypatch.setattr(transform, "MAX_INPUT_BYTES", 10)
    with pytest.raises(transform.InputLimitError):
        profile([source()])


def test_oversized_source_is_rejected_from_stat_before_duckdb_source_open(monkeypatch):
    from chainlake_connector.files import transform

    class RecordingConnection:
        def __init__(self):
            self.executed = []
            self.closed = False

        def execute(self, sql):
            self.executed.append(sql)

        def interrupt(self):
            pass

        def close(self):
            self.closed = True

    conn = RecordingConnection()
    stat_calls = []
    monkeypatch.setattr(transform, "MAX_INPUT_BYTES", 10)
    monkeypatch.setattr(transform, "_duckdb_connect", lambda: conn)
    monkeypatch.setattr(transform, "configure_s3", lambda _conn: None)

    def stat(bucket, key, *, deadline):
        stat_calls.append((bucket, key, deadline))
        return 11

    monkeypatch.setattr(transform, "stat_object", stat)
    with pytest.raises(transform.InputLimitError):
        profile([source()])

    assert len(stat_calls) == 1
    assert conn.executed == []
    assert conn.closed is True


def test_preview_filter_projection_cast_computed_expression_and_join(local_sources):
    result = preview(
        [source("orders"), source("customers")],
        "SELECT o.order_id, CAST(o.total AS DOUBLE) * 2 AS doubled "
        "FROM orders o JOIN customers c ON o.order_id = c.order_id "
        "WHERE o.order_id <= 2 ORDER BY o.order_id",
    )

    assert result["schema"] == [
        {"name": "order_id", "type": "BIGINT"},
        {"name": "doubled", "type": "DOUBLE"},
    ]
    assert result["rows"] == [[1, 21.0], [2, 42.0]]
    assert result["truncated"] is False


def test_preview_caps_rows_and_reports_truncation(local_sources):
    result = preview(
        [source("orders")],
        "SELECT a.order_id FROM orders a CROSS JOIN orders b CROSS JOIN orders c",
    )
    assert result["row_count"] == MAX_PREVIEW_ROWS
    assert len(result["rows"]) == MAX_PREVIEW_ROWS
    assert result["truncated"] is True


def test_large_repeated_cells_are_clipped_before_preview_and_profile_fetch(local_sources, monkeypatch, tmp_path):
    from chainlake_connector.files import transform

    large_path = tmp_path / "large.csv"
    repeated_path = tmp_path / "repeated.csv"
    large_path.write_text("value\n" + ("x" * (12 * 1024 * 1024)) + "\n")
    repeated_path.write_text("copy\n" + "\n".join(str(i) for i in range(200)) + "\n")
    paths = {"large_data": str(large_path), "copies": str(repeated_path)}
    monkeypatch.setattr(transform, "_source_url", lambda item: paths[item.source_id])
    monkeypatch.setattr(
        transform,
        "stat_object",
        lambda _bucket, key, *, deadline=None: Path(paths[Path(key).stem]).stat().st_size,
    )

    large_input = TransformInput(
        source_id="large_data", bucket="tenant-data", key="uploads/large_data.csv", mime="text/csv"
    )
    profile_result = profile([large_input])
    preview_result = preview(
        [
            large_input,
            TransformInput(
                source_id="copies", bucket="tenant-data", key="uploads/copies.csv", mime="text/csv"
            ),
        ],
        "SELECT large_data.value FROM large_data CROSS JOIN copies",
    )

    for result in (profile_result, preview_result):
        encoded = json.dumps(result, ensure_ascii=False, separators=(",", ":"), default=str).encode()
        assert len(encoded) <= MAX_PREVIEW_PAYLOAD_BYTES
    assert profile_result["sources"][0]["truncated"] is True
    assert "cell_values_truncated" in profile_result["sources"][0]["warnings"]
    assert all(
        len(row[0].encode("utf-8")) <= MAX_CELL_BYTES
        for row in profile_result["sources"][0]["preview_rows"]
    )
    assert preview_result["truncated"] is True
    assert "cell_values_truncated" in preview_result["warnings"]
    assert all(len(row[0].encode("utf-8")) <= MAX_CELL_BYTES for row in preview_result["rows"])
    assert len(preview_result["rows"]) == 200


def test_wide_schema_and_many_large_cells_stay_under_request_payload_budget(
    local_sources, monkeypatch, tmp_path
):
    from chainlake_connector.files import transform

    payload_path = tmp_path / "wide-payload.csv"
    columns = [f"col_{index}" for index in range(100)]
    row = ["z" * 512 for _ in columns]
    payload_path.write_text(",".join(columns) + "\n" + "\n".join(",".join(row) for _ in range(200)) + "\n")

    wide_path = tmp_path / "wide.csv"
    wide_columns = [f"field_{index}" for index in range(MAX_SCHEMA_COLUMNS + 100)]
    wide_path.write_text(",".join(wide_columns) + "\n" + ",".join("1" for _ in wide_columns) + "\n")
    paths = {"payload": str(payload_path), "wide": str(wide_path)}
    monkeypatch.setattr(transform, "_source_url", lambda item: paths[item.source_id])
    monkeypatch.setattr(
        transform,
        "stat_object",
        lambda _bucket, key, *, deadline=None: Path(paths[Path(key).stem]).stat().st_size,
    )

    payload_input = TransformInput(
        source_id="payload", bucket="tenant-data", key="uploads/payload.csv", mime="text/csv"
    )
    profile_result = profile([payload_input])
    preview_result = preview([payload_input], "SELECT * FROM payload")
    wide_result = profile(
        [TransformInput(source_id="wide", bucket="tenant-data", key="uploads/wide.csv", mime="text/csv")]
    )

    assert len(profile_result["sources"][0]["schema"]) <= MAX_SCHEMA_COLUMNS
    assert len(preview_result["schema"]) <= MAX_SCHEMA_COLUMNS
    assert len(wide_result["sources"][0]["schema"]) == MAX_SCHEMA_COLUMNS
    assert "schema_columns_truncated" in wide_result["sources"][0]["warnings"]
    assert "payload_limit_truncated" in profile_result["sources"][0]["warnings"]
    assert "payload_limit_truncated" in preview_result["warnings"]
    assert all(
        len(cell.encode("utf-8")) <= MAX_CELL_BYTES
        for response in (profile_result["sources"][0]["preview_rows"], preview_result["rows"])
        for row in response
        for cell in row
        if isinstance(cell, str)
    )
    for result in (profile_result, preview_result, wide_result):
        assert len(json.dumps(result, ensure_ascii=False, separators=(",", ":"), default=str).encode()) <= MAX_PREVIEW_PAYLOAD_BYTES
    assert len(preview_result["rows"]) < MAX_PREVIEW_ROWS


@pytest.mark.parametrize(
    "key",
    [
        "../outside.parquet",
        "derived/org/datasets/data.parquet",
        "derived/org/datasets/ds/versions/v1/data.parquet/extra",
        "derived/org/datasets/ds/versions/%2e%2e/data.parquet",
        "derived/org/datasets/ds/versions/v1\\data.parquet",
    ],
)
def test_destination_key_rejects_non_generated_paths(key):
    with pytest.raises(ValueError):
        validate_destination_key(key)


def test_destination_key_accepts_only_dataset_version_layout():
    key = "derived/org-1/datasets/dataset_1/versions/version-1/data.parquet"
    assert validate_destination_key(key) == key


def test_materialize_writes_parquet_and_returns_metadata(local_sources, monkeypatch, tmp_path):
    from chainlake_connector.files import objects, transform

    output = tmp_path / "output.parquet"
    writes = []
    digest_limits = []

    def destination_url(bucket, key):
        writes.append((bucket, key))
        return str(output)

    def stream_local(_bucket, _key, *, max_bytes, deadline):
        digest_limits.append(max_bytes)
        size = output.stat().st_size
        assert size <= max_bytes
        digest = hashlib.sha256()
        with output.open("rb") as stream:
            while chunk := stream.read(objects.OBJECT_STREAM_CHUNK_BYTES):
                digest.update(chunk)
        return objects.ObjectDigest(size, digest.hexdigest())

    monkeypatch.setattr(transform, "_destination_url", destination_url)
    monkeypatch.setattr(transform, "stream_object_sha256", stream_local)
    result = materialize(
        [source("orders")],
        "SELECT order_id, total FROM orders WHERE order_id <= 2",
        "derived/org/datasets/dataset/versions/version/data.parquet",
    )

    assert writes == [("tenant-data", "derived/org/datasets/dataset/versions/version/data.parquet")]
    assert result["row_count"] == 2
    assert result["byte_size"] == output.stat().st_size
    assert result["checksum_sha256"] == hashlib.sha256(output.read_bytes()).hexdigest()
    assert digest_limits == [MAX_MATERIALIZED_BYTES]
    assert output.exists()


def test_invalid_materialize_target_writes_no_object(local_sources, monkeypatch, tmp_path):
    from chainlake_connector.files import transform

    writes = []
    monkeypatch.setattr(transform, "_destination_url", lambda *_: writes.append(True))
    with pytest.raises(ValueError):
        materialize([source()], "SELECT * FROM orders", "derived/other/key.parquet")
    assert writes == []


def test_materialize_row_cap_prevents_destination_write(local_sources, monkeypatch, tmp_path):
    from chainlake_connector.files import transform

    output = tmp_path / "should-not-exist.parquet"
    writes = []
    monkeypatch.setattr(transform, "MAX_OUTPUT_ROWS", 10)
    monkeypatch.setattr(
        transform,
        "_destination_url",
        lambda *_: writes.append(True) or str(output),
    )

    with pytest.raises(transform.OutputLimitError):
        materialize(
            [source()],
            "SELECT a.order_id FROM orders a CROSS JOIN orders b CROSS JOIN orders c",
            "derived/org/datasets/dataset/versions/version/data.parquet",
        )
    assert writes == []
    assert not output.exists()


@pytest.mark.parametrize("failure", ["oversized", "checksum"])
def test_post_write_failure_attempts_exact_key_cleanup(local_sources, monkeypatch, tmp_path, failure):
    from chainlake_connector.files import transform

    output = tmp_path / "failed-output.parquet"
    target_key = "derived/org/datasets/dataset/versions/version/data.parquet"
    removed = []
    monkeypatch.setattr(transform, "_destination_url", lambda *_: str(output))

    def fail_checksum(_bucket, _key, *, max_bytes, deadline):
        if failure == "oversized":
            raise transform.ObjectTooLargeError(max_bytes + 1, max_bytes)
        raise RuntimeError("checksum transport included secret material")

    def remove(bucket, key):
        removed.append((bucket, key))
        output.unlink(missing_ok=True)

    monkeypatch.setattr(transform, "stream_object_sha256", fail_checksum)
    monkeypatch.setattr(transform, "remove_object", remove)

    expected = transform.OutputLimitError if failure == "oversized" else RuntimeError
    with pytest.raises(expected):
        materialize([source()], "SELECT * FROM orders", target_key)

    assert removed == [("tenant-data", target_key)]
    assert not output.exists()


def test_failed_cleanup_is_sanitized_and_exposes_only_failure_type(local_sources, monkeypatch, tmp_path):
    from chainlake_connector.files import transform

    output = tmp_path / "cleanup-failure.parquet"
    monkeypatch.setattr(transform, "_destination_url", lambda *_: str(output))
    monkeypatch.setattr(
        transform,
        "stream_object_sha256",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(RuntimeError("checksum secret")),
    )

    def fail_remove(_bucket, _key):
        raise RuntimeError("credentials must not escape")

    monkeypatch.setattr(transform, "remove_object", fail_remove)
    target_key = "derived/org/datasets/dataset/versions/version/data.parquet"
    with pytest.raises(transform.OutputCleanupError) as error:
        materialize([source()], "SELECT * FROM orders", target_key)
    assert error.value.cleanup_failure_type == "RuntimeError"
    assert "credentials" not in str(error.value)


def test_operation_timeout_interrupts_and_closes_connection(monkeypatch):
    import threading

    from chainlake_connector.files import transform

    interrupted = threading.Event()

    class SlowConnection:
        closed = False

        def execute(self, _sql):
            interrupted.wait(1)
            raise RuntimeError("interrupted")

        def interrupt(self):
            interrupted.set()

        def close(self):
            self.closed = True

    conn = SlowConnection()
    monkeypatch.setattr(transform, "MAX_OPERATION_SECONDS", 0.01)
    monkeypatch.setattr(transform, "_duckdb_connect", lambda: conn)
    monkeypatch.setattr(transform, "configure_s3", lambda _conn: None)
    monkeypatch.setattr(transform, "_source_size", lambda _source, _conn: 1)

    with pytest.raises(transform.OperationTimeoutError):
        transform._run_bounded(
            [source()], lambda connection, _deadline: connection.execute("slow query")
        )
    assert conn.closed is True


def test_real_duckdb_query_is_interrupted_at_deadline(monkeypatch):
    from chainlake_connector.files import transform

    monkeypatch.setattr(transform, "MAX_OPERATION_SECONDS", 0.02)
    monkeypatch.setattr(transform, "configure_s3", lambda _conn: None)
    with pytest.raises(transform.OperationTimeoutError):
        transform._run_bounded(
            [],
            lambda conn, _deadline: conn.execute(
                "SELECT sum(sin(i)) FROM range(1000000000000) AS values(i)"
            ).fetchall(),
        )


def test_data_prep_routes_share_internal_auth_and_keep_health_public(local_sources, monkeypatch, tmp_path):
    from chainlake_connector import main
    from chainlake_connector.files import transform

    monkeypatch.setattr(main, "_INTERNAL_TOKEN", "test-internal-token")
    client = TestClient(main.app, raise_server_exceptions=False)
    body = {
        "inputs": [
            {
                "source_id": "orders",
                "bucket": "tenant-data",
                "key": "uploads/orders.csv",
                "mime": "text/csv",
            }
        ]
    }

    assert client.get("/health").status_code == 200
    assert client.post("/data-prep/profile", json=body).status_code == 401
    response = client.post(
        "/data-prep/profile",
        json=body,
        headers={"X-Internal-Token": "test-internal-token"},
    )
    assert response.status_code == 200
    assert response.json()["sources"][0]["schema"][0]["name"] == "order_id"

    preview_response = client.post(
        "/data-prep/preview",
        json={**body, "sql": "SELECT order_id FROM orders WHERE order_id = 1"},
        headers={"X-Internal-Token": "test-internal-token"},
    )
    assert preview_response.status_code == 200
    assert preview_response.json()["rows"] == [[1]]

    output = tmp_path / "route-output.parquet"
    monkeypatch.setattr(transform, "_destination_url", lambda *_: str(output))
    monkeypatch.setattr(
        transform,
        "stream_object_sha256",
        lambda _bucket, _key, *, max_bytes, deadline: type(
            "Digest", (), {"byte_size": 1, "checksum_sha256": "0" * 64}
        )(),
    )
    materialize_response = client.post(
        "/data-prep/materialize",
        json={
            **body,
            "sql": "SELECT order_id FROM orders WHERE order_id = 1",
            "destination_key": "derived/org/datasets/dataset/versions/version/data.parquet",
        },
        headers={"X-Internal-Token": "test-internal-token"},
    )
    assert materialize_response.status_code == 200
    assert materialize_response.json()["row_count"] == 1
    assert output.exists()


def test_data_prep_errors_are_stable_and_sanitized(local_sources, monkeypatch, tmp_path, caplog):
    from chainlake_connector import main
    from chainlake_connector.files import transform

    client = TestClient(main.app, raise_server_exceptions=False)
    headers = {"X-Internal-Token": "test-internal-token"}
    monkeypatch.setattr(main, "_INTERNAL_TOKEN", "test-internal-token")
    body = {
        "inputs": [
            {
                "source_id": "orders",
                "bucket": "tenant-data",
                "key": "uploads/orders.csv",
                "mime": "text/csv",
            }
        ]
    }

    invalid_sql = client.post(
        "/data-prep/preview", json={**body, "sql": "DELETE FROM orders"}, headers=headers
    )
    assert invalid_sql.status_code == 400

    monkeypatch.setattr(transform, "_source_url", lambda _item: "/missing/source.csv")
    from chainlake_connector.files import objects

    monkeypatch.setattr(
        transform,
        "stat_object",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(objects.ObjectNotFoundError()),
    )
    missing = client.post("/data-prep/profile", json=body, headers=headers)
    assert missing.status_code == 404
    assert missing.json()["detail"] == "An authorized source object was not found."

    monkeypatch.setattr(transform, "_source_url", lambda item: local_sources[item.source_id])
    monkeypatch.setattr(
        transform,
        "stat_object",
        lambda _bucket, key, *, deadline=None: Path(local_sources[Path(key).stem]).stat().st_size,
    )
    monkeypatch.setattr(transform, "_destination_url", lambda *_: str(tmp_path / "cleanup.parquet"))
    monkeypatch.setattr(
        transform,
        "stream_object_sha256",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(RuntimeError("private checksum credential")),
    )
    monkeypatch.setattr(
        transform,
        "remove_object",
        lambda *_args: (_ for _ in ()).throw(RuntimeError("private cleanup credential")),
    )
    cleanup_response = client.post(
        "/data-prep/materialize",
        json={
            **body,
            "sql": "SELECT order_id FROM orders WHERE order_id = 1",
            "destination_key": "derived/org/datasets/dataset/versions/version/data.parquet",
        },
        headers={**headers, "X-Request-ID": "req-cleanup-42"},
    )
    assert cleanup_response.status_code == 500
    assert cleanup_response.json()["detail"] == (
        "Data-prep operation failed and output cleanup could not be confirmed."
    )
    assert "private cleanup credential" not in cleanup_response.text
    assert "cleanup_failure_type=RuntimeError" in caplog.text
    assert "request_id=req-cleanup-42" in caplog.text
    assert "private cleanup credential" not in caplog.text

    monkeypatch.setattr(
        transform,
        "_duckdb_connect",
        lambda: (_ for _ in ()).throw(RuntimeError("secret endpoint and credentials")),
    )
    failed = client.post("/data-prep/profile", json=body, headers=headers)
    assert failed.status_code == 500
    assert failed.json()["detail"] == "Data-prep operation failed."
    assert "secret endpoint" not in failed.text
