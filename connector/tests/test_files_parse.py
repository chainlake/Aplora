"""Tests for the plan-006 parse module (CSV/XLSX/PDF) + DuckDB S3 guard.

S3 is faked at the module-seam level (``_download_bytes`` /
``_materialize_parquet`` / ``parse_parquet_source`` / ``configure_s3``);
real DuckDB still executes every local path, and real ``openpyxl`` /
``pandas`` / ``pypdf`` parse the committed fixtures in ``fixtures/``.
"""

from __future__ import annotations

import uuid
from pathlib import Path
from typing import Any, Dict

import pytest
from fastapi import HTTPException

from chainlake_connector.files import parse as parse_module
from chainlake_connector.files.parse import (
    _materialize_parquet as real_materialize_parquet,
)
from chainlake_connector.files.parse import (
    extract_document_text,
    extract_docx_text,
    extract_file_meta,
    extract_html_text,
    extract_pdf_text,
    extract_pptx_text,
    normalize_mime,
    parse_csv_source,
    parse_parquet_source,
    parse_table,
    parse_xlsx_bytes,
    parse_excel_bytes,
    _iter_sheet_frames,
)
from chainlake_connector.files.s3 import (
    build_s3_secret_statements,
    configure_s3,
    ensure_httpfs_loaded,
    resolve_s3_config,
    s3_url,
)
from chainlake_connector.main import (
    ExecuteQueryRequest,
    ParseFileRequest,
    execute_query,
    find_blocked_duckdb_statement,
    parse_file,
)

FIXTURES = Path(__file__).resolve().parent / "fixtures"


# ------------------------------------------------------------------
#  CSV
# ------------------------------------------------------------------


def test_csv_columns_row_count_and_preview():
    result = parse_csv_source(str(FIXTURES / "sample.csv"))
    assert result["columns"] == ["order_id", "customer", "total"]
    assert result["row_count"] == 8
    assert len(result["preview_rows"]) == 5
    assert result["preview_rows"][0][1] == "cust-1"


# ------------------------------------------------------------------
#  XLSX
# ------------------------------------------------------------------


def test_xlsx_per_sheet_schema_and_preview():
    data = (FIXTURES / "sample.xlsx").read_bytes()
    sheets = parse_xlsx_bytes(data)
    assert set(sheets) == {"orders", "notes"}
    orders = sheets["orders"]
    assert orders["columns"] == ["order_id", "customer", "total"]
    assert orders["row_count"] == 7
    assert len(orders["preview_rows"]) == 5
    assert sheets["notes"]["row_count"] == 2


def test_xlsx_only_sheet_and_missing_sheet():
    data = (FIXTURES / "sample.xlsx").read_bytes()
    sheets = parse_xlsx_bytes(data, only_sheet="notes")
    assert list(sheets) == ["notes"]
    with pytest.raises(ValueError, match="Sheet not found"):
        parse_xlsx_bytes(data, only_sheet="nope")


def test_merged_cells_are_forward_filled():
    # Regression: merged regions must be expanded to every cell (the openpyxl
    # read_only worksheet does not expose merged_cells, so the workbook-level
    # range is used instead). A2:A3 merged -> "Sales" should fill both rows.
    import io

    import openpyxl

    wb = openpyxl.Workbook()
    ws = wb.active
    ws["A1"] = "Dept"; ws["B1"] = "Name"
    ws.merge_cells("A2:A3"); ws["A2"] = "Sales"
    ws["B2"] = "Alice"; ws["B3"] = "Bob"
    buf = io.BytesIO(); wb.save(buf); data = buf.getvalue()

    frames = dict(_iter_sheet_frames(data))
    frame = frames[ws.title]
    assert list(frame["Dept"]) == ["Sales", "Sales"]
    assert list(frame["Name"]) == ["Alice", "Bob"]


def test_type_normalization_matches_across_formats():
    # `.xls` (xlrd) yields numeric floats and date serials; `.xlsx` (openpyxl)
    # yields int / datetime. After normalization both must agree: integral
    # floats -> int, midnight datetimes -> date, real floats/timed datetimes
    # untouched.
    import io
    import numbers

    import openpyxl
    from datetime import date, datetime

    wb = openpyxl.Workbook()
    ws = wb.active
    ws.append(["id", "amount", "d", "ts"])
    ws.append([5, 10.5, datetime(2024, 1, 15), datetime(2024, 1, 15, 13, 30)])
    buf = io.BytesIO()
    wb.save(buf)
    xlsx_frame = dict(_iter_sheet_frames(buf.getvalue()))[ws.title]

    # sample.xls mirrors the same logical columns (order_id/total/order_date).
    xls_frame = dict(_iter_sheet_frames((FIXTURES / "sample.xls").read_bytes()))["orders"]

    # Integer column: Integral and never a float, in BOTH formats.
    assert isinstance(xlsx_frame["id"].iloc[0], numbers.Integral)
    assert not isinstance(xlsx_frame["id"].iloc[0], float)
    assert isinstance(xls_frame["order_id"].iloc[0], numbers.Integral)
    assert not isinstance(xls_frame["order_id"].iloc[0], float)

    # Float column: stays float, in BOTH formats.
    assert isinstance(xlsx_frame["amount"].iloc[0], float)
    assert isinstance(xls_frame["total"].iloc[0], float)

    # Date column: collapses to `date`, in BOTH formats.
    assert isinstance(xlsx_frame["d"].iloc[0], date)
    assert xlsx_frame["d"].iloc[0] == date(2024, 1, 15)
    assert isinstance(xls_frame["order_date"].iloc[0], date)
    assert xls_frame["order_date"].iloc[0] == date(2024, 1, 15)

    # Timed datetime keeps its time (xlsx side; xls sample has no time).
    assert xlsx_frame["ts"].iloc[0] == datetime(2024, 1, 15, 13, 30)


# ------------------------------------------------------------------
#  XLS (legacy BIFF, via xlrd)
# ------------------------------------------------------------------


def test_xls_per_sheet_schema_and_preview():
    data = (FIXTURES / "sample.xls").read_bytes()
    sheets = parse_excel_bytes(data)
    assert set(sheets) == {"orders", "notes"}
    orders = sheets["orders"]
    assert orders["columns"] == ["order_id", "customer", "total", "order_date"]
    assert orders["row_count"] == 7
    assert len(orders["preview_rows"]) == 5
    assert sheets["notes"]["row_count"] == 2


def test_xls_only_sheet_and_missing_sheet():
    data = (FIXTURES / "sample.xls").read_bytes()
    sheets = parse_excel_bytes(data, only_sheet="notes")
    assert list(sheets) == ["notes"]
    with pytest.raises(ValueError, match="Sheet not found"):
        parse_excel_bytes(data, only_sheet="nope")


def test_format_sniffing_prefers_magic_bytes_over_mime():
    # A real ``.xls`` mislabeled with the ``.xlsx`` MIME must still parse as xls.
    data = (FIXTURES / "sample.xls").read_bytes()
    from chainlake_connector.files.parse import _excel_format

    assert _excel_format(data, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet") == "xls"


def test_download_bytes_uses_table_function_form():
    # Regression: DuckDB >=1.5 rejects scalar `SELECT read_blob(...)` with a
    # Binder error, which 500'd every /files/parse call in prod.
    from chainlake_connector.files.parse import _download_bytes

    seen = []

    class FakeConn:
        def execute(self, sql):
            seen.append(sql)

            class Result:
                def fetchall(self):
                    return [(b"bytes",)]

            return Result()

    assert _download_bytes("b", "k/f.xlsx", FakeConn()) == b"bytes"
    assert seen == ["SELECT content FROM read_blob('s3://b/k/f.xlsx')"]


def test_parquet_roundtrip_preserves_schema(tmp_path):
    import pandas as pd

    frame = pd.DataFrame({"a": [1, 2, 3], "b": ["x", "y", "z"]})
    location = str(tmp_path / "roundtrip.parquet")
    import duckdb

    conn = duckdb.connect()
    try:
        real_materialize_parquet(frame, location, conn)
        result = parse_parquet_source(location, conn)
    finally:
        conn.close()
    assert result["columns"] == ["a", "b"]
    assert result["row_count"] == 3
    assert result["preview_rows"] == [[1, "x"], [2, "y"], [3, "z"]]


# ------------------------------------------------------------------
#  Fake-S3 harness for parse_table end-to-end tests
# ------------------------------------------------------------------


class FakeS3:
    """In-memory object store backing the parse module's S3 seams."""

    def __init__(self, tmp_path: Path):
        self.tmp = tmp_path
        self.store: Dict[str, bytes] = {}
        self.configured = False

    def download(self, bucket: str, key: str, conn: Any) -> bytes:
        url = s3_url(bucket, key)
        if url not in self.store:
            raise ValueError(f"Object not found: {url}")
        return self.store[url]

    def materialize(self, df: Any, location: str, conn: Any) -> None:
        tmp_file = self.tmp / f"{uuid.uuid4().hex}.parquet"
        real_materialize_parquet(df, str(tmp_file), conn)
        self.store[location] = tmp_file.read_bytes()

    def read_parquet(self, source: str, conn: Any = None) -> Dict[str, Any]:
        if source in self.store:
            tmp_file = self.tmp / f"{uuid.uuid4().hex}.parquet"
            tmp_file.write_bytes(self.store[source])
            return parse_parquet_source(str(tmp_file), conn)
        return parse_parquet_source(source, conn)

    def install(self, monkeypatch: pytest.MonkeyPatch) -> None:
        def fake_configure(conn: Any) -> None:
            self.configured = True

        monkeypatch.setattr(parse_module, "_download_bytes", self.download)
        monkeypatch.setattr(parse_module, "_materialize_parquet", self.materialize)
        monkeypatch.setattr(parse_module, "parse_parquet_source", self.read_parquet)
        monkeypatch.setattr(parse_module, "configure_s3", fake_configure)


def test_parse_table_xlsx_end_to_end(tmp_path, monkeypatch):
    fake = FakeS3(tmp_path)
    fake.install(monkeypatch)
    fake.store[s3_url("b", "uploads/sample.xlsx")] = (FIXTURES / "sample.xlsx").read_bytes()

    result = parse_table("b", "uploads/sample.xlsx",
                         "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")

    assert fake.configured
    assert result["kind"] == "table"
    assert result["sheet"] == "orders"
    assert result["columns"] == ["order_id", "customer", "total"]
    assert result["row_count"] == 7
    assert len(result["preview_rows"]) == 5
    assert result["derived_key"] == "derived/sample/orders.parquet"
    assert result["sheets"] == {
        "orders": "derived/sample/orders.parquet",
        "notes": "derived/sample/notes.parquet",
    }
    # The derived Parquet really was written back (read-back schema above
    # came from it, and the bytes are in the store).
    assert s3_url("b", "derived/sample/orders.parquet") in fake.store


def test_parse_table_xls_end_to_end(tmp_path, monkeypatch):
    # Legacy ``.xls`` (BIFF) is parsed through xlrd and materialized to Parquet
    # through the same pipeline as ``.xlsx``.
    fake = FakeS3(tmp_path)
    fake.install(monkeypatch)
    fake.store[s3_url("b", "uploads/sample.xls")] = (FIXTURES / "sample.xls").read_bytes()

    result = parse_table("b", "uploads/sample.xls", "application/vnd.ms-excel")

    assert fake.configured
    assert result["kind"] == "table"
    assert result["sheet"] == "orders"
    assert result["columns"] == ["order_id", "customer", "total", "order_date"]
    assert result["row_count"] == 7
    assert len(result["preview_rows"]) == 5
    assert result["derived_key"] == "derived/sample/orders.parquet"
    assert result["sheets"] == {
        "orders": "derived/sample/orders.parquet",
        "notes": "derived/sample/notes.parquet",
    }
    assert s3_url("b", "derived/sample/orders.parquet") in fake.store


def test_parse_table_derived_prefix_overrides_stem(tmp_path, monkeypatch):
    # Plan 010: an org-scoped prefix replaces the legacy derived/<stem>/
    # layout so re-uploads overwrite the same objects (parse-then-read
    # roundtrip still goes through the prefixed keys).
    fake = FakeS3(tmp_path)
    fake.install(monkeypatch)
    fake.store[s3_url("b", "uploads/sample.xlsx")] = (FIXTURES / "sample.xlsx").read_bytes()

    result = parse_table(
        "b",
        "uploads/sample.xlsx",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        derived_prefix="derived/org-1/sales",
    )

    assert result["kind"] == "table"
    assert result["derived_key"] == "derived/org-1/sales/orders.parquet"
    assert result["sheets"] == {
        "orders": "derived/org-1/sales/orders.parquet",
        "notes": "derived/org-1/sales/notes.parquet",
    }
    assert s3_url("b", "derived/org-1/sales/orders.parquet") in fake.store
    # Legacy stem keys are NOT written when a prefix is given.
    assert s3_url("b", "derived/sample/orders.parquet") not in fake.store
    # Read-back schema came from the prefixed Parquet.
    assert result["columns"] == ["order_id", "customer", "total"]
    assert result["row_count"] == 7


def test_parse_table_empty_prefix_falls_back_to_stem(tmp_path, monkeypatch):
    fake = FakeS3(tmp_path)
    fake.install(monkeypatch)
    fake.store[s3_url("b", "uploads/sample.xlsx")] = (FIXTURES / "sample.xlsx").read_bytes()

    result = parse_table(
        "b",
        "uploads/sample.xlsx",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        derived_prefix="",
    )

    assert result["derived_key"] == "derived/sample/orders.parquet"


def test_parse_table_csv_ignores_derived_prefix(tmp_path, monkeypatch):
    fake = FakeS3(tmp_path)
    fake.install(monkeypatch)

    real_csv = parse_module.parse_csv_source

    def redirect(source: str, conn: Any) -> Dict[str, Any]:
        assert source == s3_url("b", "uploads/sample.csv")
        return real_csv(str(FIXTURES / "sample.csv"), conn)

    monkeypatch.setattr(parse_module, "parse_csv_source", redirect)
    result = parse_table("b", "uploads/sample.csv", "text/csv", derived_prefix="derived/org-1/sales")

    assert result["kind"] == "table"
    assert result["derived_key"] is None


def test_parse_table_csv_dispatches_without_derivation(tmp_path, monkeypatch):
    fake = FakeS3(tmp_path)
    fake.install(monkeypatch)

    real_csv = parse_module.parse_csv_source

    def redirect(source: str, conn: Any) -> Dict[str, Any]:
        assert source == s3_url("b", "uploads/sample.csv")
        return real_csv(str(FIXTURES / "sample.csv"), conn)

    monkeypatch.setattr(parse_module, "parse_csv_source", redirect)
    result = parse_table("b", "uploads/sample.csv", "text/csv")

    assert result["kind"] == "table"
    assert result["columns"] == ["order_id", "customer", "total"]
    assert result["row_count"] == 8
    assert result["derived_key"] is None


def test_parse_table_rejects_unsupported_mime_without_touching_s3(monkeypatch):
    # No MINIO_* env and no seams installed: an unsupported MIME must fail
    # as caller error (400 at the route) before any S3 setup is attempted.
    monkeypatch.delenv("MINIO_ENDPOINT", raising=False)
    with pytest.raises(ValueError, match="Unsupported file type"):
        parse_table("b", "uploads/app.zip", "application/zip")


def test_parse_table_pdf_end_to_end(tmp_path, monkeypatch):
    fake = FakeS3(tmp_path)
    fake.install(monkeypatch)
    fake.store[s3_url("b", "uploads/doc.pdf")] = build_text_pdf("hello pdf " * 20)

    result = parse_table("b", "uploads/doc.pdf", "application/pdf")

    assert result["kind"] == "document"
    assert "hello pdf" in result["text"]
    assert result["truncated"] is False


# ------------------------------------------------------------------
#  PDF cap
# ------------------------------------------------------------------


def build_text_pdf(text: str) -> bytes:
    """Minimal single-page PDF with a valid xref table (latin-1 text)."""
    esc = text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
    content = f"BT /F1 24 Tf 72 720 Td ({esc}) Tj ET".encode("latin-1", errors="replace")
    bodies = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
        b"/Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
        b"<< /Length " + str(len(content)).encode() + b" >>\nstream\n" + content + b"\nendstream",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for number, body in enumerate(bodies, start=1):
        offsets.append(len(out))
        out += f"{number} 0 obj\n".encode() + body + b"\nendobj\n"
    xref_pos = len(out)
    out += f"xref\n0 {len(bodies) + 1}\n".encode()
    out += b"0000000000 65535 f \n"
    for offset in offsets:
        out += f"{offset:010d} 00000 n \n".encode()
    out += (
        f"trailer\n<< /Size {len(bodies) + 1} /Root 1 0 R >>\n"
        f"startxref\n{xref_pos}\n%%EOF"
    ).encode()
    return bytes(out)


def test_pdf_cap_truncates_and_flags():
    data = build_text_pdf("abcdefghij" * 50)  # 500 chars
    full = extract_pdf_text(data)
    assert full["truncated"] is False
    assert full["char_count"] == 500

    capped = extract_pdf_text(data, cap=200)
    assert capped["truncated"] is True
    assert capped["char_count"] == 200
    assert capped["text"] == "abcdefghij" * 20
    assert full["page_count"] == 1
    assert capped["page_count"] == 1


def test_normalize_mime_strips_params():
    assert normalize_mime("audio/webm;codecs=opus") == "audio/webm"
    assert normalize_mime("Text/CSV ") == "text/csv"
    assert normalize_mime("") == "application/octet-stream"


# ------------------------------------------------------------------
#  DuckDB S3 guard
# ------------------------------------------------------------------


@pytest.mark.parametrize(
    "sql, label",
    [
        ("SELECT * FROM t; COPY t TO 's3://b/k.parquet' (FORMAT PARQUET)", "COPY .. TO"),
        ("select * from t; copy (select 1) to 's3://b/k'", "COPY .. TO"),
        ("INSTALL httpfs", "INSTALL"),
        ("install httpfs;", "INSTALL"),
        ("LOAD httpfs", "LOAD"),
        ("CREATE SECRET s (TYPE S3)", "CREATE SECRET"),
        ("create or replace secret s (type s3)", "CREATE SECRET"),
        ("SET memory_limit='1GB'", "SET"),
        ("set threads=4", "SET"),
        ("ATTACH 'other.db' AS o", "ATTACH"),
        ("DETACH o", "DETACH"),
        ("CALL my_macro()", "CALL"),
        ("PRAGMA database_list", "PRAGMA"),
        ("pragma version", "PRAGMA"),
    ],
)
def test_guard_blocks_writes_and_admin_statements(sql, label):
    assert find_blocked_duckdb_statement(sql) == label


@pytest.mark.parametrize(
    "sql",
    [
        "SELECT * FROM read_csv_auto('s3://b/uploads/sample.csv')",
        "WITH x AS (SELECT 1 AS a) SELECT * FROM x",
        "DESCRIBE SELECT * FROM t",
        "SHOW TABLES",
        # 'set'/'load' inside identifiers, literals and comments must not trip it.
        "SELECT offset_val, settings FROM t",
        "SELECT * FROM t WHERE note = 'call me back, install update'",
        "SELECT * FROM t -- pragma: keep this row\nWHERE a = 1",
        "SELECT * FROM payload WHERE body = 'COPY x TO y'",
    ],
)
def test_guard_allows_plain_table_reads(sql):
    assert find_blocked_duckdb_statement(sql) is None


# ------------------------------------------------------------------
#  s3.py units
# ------------------------------------------------------------------


def test_secret_statements_use_ssl_by_scheme():
    http = build_s3_secret_statements("http://minio.minio.svc.cluster.local:9000", "u", "p")
    assert len(http) == 1
    assert "USE_SSL false" in http[0]
    assert "ENDPOINT 'minio.minio.svc.cluster.local:9000'" in http[0]

    https = build_s3_secret_statements("https://s3.example.com", "u", "p")
    assert "USE_SSL true" in https[0]
    assert "ENDPOINT 's3.example.com'" in https[0]


def test_secret_statements_default_region_us_east_1():
    statements = build_s3_secret_statements("http://h:9000", "u", "p")
    assert "REGION 'us-east-1'" in statements[0]


def test_secret_statements_r2_region_auto():
    statements = build_s3_secret_statements(
        "https://121187bd20a105c5426f6850e73960b8.r2.cloudflarestorage.com", "u", "p", "auto"
    )
    assert "REGION 'auto'" in statements[0]
    assert "USE_SSL true" in statements[0]
    assert "ENDPOINT '121187bd20a105c5426f6850e73960b8.r2.cloudflarestorage.com'" in statements[0]


def test_secret_statements_escape_quotes():
    statements = build_s3_secret_statements("http://h:9000", "o'brien", "p")
    assert "KEY_ID 'o''brien'" in statements[0]


def test_s3_url_joins_bucket_and_key():
    assert s3_url("b", "a/c.csv") == "s3://b/a/c.csv"
    assert s3_url("b", "/a/c.csv") == "s3://b/a/c.csv"


def test_resolve_s3_config_prefers_args_then_env(monkeypatch):
    monkeypatch.setenv("MINIO_ENDPOINT", "http://env:9000")
    monkeypatch.setenv("MINIO_ACCESS_KEY", "env-user")
    monkeypatch.setenv("MINIO_SECRET_KEY", "env-pass")
    config = resolve_s3_config()
    assert config == {
        "endpoint": "http://env:9000",
        "access_key": "env-user",
        "secret_key": "env-pass",
        "region": "us-east-1",
    }


def test_resolve_s3_config_region_from_env(monkeypatch):
    monkeypatch.setenv("MINIO_ENDPOINT", "http://env:9000")
    monkeypatch.setenv("MINIO_ACCESS_KEY", "env-user")
    monkeypatch.setenv("MINIO_SECRET_KEY", "env-pass")
    monkeypatch.setenv("S3_REGION", "auto")
    assert resolve_s3_config()["region"] == "auto"


def test_resolve_s3_config_region_arg_wins(monkeypatch):
    monkeypatch.setenv("MINIO_ENDPOINT", "http://env:9000")
    monkeypatch.setenv("MINIO_ACCESS_KEY", "env-user")
    monkeypatch.setenv("MINIO_SECRET_KEY", "env-pass")
    monkeypatch.setenv("S3_REGION", "auto")
    assert resolve_s3_config(region="us-east-1")["region"] == "us-east-1"
    config = resolve_s3_config(endpoint="http://arg:9000")
    assert config["endpoint"] == "http://arg:9000"
    assert config["access_key"] == "env-user"


def test_resolve_s3_config_missing_is_server_misconfiguration(monkeypatch):
    monkeypatch.delenv("MINIO_ENDPOINT", raising=False)
    monkeypatch.delenv("MINIO_ACCESS_KEY", raising=False)
    monkeypatch.delenv("MINIO_SECRET_KEY", raising=False)
    with pytest.raises(RuntimeError, match="not configured"):
        resolve_s3_config()


def test_configure_s3_runs_preamble_in_order(monkeypatch):
    monkeypatch.setenv("MINIO_ENDPOINT", "http://minio:9000")
    monkeypatch.setenv("MINIO_ACCESS_KEY", "u")
    monkeypatch.setenv("MINIO_SECRET_KEY", "p")
    seen = []

    class FakeConn:
        def execute(self, sql):
            seen.append(sql)

    configure_s3(FakeConn())
    assert seen[0] == "LOAD httpfs"
    assert "CREATE OR REPLACE SECRET" in seen[1] and "TYPE S3" in seen[1]


def test_ensure_httpfs_loaded_prefers_zero_write_load():
    seen = []

    def execute(sql):
        seen.append(sql)

    ensure_httpfs_loaded(execute)
    assert seen == ["LOAD httpfs"]


def test_ensure_httpfs_loaded_falls_back_to_install():
    seen = []

    def execute(sql):
        seen.append(sql)
        if sql == "LOAD httpfs" and len(seen) == 1:
            raise RuntimeError("extension not installed")

    ensure_httpfs_loaded(execute)
    assert seen == ["LOAD httpfs", "INSTALL httpfs", "LOAD httpfs"]


# ------------------------------------------------------------------
#  main.py routes (direct calls, no TestClient — repo convention)
# ------------------------------------------------------------------


@pytest.mark.asyncio
async def test_parse_route_rejects_unsupported_mime(monkeypatch):
    monkeypatch.delenv("MINIO_ENDPOINT", raising=False)
    with pytest.raises(HTTPException) as exc_info:
        await parse_file(ParseFileRequest(bucket="b", key="k", mime="application/zip"))
    assert exc_info.value.status_code == 400


@pytest.mark.asyncio
async def test_parse_route_passes_through_parse_table(monkeypatch):
    import chainlake_connector.main as main_module

    def fake_parse_table(bucket: str, key: str, mime: str, *, sheet=None, derived_prefix=None, include_json=False, engine="auto", ocr=False):
        return {"kind": "table", "bucket": bucket, "key": key, "mime": mime, "sheet": sheet,
                "derived_prefix": derived_prefix, "engine": engine, "ocr": ocr}

    monkeypatch.setattr(main_module, "parse_table", fake_parse_table)
    result = await parse_file(ParseFileRequest(bucket="b", key="k.csv", mime="text/csv"))
    assert result["kind"] == "table"
    assert result["key"] == "k.csv"


@pytest.mark.asyncio
async def test_parse_route_forwards_derived_prefix(monkeypatch):
    # Plan 010: the gateway's derived/<orgId>/<slug> prefix reaches parse_table.
    import chainlake_connector.main as main_module

    seen = {}

    def fake_parse_table(bucket: str, key: str, mime: str, *, sheet=None, derived_prefix=None, include_json=False, engine="auto", ocr=False):
        seen.update(bucket=bucket, key=key, mime=mime, sheet=sheet, derived_prefix=derived_prefix, engine=engine, ocr=ocr)
        return {"kind": "table"}

    monkeypatch.setattr(main_module, "parse_table", fake_parse_table)
    result = await parse_file(
        ParseFileRequest(bucket="b", key="k.xlsx", mime="application/vnd.ms-excel",
                         derivedPrefix="derived/org-1/sales")
    )
    assert result["kind"] == "table"
    assert seen["derived_prefix"] == "derived/org-1/sales"
    assert seen["sheet"] is None


@pytest.mark.asyncio
async def test_execute_duckdb_s3_guard_rejects_before_any_connection():
    with pytest.raises(HTTPException) as exc_info:
        await execute_query(
            ExecuteQueryRequest(
                type="duckdb",
                parameters={"s3_endpoint": "http://minio:9000"},
                sql="SELECT * FROM t; INSTALL httpfs",
            )
        )
    assert exc_info.value.status_code == 400
    assert "INSTALL" in exc_info.value.detail


@pytest.mark.asyncio
async def test_execute_duckdb_s3_missing_keys_is_400(monkeypatch):
    monkeypatch.delenv("MINIO_ACCESS_KEY", raising=False)
    monkeypatch.delenv("MINIO_SECRET_KEY", raising=False)
    with pytest.raises(HTTPException) as exc_info:
        await execute_query(
            ExecuteQueryRequest(
                type="duckdb",
                parameters={"s3_endpoint": "http://minio:9000"},
                sql="SELECT 1",
            )
        )
    assert exc_info.value.status_code == 400


@pytest.mark.asyncio
async def test_execute_duckdb_in_memory_still_works():
    result = await execute_query(
        ExecuteQueryRequest(
            type="duckdb",
            parameters={"host": "", "database": ":memory:"},
            sql="SELECT 1 AS one",
        )
    )
    assert result["columns"] == ["one"]
    assert result["row_count"] == 1


@pytest.mark.asyncio
async def test_execute_duckdb_s3_preamble_shares_query_session(monkeypatch):
    # Regression: with NullPool every fresh :memory: session is a new empty
    # database, so the S3 SECRET preamble and the query MUST run on one
    # session. A TEMP VIEW created by the preamble is visible only on that
    # same session — with the old two-session wiring this SELECT 500s with
    # "does not exist".
    import chainlake_connector.main as main_module

    monkeypatch.setattr(main_module, "ensure_httpfs_loaded", lambda execute: None)
    monkeypatch.setattr(
        main_module,
        "build_s3_secret_statements",
        lambda endpoint, access_key, secret_key, region="us-east-1": [
            "CREATE TEMP VIEW preamble_marker AS SELECT 42 AS answer"
        ],
    )
    result = await execute_query(
        ExecuteQueryRequest(
            type="duckdb",
            parameters={
                "s3_endpoint": "http://minio:9000",
                "s3_access_key": "u",
                "s3_secret_key": "p",
            },
            sql="SELECT answer FROM preamble_marker",
        )
    )
    assert result["rows"] == [[42]]


# ------------------------------------------------------------------
#  Documents (PDF/Word/PowerPoint/HTML — docling preferred, legacy fallback)
# ------------------------------------------------------------------


def build_docx_bytes() -> bytes:
    import io

    from docx import Document

    doc = Document()
    doc.add_paragraph("Quarterly revenue grew 12%.")
    table = doc.add_table(rows=2, cols=2)
    table.cell(0, 0).text = "region"
    table.cell(0, 1).text = "amount"
    table.cell(1, 0).text = "east"
    table.cell(1, 1).text = "100"
    buffer = io.BytesIO()
    doc.save(buffer)
    return buffer.getvalue()


def build_pptx_bytes() -> bytes:
    import io

    from pptx import Presentation

    presentation = Presentation()
    slide = presentation.slides.add_slide(presentation.slide_layouts[6])
    textbox = slide.shapes.add_textbox(0, 0, 100, 100)
    textbox.text_frame.text = "Launch plan Q3"
    buffer = io.BytesIO()
    presentation.save(buffer)
    return buffer.getvalue()


def test_extract_docx_text_reads_paragraphs_and_tables():
    result = extract_docx_text(build_docx_bytes())
    assert result["truncated"] is False
    assert "Quarterly revenue grew 12%." in result["text"]
    assert "region | amount" in result["text"]
    assert "east | 100" in result["text"]
    assert result["char_count"] == len(result["text"])


def test_extract_pptx_text_reads_slides():
    result = extract_pptx_text(build_pptx_bytes())
    assert result["truncated"] is False
    assert "Launch plan Q3" in result["text"]
    assert result["page_count"] == 1


def test_extract_docx_text_carries_no_page_count():
    # Word flow layout has no inherent pages — the key stays absent (null).
    assert "page_count" not in extract_docx_text(build_docx_bytes())


def test_extract_html_text_strips_tags_and_scripts():
    raw = b"<html><head><style>.x{color:red}</style><script>alert(1)</script></head><body><h1>Hi</h1><p>a &amp; b</p></body></html>"
    result = extract_html_text(raw)
    assert "Hi" in result["text"]
    assert "a & b" in result["text"]
    assert "alert" not in result["text"]
    assert ".x" not in result["text"]


def test_extract_document_text_rejects_unknown_mime():
    with pytest.raises(ValueError):
        extract_document_text(b"data", "application/zip")


def test_extract_document_text_uses_legacy_engine_when_docling_disabled(monkeypatch):
    monkeypatch.delenv("DOCLING_ENABLED", raising=False)
    data = build_text_pdf("hello docling")
    result = extract_document_text(data, "application/pdf")
    assert result["engine"] == "pypdf"
    assert "hello docling" in result["text"]


def _stub_docling_document(markdown: str):
    class _StubDocument:
        def export_to_markdown(self) -> str:
            return markdown

        def model_dump_json(self) -> str:
            return '{"stub": true}'

    return _StubDocument()


def test_extract_document_text_prefers_docling_when_enabled(monkeypatch):
    monkeypatch.setenv("DOCLING_ENABLED", "1")
    monkeypatch.setattr(
        parse_module,
        "convert_docling_document",
        lambda data, *, filename, mime, ocr=False: _stub_docling_document("# Title\n\nbody"),
    )
    result = extract_document_text(b"%PDF-1.4 fake", "application/pdf", include_json=True)
    assert result["engine"] == "docling"
    assert result["text"] == "# Title\n\nbody"
    assert result["truncated"] is False
    assert result["docling_json"] == '{"stub": true}'


def test_extract_document_text_falls_back_when_docling_fails(monkeypatch):
    monkeypatch.setenv("DOCLING_ENABLED", "1")

    def _boom(data: bytes, *, filename: str, mime: str):
        raise RuntimeError("model missing")

    monkeypatch.setattr(parse_module, "convert_docling_document", _boom)
    data = build_text_pdf("fallback works")
    result = extract_document_text(data, "application/pdf")
    assert result["engine"] == "pypdf"
    assert "fallback works" in result["text"]
    assert "docling_json" not in result


def test_parse_table_document_branch_reports_engine(monkeypatch):
    data = build_text_pdf("parse me")
    monkeypatch.setattr(parse_module, "_download_bytes", lambda bucket, key, conn: data)
    monkeypatch.setattr(parse_module, "configure_s3", lambda conn: None)
    monkeypatch.delenv("DOCLING_ENABLED", raising=False)
    import duckdb

    monkeypatch.setattr(parse_module, "_duckdb_connect", duckdb.connect)
    result = parse_table("b", "k/doc.pdf", "application/pdf")
    assert result["kind"] == "document"
    assert result["engine"] == "pypdf"
    assert "parse me" in result["text"]


def test_docx_routes_through_parse_table(monkeypatch):
    monkeypatch.setattr(parse_module, "_download_bytes", lambda bucket, key, conn: build_docx_bytes())
    monkeypatch.setattr(parse_module, "configure_s3", lambda conn: None)
    import duckdb

    monkeypatch.setattr(parse_module, "_duckdb_connect", duckdb.connect)
    result = parse_table("b", "k/report.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document")
    assert result["kind"] == "document"
    assert result["engine"] == "docx"
    assert "Quarterly revenue grew 12%." in result["text"]


# ------------------------------------------------------------------
#  Office -> PDF preview conversion
# ------------------------------------------------------------------


def test_preview_extension_mapping():
    from chainlake_connector.files.parse import _preview_extension

    assert _preview_extension("application/vnd.openxmlformats-officedocument.wordprocessingml.document") == ".docx"
    assert _preview_extension("application/msword") == ".docx"
    assert _preview_extension("application/vnd.openxmlformats-officedocument.presentationml.presentation") == ".pptx"
    assert _preview_extension("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet") == ".xlsx"


def test_convert_office_rejects_non_office_mime():
    import pytest as _pytest

    from chainlake_connector.files.parse import convert_office_to_pdf

    with _pytest.raises(ValueError):
        convert_office_to_pdf(b"data", "application/pdf")


def test_convert_office_requires_soffice(monkeypatch):
    import pytest as _pytest

    from chainlake_connector.files import parse as parse_mod
    from chainlake_connector.files.parse import convert_office_to_pdf

    monkeypatch.setattr(parse_mod, "_soffice_available", lambda: False)
    with _pytest.raises(RuntimeError, match="not installed"):
        convert_office_to_pdf(b"data", "application/vnd.openxmlformats-officedocument.wordprocessingml.document")


def test_convert_office_end_to_end_with_fake_soffice(tmp_path, monkeypatch):
    import os
    import stat

    from chainlake_connector.files import parse as parse_mod
    from chainlake_connector.files.parse import convert_office_to_pdf

    script = tmp_path / "soffice"
    script.write_text(
        "#!/bin/sh\n"
        "outdir=''; input=''; prev=''\n"
        "for arg in \"$@\"; do\n"
        "  if [ \"$prev\" = '--outdir' ]; then outdir=\"$arg\"; fi\n"
        "  prev=\"$arg\"; input=\"$arg\"\n"
        "done\n"
        "printf '%%PDF-1.4 fake-preview' > \"$outdir/input.pdf\"\n"
    )
    script.chmod(script.stat().st_mode | stat.S_IEXEC)
    monkeypatch.setenv("PATH", f"{tmp_path}{os.pathsep}{os.environ.get('PATH', '')}")
    out = convert_office_to_pdf(b"fake-docx-bytes", "application/vnd.openxmlformats-officedocument.wordprocessingml.document")
    assert out == b"%PDF-1.4 fake-preview"


@pytest.mark.asyncio
async def test_preview_route_rejects_unsupported_mime():
    from fastapi import HTTPException

    from chainlake_connector.main import PreviewFileRequest, preview_file

    with pytest.raises(HTTPException) as exc_info:
        await preview_file(PreviewFileRequest(bucket="b", key="k/f.pdf", mime="application/pdf"))
    assert exc_info.value.status_code == 400


@pytest.mark.asyncio
async def test_preview_route_returns_base64(monkeypatch):
    from chainlake_connector.files import parse as parse_mod
    from chainlake_connector import main as main_mod
    from chainlake_connector.main import PreviewFileRequest, preview_file

    monkeypatch.setattr(parse_mod, "_download_bytes", lambda bucket, key, conn: b"docx-bytes")
    # preview_file resolves convert_office_to_pdf from main's namespace.
    monkeypatch.setattr(main_mod, "convert_office_to_pdf", lambda data, mime, **kwargs: b"%PDF-1.4 converted")
    monkeypatch.setenv("MINIO_ENDPOINT", "http://minio.test:9000")
    monkeypatch.setenv("MINIO_ACCESS_KEY", "u")
    monkeypatch.setenv("MINIO_SECRET_KEY", "p")
    import duckdb

    monkeypatch.setattr(parse_mod, "_duckdb_connect", duckdb.connect)
    result = await preview_file(PreviewFileRequest(bucket="b", key="k/f.docx", mime="application/vnd.openxmlformats-officedocument.wordprocessingml.document"))
    assert result["engine"] == "libreoffice"
    assert result["size"] == len(b"%PDF-1.4 converted")
    import base64

    assert base64.b64decode(result["preview_base64"]) == b"%PDF-1.4 converted"


def test_extract_file_meta_pdf_author():
    import io

    from pypdf import PdfReader, PdfWriter

    writer = PdfWriter()
    writer.add_blank_page(100, 100)
    writer.add_metadata({"/Author": "Jane Doe", "/Creator": "Acme Suite"})
    buffer = io.BytesIO()
    writer.write(buffer)
    meta = extract_file_meta(buffer.getvalue(), "application/pdf")
    assert meta["author"] == "Jane Doe"
    assert meta["creator"] == "Acme Suite"


def test_extract_file_meta_docx_core_properties():
    import io

    from docx import Document

    doc = Document()
    doc.core_properties.author = "John Smith"
    doc.core_properties.last_modified_by = "Anna Lee"
    doc.add_paragraph("hello")
    buffer = io.BytesIO()
    doc.save(buffer)
    meta = extract_file_meta(
        buffer.getvalue(),
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    )
    assert meta["author"] == "John Smith"
    assert meta["modified_by"] == "Anna Lee"


def test_extract_file_meta_never_raises():
    assert extract_file_meta(b"not a document", "application/pdf") == {}
    assert extract_file_meta(b"", "text/plain") == {}


def test_extract_document_text_carries_doc_meta():
    data = build_text_pdf("hello world")
    out = extract_document_text(data, "application/pdf", filename="m.pdf")
    assert out["doc_meta"] == {}


# ------------------------------------------------------------------
#  Parse engine selection (fast / docling / auto) + likely_scanned
# ------------------------------------------------------------------


def test_engine_fast_never_touches_docling(monkeypatch):
    from chainlake_connector.files import parse as parse_mod

    monkeypatch.setenv("DOCLING_ENABLED", "1")
    called = []

    def _boom(data: bytes, *, filename: str, mime: str):
        called.append((filename, mime))
        raise AssertionError("docling must not load on the fast path")

    monkeypatch.setattr(parse_mod, "convert_docling_document", _boom)
    data = build_text_pdf("fast path text " * 20)
    out = extract_document_text(data, "application/pdf", filename="f.pdf", engine="fast")
    assert out["engine"] == "pypdf"
    assert "fast path text" in out["text"]
    assert called == []
    assert out["page_count"] == 1
    assert out["char_count"] == len(out["text"])
    assert out["likely_scanned"] is False


def test_engine_fast_marks_empty_pdf_likely_scanned():
    import io

    from pypdf import PdfWriter

    writer = PdfWriter()
    writer.add_blank_page(595, 842)
    buffer = io.BytesIO()
    writer.write(buffer)
    out = extract_document_text(buffer.getvalue(), "application/pdf", filename="scan.pdf", engine="fast")
    assert out["engine"] == "pypdf"
    assert out["text"] == ""
    assert out["page_count"] == 1
    assert out["likely_scanned"] is True


def test_likely_scanned_threshold_is_env_tunable(monkeypatch):
    from chainlake_connector.files.parse import is_likely_scanned

    assert is_likely_scanned(0, 1) is True
    assert is_likely_scanned(5000, 10) is False
    assert is_likely_scanned(5000, None) is False
    assert is_likely_scanned(5000, 0) is False
    monkeypatch.setenv("FAST_SCANNED_CHARS_PER_PAGE", "10000")
    assert is_likely_scanned(5000, 10) is True
    monkeypatch.setenv("FAST_SCANNED_CHARS_PER_PAGE", "not-a-number")
    assert is_likely_scanned(5000, 10) is False


def test_engine_docling_requires_enabled_docling(monkeypatch):
    monkeypatch.delenv("DOCLING_ENABLED", raising=False)
    with pytest.raises(RuntimeError, match="not enabled"):
        extract_document_text(b"%PDF-1.4 fake", "application/pdf", engine="docling")


def test_engine_docling_failure_raises_without_fallback(monkeypatch):
    from chainlake_connector.files import parse as parse_mod

    monkeypatch.setenv("DOCLING_ENABLED", "1")

    def _boom(data: bytes, *, filename: str, mime: str):
        raise RuntimeError("model missing")

    monkeypatch.setattr(parse_mod, "convert_docling_document", _boom)
    with pytest.raises(RuntimeError, match="docling parse failed"):
        extract_document_text(build_text_pdf("x"), "application/pdf", engine="docling")


def test_unknown_engine_rejected():
    with pytest.raises(ValueError, match="Unknown parse engine"):
        extract_document_text(b"x", "application/pdf", engine="turbo")


def test_parse_table_forwards_engine(monkeypatch):
    seen = {}
    real_legacy = parse_module.extract_document_text

    def _spy(data: bytes, mime: str, **kwargs):
        seen.update(kwargs)
        return real_legacy(data, mime, **kwargs)

    monkeypatch.setattr(parse_module, "_download_bytes", lambda bucket, key, conn: build_text_pdf("spy content " * 20))
    monkeypatch.setattr(parse_module, "configure_s3", lambda conn: None)
    monkeypatch.setattr(parse_module, "extract_document_text", _spy)
    import duckdb

    monkeypatch.setattr(parse_module, "_duckdb_connect", duckdb.connect)
    result = parse_table("b", "k/doc.pdf", "application/pdf", engine="fast")
    assert result["kind"] == "document"
    assert result["engine"] == "pypdf"
    assert seen.get("engine") == "fast"
    assert result["likely_scanned"] is False


@pytest.mark.asyncio
async def test_parse_route_rejects_unknown_engine():
    from fastapi import HTTPException

    from chainlake_connector.main import ParseFileRequest, parse_file

    with pytest.raises(HTTPException) as exc_info:
        await parse_file(ParseFileRequest(bucket="b", key="k", mime="application/pdf", engine="turbo"))
    assert exc_info.value.status_code == 400


@pytest.mark.asyncio
async def test_parse_route_fast_bypasses_gate(monkeypatch):
    from chainlake_connector import main as main_mod
    from chainlake_connector.main import ParseFileRequest, parse_file

    entered_gate = []

    async def _spy_gate(key, fn):
        entered_gate.append(key)
        return await fn()

    monkeypatch.setattr(main_mod, "run_gated", _spy_gate)
    monkeypatch.setattr(
        parse_module, "_download_bytes", lambda bucket, key, conn: build_text_pdf("route fast")
    )
    monkeypatch.setattr(parse_module, "configure_s3", lambda conn: None)
    import duckdb

    monkeypatch.setattr(parse_module, "_duckdb_connect", duckdb.connect)
    result = await parse_file(ParseFileRequest(bucket="b", key="k/f.pdf", mime="application/pdf", engine="fast"))
    assert result["kind"] == "document"
    assert result["engine"] == "pypdf"
    assert entered_gate == []


# ------------------------------------------------------------------
#  Docling gate: concurrency cap + in-flight de-dup + queue timeout
# ------------------------------------------------------------------


@pytest.mark.asyncio
async def test_docling_gate_caps_concurrency(monkeypatch):
    import asyncio

    from chainlake_connector.files import docling_gate
    from chainlake_connector.files.docling_gate import reset_for_tests, run_gated

    monkeypatch.setenv("DOCLING_MAX_CONCURRENCY", "1")
    reset_for_tests()
    try:
        running = 0
        peak = 0
        release = asyncio.Event()

        async def _work():
            nonlocal running, peak
            running += 1
            peak = max(peak, running)
            await release.wait()
            running -= 1
            return "done"

        first = asyncio.ensure_future(run_gated(("a",), _work))
        await asyncio.sleep(0.05)
        second = asyncio.ensure_future(run_gated(("b",), _work))
        await asyncio.sleep(0.05)
        # Second request waits: only one conversion runs at a time.
        assert peak == 1
        release.set()
        assert await first == "done"
        assert await second == "done"
        assert peak == 1
    finally:
        reset_for_tests()


@pytest.mark.asyncio
async def test_docling_gate_dedups_same_key(monkeypatch):
    import asyncio

    from chainlake_connector.files.docling_gate import reset_for_tests, run_gated

    monkeypatch.setenv("DOCLING_MAX_CONCURRENCY", "2")
    reset_for_tests()
    try:
        calls = 0

        async def _work():
            nonlocal calls
            calls += 1
            await asyncio.sleep(0.05)
            return "shared"

        results = await asyncio.gather(
            run_gated(("same",), _work),
            run_gated(("same",), _work),
            run_gated(("same",), _work),
        )
        assert results == ["shared", "shared", "shared"]
        assert calls == 1
    finally:
        reset_for_tests()


@pytest.mark.asyncio
async def test_docling_gate_queue_timeout_is_503(monkeypatch):
    import asyncio

    from chainlake_connector.files.docling_gate import reset_for_tests, run_gated

    monkeypatch.setenv("DOCLING_MAX_CONCURRENCY", "1")
    monkeypatch.setenv("DOCLING_QUEUE_TIMEOUT_SECS", "0.05")
    reset_for_tests()
    try:
        release = asyncio.Event()

        async def _slow():
            await release.wait()
            return "slow"

        first = asyncio.ensure_future(run_gated(("x",), _slow))
        await asyncio.sleep(0.02)
        with pytest.raises(TimeoutError, match="overloaded"):
            await run_gated(("y",), _slow)
        release.set()
        assert await first == "slow"
    finally:
        reset_for_tests()


# ------------------------------------------------------------------
#  Garbled-text detection (fast path quality gate)
# ------------------------------------------------------------------


def test_garbled_clean_chinese_and_english_pass():
    from chainlake_connector.files.parse import is_likely_garbled

    clean_zh = (
        "庄子以内圣外王之道为旨归，心斋与坐忘为修身之要。前者虚静其心，后者忘却是非。"
        "是以圣人处无为之事，行不言之教，万物作而弗始也。" * 6
    )
    assert len("".join(clean_zh.split())) >= 200
    assert is_likely_garbled(clean_zh) is False
    clean_en = (
        "The quarterly report shows revenue growth of twelve percent across all regions. "
        "Operating margins expanded as cloud adoption accelerated through the second half. "
        "Management expects the trend to continue into next year, led by services. "
        "Risks include currency swings, supply delays, and softer demand in Europe. "
        "The board approved a dividend increase and a new buyback program. "
        "Cash flow from operations covered capital spending twice over this period. "
    )
    assert is_likely_garbled(clean_en) is False
    mixed = (clean_zh + clean_en) * 2
    assert is_likely_garbled(mixed) is False


def test_garbled_replacement_chars_flagged():
    from chainlake_connector.files.parse import is_likely_garbled

    bad = ("庄子曰\ufffd\ufffd逍遥\ufffdyou" * 40)[:2000]
    assert is_likely_garbled(bad) is True


def test_garbled_cid_markers_flagged():
    from chainlake_connector.files.parse import is_likely_garbled

    bad = "".join(f"(cid:{100 + (i % 50)})" for i in range(300))
    assert is_likely_garbled(bad) is True


def test_garbled_repeated_char_flagged():
    from chainlake_connector.files.parse import is_likely_garbled

    assert is_likely_garbled("a" * 2000) is True
    assert is_likely_garbled("\u3000" * 2000) is True


def test_garbled_empty_and_short_exempt():
    from chainlake_connector.files.parse import is_likely_garbled

    assert is_likely_garbled("") is True
    assert is_likely_garbled("   \n  ") is True
    # Short strings are statistically meaningless: never flagged.
    assert is_likely_garbled("abc ??? ***") is False


def test_garbled_thresholds_env_tunable(monkeypatch):
    from chainlake_connector.files import parse as parse_mod

    # 5% replacement chars inside otherwise clean prose: readable share
    # stays high, so only the replacement tripwire fires.
    sents = [
        "Revenue grew twelve percent across all regions this quarter.",
        "Operating margins expanded as cloud adoption accelerated.",
        "Management expects services to lead growth into next year.",
        "The board approved a dividend increase and buyback program.",
        "Cash flow covered capital spending twice over this period.",
        "Currency swings and supply delays remain the key risks.",
    ]
    bad = "".join((s + " \ufffd\ufffd ") for s in sents * 6)[:2000]
    monkeypatch.setenv("FAST_GARBLED_REPLACEMENT_RATIO", "0.99")
    assert parse_mod.is_likely_garbled(bad) is False
    monkeypatch.setenv("FAST_GARBLED_REPLACEMENT_RATIO", "not-a-number")
    assert parse_mod.is_likely_garbled(bad) is True


def test_fast_extract_reports_likely_garbled():
    data = build_text_pdf(
        "Quarterly revenue grew twelve percent. Margins expanded on cloud mix. "
        "The board approved a dividend and a new buyback program this period. "
    )
    out = extract_document_text(data, "application/pdf", filename="f.pdf", engine="fast")
    assert out["likely_garbled"] is False
    assert out["likely_scanned"] is False


# ------------------------------------------------------------------
#  Docling gate: cancellation safety, TTL result cache, engine keys
# ------------------------------------------------------------------


@pytest.mark.asyncio
async def test_gate_cancel_does_not_release_semaphore_early(monkeypatch):
    import asyncio

    from chainlake_connector.files import docling_gate
    from chainlake_connector.files.docling_gate import reset_for_tests, run_gated

    monkeypatch.setenv("DOCLING_MAX_CONCURRENCY", "1")
    reset_for_tests()
    try:
        release = asyncio.Event()
        started = asyncio.Event()

        async def _slow():
            started.set()
            await release.wait()
            return "slow-result"

        waiter = asyncio.ensure_future(run_gated(("k-cancel",), _slow))
        await asyncio.wait_for(started.wait(), timeout=5)
        # A second waiter joins the same run.
        joiner = asyncio.ensure_future(run_gated(("k-cancel",), _slow))
        await asyncio.sleep(0.05)
        # Cancelling the first waiter must not disturb the shared run:
        # it raises CancelledError in the waiter only.
        waiter.cancel()
        with pytest.raises(asyncio.CancelledError):
            await waiter
        # The slot is still held (concurrency 1): a different key queues.
        queued: list[str] = []

        async def _other():
            queued.append("ran")
            return "other"

        other = asyncio.ensure_future(run_gated(("k-other",), _other))
        await asyncio.sleep(0.05)
        assert queued == []
        # Finishing the shared run releases the slot and serves the joiner.
        release.set()
        assert await joiner == "slow-result"
        assert await other == "other"
        assert queued == ["ran"]
    finally:
        reset_for_tests()


@pytest.mark.asyncio
async def test_gate_reuses_completed_result_without_rerunning(monkeypatch):
    import asyncio

    from chainlake_connector.files.docling_gate import reset_for_tests, run_gated

    monkeypatch.setenv("DOCLING_MAX_CONCURRENCY", "1")
    reset_for_tests()
    try:
        calls = 0

        async def _work():
            nonlocal calls
            calls += 1
            await asyncio.sleep(0.01)
            return {"kind": "document", "engine": "docling", "text": "hello"}

        first = await run_gated(("k-cache",), _work)
        assert first["text"] == "hello"
        assert "cached" not in first
        second = await run_gated(("k-cache",), _work)
        assert second["text"] == "hello"
        assert second["cached"] is True
        assert calls == 1
    finally:
        reset_for_tests()


@pytest.mark.asyncio
async def test_gate_dedup_key_includes_engine(monkeypatch):
    import asyncio

    from chainlake_connector.files.docling_gate import gate_key, reset_for_tests, run_gated

    assert gate_key("b", "k", "m", True, "auto") != gate_key("b", "k", "m", True, "docling")
    assert gate_key("b", "k", "m", True, "auto") == gate_key("b", "k", "m", True, "auto")
    monkeypatch.setenv("DOCLING_MAX_CONCURRENCY", "1")
    reset_for_tests()
    try:
        calls: list[str] = []

        async def _work(tag: str):
            async def _inner():
                calls.append(tag)
                await asyncio.sleep(0.02)
                return tag

            return await _inner()

        release = asyncio.Event()

        async def _slow_auto():
            calls.append("auto")
            await release.wait()
            return "auto-result"

        first = asyncio.ensure_future(run_gated(gate_key("b", "k", "m", False, "auto"), _slow_auto))
        await asyncio.sleep(0.05)
        # A docling request for the same bytes does NOT join the auto run:
        # it queues behind the held slot instead of sharing the future.
        second = asyncio.ensure_future(run_gated(gate_key("b", "k", "m", False, "docling"), lambda: _work("docling")))
        await asyncio.sleep(0.05)
        release.set()
        assert await first == "auto-result"
        assert await second == "docling"
        assert sorted(calls) == ["auto", "docling"]
    finally:
        reset_for_tests()


@pytest.mark.asyncio
async def test_parse_route_503_carries_retry_after(monkeypatch):
    from fastapi import HTTPException

    from chainlake_connector.main import ParseFileRequest, parse_file

    async def _exploding_parse(*args: object, **kwargs: object):
        raise AssertionError("must not run: the gate must refuse first")

    monkeypatch.setattr("chainlake_connector.main.parse_table", _exploding_parse)
    import chainlake_connector.files.docling_gate as gate_mod

    monkeypatch.setattr(gate_mod, "max_concurrency", lambda: 1)
    monkeypatch.setenv("DOCLING_QUEUE_TIMEOUT_SECS", "0.05")
    gate_mod.reset_for_tests()

    # Occupy the single slot with a hanging run (direct semaphore hold).
    sem = gate_mod._get_semaphore()
    await sem.acquire()
    try:
        with pytest.raises(HTTPException) as exc_info:
            await parse_file(
                ParseFileRequest(bucket="b", key="k/f.pdf", mime="application/pdf", engine="docling")
            )
    finally:
        sem.release()
        gate_mod.reset_for_tests()
    assert exc_info.value.status_code == 503
    assert exc_info.value.headers is not None
    assert "retry-after" in {k.lower() for k in exc_info.value.headers}


def test_garbled_traditional_mixed_and_japanese_pass():
    from chainlake_connector.files.parse import is_likely_garbled

    trad = (
        "專案報告顯示本地生產總值增長百分之十二，出口貿易表現強勁，失業率維持低位。"
        "政府表示將繼續推動創新科技發展，並加強與大灣區城市的合作交流。" * 6
    )
    assert is_likely_garbled(trad) is False
    mixed = (" quarterly revenue 季度收入 grew 十二 percent，各 region 地區表現良好。" * 25)[:2000]
    assert is_likely_garbled(mixed) is False
    japanese = (
        "本日の会議では四半期の売上について議論した。新製品の開発は順調に進んでいる。"
        "来月の展示会に向けて準備を進める必要がある。顧客からの評価も高い。" * 6
    )
    assert is_likely_garbled(japanese) is False


def test_garbled_text_with_rare_chars_passes():
    # Legit prose stays legit even with a few genuinely rare characters.
    from chainlake_connector.files.parse import is_likely_garbled

    body = (
        "考古队在遗址中发现了青铜器皿，上面刻有铭文。"
        "专家认为这些文物反映了当时的社会生活与宗教信仰。"
        "饕餮纹是青铜器上常见的装饰图案之一，具有神秘色彩。" * 6
    )
    assert is_likely_garbled(body) is False


def test_garbled_random_valid_cjk_flagged():
    # Deterministic pseudo-uniform sampling over the BMP CJK block:
    # valid codepoints, near-zero common coverage -> wrong-map signature.
    from chainlake_connector.files.parse import is_likely_garbled

    chars = [chr(0x4E00 + ((i * 37) % 0x5200)) for i in range(600)]
    assert is_likely_garbled("".join(chars)) is True


def test_garbled_mojibake_latin1_soup_flagged():
    # UTF-8 CJK bytes misdecoded as single-byte text: mostly Latin-1
    # supplement with almost no real CJK. Legit French stays below.
    from chainlake_connector.files.parse import is_likely_garbled

    mojibake = ("åº„å­\x90éƒ¨åˆ†é”™è¯¯" * 60)[:2000]
    assert is_likely_garbled(mojibake) is True
    french = (
        "Le rapport annuel présente une croissance soutenue des activités. "
        "L'année dernière, les résultats ont dépassé nos prévisions grâce à l'exportation. "
        "Café crème servi à côté, naïve élève exagère. " * 12
    )[:2000]
    assert is_likely_garbled(french) is False


def test_garbled_short_cjk_exempt():
    from chainlake_connector.files.parse import is_likely_garbled

    assert is_likely_garbled("庄子曰") is False


def test_gate_key_includes_ocr_flag():
    from chainlake_connector.files.docling_gate import gate_key

    assert gate_key("b", "k", "m", False, "docling") != gate_key("b", "k", "m", False, "docling", True)
    assert gate_key("b", "k", "m", False, "docling", True) == gate_key("b", "k", "m", False, "docling", True)
    # Default off — old 5-tuple callers get the non-OCR key.
    assert gate_key("b", "k", "m", False, "docling") == gate_key("b", "k", "m", False, "docling", False)


def test_parse_file_request_ocr_defaults_off():
    from chainlake_connector.main import ParseFileRequest

    req = ParseFileRequest(bucket="b", key="k", mime="application/pdf")
    assert req.ocr is False
    assert ParseFileRequest(bucket="b", key="k", mime="application/pdf", ocr=True).ocr is True


def test_ocr_converter_is_separate_cache(monkeypatch):
    import chainlake_connector.files.parse as parse_mod

    built: list[bool] = []
    real_new = parse_mod._new_docling_converter

    def spy(force_ocr: bool = False):
        built.append(force_ocr)
        raise RuntimeError("no docling in unit tests")

    monkeypatch.setattr(parse_mod, "_new_docling_converter", spy)
    parse_mod._docling_converter = None
    parse_mod._docling_converter_ocr = None
    try:
        try:
            parse_mod._get_docling_converter(force_ocr=True)
        except RuntimeError:
            pass
        try:
            parse_mod._get_docling_converter()
        except RuntimeError:
            pass
        assert built == [True, False]
    finally:
        parse_mod._docling_converter = None
        parse_mod._docling_converter_ocr = None
        monkeypatch.setattr(parse_mod, "_new_docling_converter", real_new)
