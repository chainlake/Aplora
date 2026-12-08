"""Parse agent-uploaded files into queryable / readable form (plan 006).

Dispatch by upload MIME (the gateway stores ``kind`` at upload so later
routing never re-sniffs; here the MIME arrives from ``POST /files/parse``):

* ``text/csv`` — read straight from S3 with DuckDB ``read_csv_auto``; no
  derivation step, so ``derived_key`` is ``None``.
* Excel (``.xls`` / ``.xlsx``) — sheet bytes via DuckDB ``read_blob`` from
  S3, per-sheet frames via ``openpyxl`` (``.xlsx``) or ``xlrd`` (``.xls``) +
  ``pandas``, each sheet
  materialized as Parquet under ``derived/`` (plan 010: under the caller's
  ``derived_prefix`` when given, else the legacy ``derived/<stem>/`` dir;
  written back with DuckDB's
  native ``COPY ... (FORMAT PARQUET)`` — no ``pyarrow`` dependency), then
  read back for the reported schema.
* Documents (PDF / Word / PowerPoint / HTML) — text via ``docling`` when
  enabled (``DOCLING_ENABLED=1`` + the ``docling`` extra installed), else
  the bundled legacy extractors (``pypdf`` / ``python-docx`` /
  ``python-pptx`` / stdlib HTML stripping), capped at ``PDF_TEXT_CAP``
  characters with a ``truncated`` flag. The response carries ``engine`` so
  callers can tell which extractor produced the text.

Anything else raises ``ValueError`` (the route maps it to 400).

Test seams: ``_download_bytes`` and ``_materialize_parquet`` are module-level
functions so tests can redirect S3 traffic to local fixtures without MinIO.
``convert_docling_document`` is a module-level seam so tests can stub docling
without installing its (heavy) model stack.
"""

from __future__ import annotations

import io
import math
import os
import re
import shutil
import subprocess
import tempfile
from datetime import date, datetime
from html.parser import HTMLParser
from typing import Any, Dict, List, Optional

from .s3 import configure_s3, s3_url

PREVIEW_LIMIT = 5
PDF_TEXT_CAP = 200_000
#: Converted preview PDFs larger than this are refused (base64 JSON would
#: explode; the gateway stores what fits).
PREVIEW_PDF_MAX_BYTES = 32 * 1024 * 1024
#: soffice hangs on corrupt inputs; the gateway fetch timeout is the outer
#: bound, this keeps one file from eating a worker indefinitely.
SOFFICE_TIMEOUT_SECS = 240

CSV_MIMES = {"text/csv"}
EXCEL_MIMES = {
    "application/vnd.ms-excel",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
}
PDF_MIMES = {"application/pdf"}
DOCX_MIMES = {
    "application/msword",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
}
PPTX_MIMES = {"application/vnd.openxmlformats-officedocument.presentationml.presentation"}
HTML_MIMES = {"text/html"}
#: Legacy MS-Office binaries (LibreOffice reads them better than any
#: pure-python reader we ship).
LEGACY_OFFICE_MIMES = {
    "application/msword",
    "application/vnd.ms-excel",
    "application/vnd.ms-powerpoint",
}
#: MIME sets convertible to PDF for human preview via LibreOffice
#: (DOCX_MIMES already covers msword, EXCEL_MIMES covers ms-excel).
PREVIEW_CONVERT_MIMES = DOCX_MIMES | PPTX_MIMES | EXCEL_MIMES | LEGACY_OFFICE_MIMES
#: Every MIME the document branch accepts. Docling (when enabled) handles all
#: of them; the legacy fallbacks cover each one without extra models.
DOCUMENT_MIMES = PDF_MIMES | DOCX_MIMES | PPTX_MIMES | HTML_MIMES

#: Env flag gating docling. Off by default: docling downloads ~100MB+ of
#: layout weights on first use and substantially grows the image, so it is an
#: opt-in ``docling`` extra + explicit flag, never a hard dependency.
DOCLING_ENABLED_ENV = "DOCLING_ENABLED"
#: Env flag for docling's EasyOCR pass (model downloads on first OCR use).
#: Off by default — layout + text extraction already fixes the reported
#: "compressed binary stream" class of pypdf failures; OCR is only needed
#: for scanned/image-only pages.
DOCLING_OCR_ENV = "DOCLING_OCR"
#: Average chars/page below which a fast-extracted PDF counts as
#: "likely scanned" (image-only pages yield ~0 extractable chars). The
#: gateway uses this to decide whether the cheap path suffices or docling
#: (layout/OCR-capable) is required. Text PDFs run in the hundreds+ per
#: page; scanned ones near zero — 100 is a conservative split.
FAST_SCANNED_CHARS_PER_PAGE_ENV = "FAST_SCANNED_CHARS_PER_PAGE"
FAST_SCANNED_CHARS_PER_PAGE_DEFAULT = 100
#: Garbled-text heuristics for the fast path (all ratios, env-tunable).
#: pypdf on CJK PDFs without ToUnicode maps typically emits replacement
#: chars, literal "(cid:NNN)" markers, or mojibake - with PLENTY of
#: characters, so the scanned heuristic (char count) does not catch it.
#: Defaults are conservative: clean Chinese/English prose scores far from
#: every tripwire (see tests).
FAST_GARBLED_REPLACEMENT_RATIO_ENV = "FAST_GARBLED_REPLACEMENT_RATIO"
FAST_GARBLED_REPLACEMENT_RATIO_DEFAULT = 0.02
FAST_GARBLED_CID_RATIO_ENV = "FAST_GARBLED_CID_RATIO"
FAST_GARBLED_CID_RATIO_DEFAULT = 0.02
FAST_GARBLED_READABLE_MIN_ENV = "FAST_GARBLED_READABLE_MIN"
FAST_GARBLED_READABLE_MIN_DEFAULT = 0.70
#: Windowed character-diversity floor. unique/total converges DOWN as
#: text grows (finite vocabulary), so a global ratio would eventually flag
#: every long document. Windows of 500 chars (step 250) are judged
#: independently; >50% degenerate windows means degenerate output.
FAST_GARBLED_UNIQUE_MIN_RATIO_ENV = "FAST_GARBLED_UNIQUE_MIN_RATIO"
FAST_GARBLED_UNIQUE_MIN_RATIO_DEFAULT = 0.05
FAST_GARBLED_UNIQUE_WINDOW = 500
FAST_GARBLED_UNIQUE_STEP = 250
#: Minimum non-space characters before the heuristics apply (short
#: strings are statistically meaningless).
FAST_GARBLED_MIN_CHARS_ENV = "FAST_GARBLED_MIN_CHARS"
FAST_GARBLED_MIN_CHARS_DEFAULT = 200
#: Mojibake signature: share of Latin-1-supplement chars (U+0080-U+00FF)
#: typical when CJK UTF-8 bytes are decoded as single-byte text. Legit
#: European prose stays far below; CJK mojibake is mostly such chars.
FAST_GARBLED_MOJIBAKE_RATIO_ENV = "FAST_GARBLED_MOJIBAKE_RATIO"
FAST_GARBLED_MOJIBAKE_RATIO_DEFAULT = 0.15
#: ...unless the text is genuinely CJK-heavy (mixed documents).
FAST_GARBLED_MOJIBAKE_CJK_MAX_ENV = "FAST_GARBLED_MOJIBAKE_CJK_MAX"
FAST_GARBLED_MOJIBAKE_CJK_MAX_DEFAULT = 0.10
#: Common-character coverage for CJK text: share of CJK chars that are
#: either in COMMON_CJK below or in small closed ranges (kana, jamo,
#: hangul syllables, bopomofo). Random-but-valid CJK (wrong ToUnicode
#: maps) scores near zero; normal prose scores far above the default.
FAST_GARBLED_COMMON_MIN_RATIO_ENV = "FAST_GARBLED_COMMON_MIN_RATIO"
FAST_GARBLED_COMMON_MIN_RATIO_DEFAULT = 0.50
#: Minimum CJK chars before the coverage check applies (short CJK
#: snippets are statistically meaningless).
FAST_GARBLED_COMMON_MIN_CHARS_ENV = "FAST_GARBLED_COMMON_MIN_CHARS"
FAST_GARBLED_COMMON_MIN_CHARS_DEFAULT = 50

#: Parse engine selection for ``extract_document_text`` / ``parse_table`` /
#: ``POST /files/parse``. ``auto`` preserves the historical behavior
#: (docling first when enabled, legacy fallback); ``fast`` uses only the
#: bundled legacy extractors and never imports docling (seconds, no models);
#: ``docling`` forces the docling path and raises when it is unavailable.
PARSE_ENGINES = ("auto", "fast", "docling")

_TRUE_VALUES = {"1", "true", "yes", "on"}


def _env_flag(name: str) -> bool:
    return os.environ.get(name, "").strip().lower() in _TRUE_VALUES


def _quote_literal(value: str) -> str:
    return value.replace("'", "''")


def _duckdb_connect() -> Any:
    import duckdb

    return duckdb.connect()


RESULT_CACHE_VERSION = 1


def _upload_bytes(payload_json: str, bucket: str, key: str, conn: Any) -> None:
    """Write one JSON document to ``s3://bucket/key`` via DuckDB ``COPY TO``.

    Test seam: stub this (and ``_download_bytes``) to redirect S3 traffic to
    local fixtures. Production goes through the httpfs SECRET preamble, the
    same as reads — no new credentials surface.
    """
    from .s3 import configure_s3, s3_url, upload_bytes_sql

    configure_s3(conn)
    conn.execute(upload_bytes_sql(bucket, key, payload_json))


def is_valid_result_key(key: str | None) -> bool:
    """Accept only tenant-scoped derived keys (gateway-owned layout).

    The connector must never infer tenants or write outside the derived
    area: keys must live under ``derived/``, contain no ``..`` segments,
    backslashes or absolute-path forms. Anything else is a 400.
    """
    if not key or not isinstance(key, str):
        return False
    if key.startswith("/") or "\\" in key or "\0" in key:
        return False
    parts = [p for p in key.split("/") if p not in ("", ".")]
    if any(p == ".." for p in key.split("/")):
        return False
    return len(parts) >= 2 and parts[0] == "derived" and all(parts)


def write_parse_result(
    record: Dict[str, Any], bucket: str, key: str, conn: Any
) -> None:
    """Persist a docling parse result for later reuse (best-effort)."""
    import json as _json

    _upload_bytes(_json.dumps(record), bucket, key, conn)


def read_parse_result(bucket: str, key: str, conn: Any) -> Dict[str, Any] | None:
    """Read back a persisted docling result, or None when absent/invalid."""
    import json as _json

    try:
        raw = _download_bytes(bucket, key, conn)
    except Exception:
        return None
    try:
        outer = _json.loads(raw.decode("utf-8"))
    except Exception:
        return None
    # DuckDB COPY wrapper: {"payload": "<record json>"} — unwrap one layer
    # for backward compat with direct-write tests.
    if isinstance(outer, dict) and "payload" in outer and isinstance(outer["payload"], str):
        try:
            record = _json.loads(outer["payload"])
        except Exception:
            return None
    else:
        record = outer
    if not isinstance(record, dict) or record.get("version") != RESULT_CACHE_VERSION:
        return None
    result = record.get("result")
    if not isinstance(result, dict) or not isinstance(result.get("text"), str):
        return None
    return record


def validate_cached_result(
    record: Dict[str, Any], bucket: str, key: str, sha256: str | None
) -> bool:
    """The stored result must describe this exact source object.

    (bucket, key) equality is the primary check — upload keys embed a fresh
    uuid per upload, so the same key always means the same bytes. When the
    gateway also passes contentSha256, it must match the recorded one.
    """
    source = record.get("source")
    if not isinstance(source, dict):
        return False
    if source.get("bucket") != bucket or source.get("key") != key:
        return False
    recorded = source.get("sha256")
    if sha256 and recorded and recorded != sha256:
        return False
    return True


def _download_bytes(bucket: str, key: str, conn: Any) -> bytes:
    """Fetch an object's raw bytes through DuckDB ``read_blob`` (httpfs).

    Works for any file type (XLSX/PDF are not DuckDB-readable as tables but
    their bytes are still fetchable this way), keeping ``boto3`` out of the
    dependency tree.

    NOTE: table-function form (``SELECT ... FROM read_blob``) is required —
    DuckDB ≥1.5 rejects the scalar form with a Binder error. The ``content``
    column is selected by NAME: the table returns
    ``(filename, content, size, last_modified)`` and positional ``[0][0]``
    would grab the filename string (which then dies in ``bytes()`` with
    "string argument without an encoding").
    """
    rows = conn.execute(f"SELECT content FROM read_blob('{_quote_literal(s3_url(bucket, key))}')").fetchall()
    if not rows or rows[0][0] is None:
        raise ValueError(f"Object not found: s3://{bucket}/{key}")
    return bytes(rows[0][0])


def _materialize_parquet(df: Any, location: str, conn: Any) -> None:
    """Write a pandas frame as Parquet to ``location`` (s3:// or local path).

    Uses DuckDB's native Parquet writer via a registered view — no pyarrow
    needed in this image.
    """
    conn.register("_parse_sheet", df)
    try:
        conn.execute(f"COPY (SELECT * FROM _parse_sheet) TO '{_quote_literal(location)}' (FORMAT PARQUET)")
    finally:
        conn.unregister("_parse_sheet")


def parse_csv_source(source: str, conn: Optional[Any] = None) -> Dict[str, Any]:
    """Schema + row count + preview for a CSV at ``source`` (path or s3://).

    ``source`` is interpolated (not bound) because DuckDB table functions do
    not reliably accept bound file-path parameters; callers pass paths they
    constructed themselves, never raw user SQL.
    """
    own = conn is None
    if own:
        conn = _duckdb_connect()
    try:
        quoted = _quote_literal(source)
        row_count = conn.execute(f"SELECT COUNT(*) FROM read_csv_auto('{quoted}')").fetchone()[0]
        cursor = conn.execute(f"SELECT * FROM read_csv_auto('{quoted}') LIMIT {PREVIEW_LIMIT}")
        columns = [desc[0] for desc in cursor.description]
        preview_rows = [list(row) for row in cursor.fetchall()]
        return {"columns": columns, "row_count": int(row_count), "preview_rows": preview_rows}
    finally:
        if own:
            conn.close()


def _fill_merged(grid: List[List[Any]], merged_ranges: List[tuple]) -> List[List[Any]]:
    """Forward-fill merged regions into a 0-indexed grid.

    ``merged_ranges`` are half-open ``(rlo, rhi, clo, chi)`` tuples so both the
    ``.xls`` (xlrd) and ``.xlsx`` (openpyxl) readers can feed the same logic.
    """
    for (rlo, rhi, clo, chi) in merged_ranges:
        top_left = grid[rlo][clo]
        for r in range(rlo, rhi):
            for c in range(clo, chi):
                grid[r][c] = top_left
    return grid


def _normalize_value(value: Any) -> Any:
    """Normalize a single cell so ``.xls`` and ``.xlsx`` agree on types.

    * Integral ``float`` (e.g. ``30.0`` from xlrd) -> ``int``. openpyxl already
      yields ``int`` for integer cells, so this only narrows the ``.xls`` side.
    * ``datetime`` at midnight (date-only) -> ``date``. openpyxl returns a
      midnight ``datetime`` for date cells; xlrd dates are converted to
      ``datetime`` by the reader, so both collapse to ``date`` here.
    Everything else (real floats, timed datetimes, strings, bools) is left
    untouched.
    """
    if isinstance(value, float):
        if math.isnan(value) or math.isinf(value):
            return value
        if value.is_integer():
            return int(value)
        return value
    if isinstance(value, datetime) and value.hour == value.minute == value.second == 0 and value.microsecond == 0:
        return value.date()
    return value


def _sheet_frame(grid: List[List[Any]], merged_ranges: List[tuple]) -> Any:
    """Build a pandas DataFrame from a generic sheet grid + merged ranges.

    First non-empty row is the header; blank header cells become
    ``column_<i>``; fully-empty rows are skipped; short rows are padded. Works
    for both ``.xlsx`` and ``.xls`` once the workbook has been read into a
    0-indexed grid with half-open merged ranges (see ``_iter_sheet_frames``).
    Cell values are type-normalized so both formats agree (see
    ``_normalize_value``).
    """
    import pandas as pd

    grid = _fill_merged([list(row) for row in grid], merged_ranges)
    grid = [[_normalize_value(cell) for cell in row] for row in grid]
    rows = [row for row in grid if any(cell is not None and cell != "" for cell in row)]
    if not rows:
        return pd.DataFrame()
    header = [str(cell) if cell is not None and cell != "" else f"column_{i}" for i, cell in enumerate(rows[0])]
    width = len(header)
    data = [list(row[:width]) + [None] * (width - len(row)) for row in rows[1:]]
    return pd.DataFrame(data, columns=header)


def _excel_format(data: bytes, mime: Optional[str]) -> str:
    """Sniff the Excel container format from magic bytes, MIME as fallback.

    ``.xls`` is an OLE2 compound file; ``.xlsx`` is a ZIP of XML. Bytes win
    over the caller's MIME because some clients mislabel legacy workbooks.
    """
    if data[:8] == b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1":  # OLE2 -> .xls
        return "xls"
    if data[:2] == b"PK":  # ZIP -> .xlsx
        return "xlsx"
    normalized = (mime or "").split(";")[0].strip().lower()
    if normalized == "application/vnd.ms-excel":
        return "xls"
    return "xlsx"


def _xlsx_sheet_stream(data: bytes):
    """Yield ``(name, grid, merged_ranges)`` for each sheet via openpyxl.

    Loaded without ``read_only`` because openpyxl's read-only worksheet does
    not expose ``merged_cells``; we need the merge ranges to forward-fill
    merged regions (see ``_fill_merged``).
    """
    import openpyxl

    workbook = openpyxl.load_workbook(io.BytesIO(data), data_only=True)
    try:
        for name in workbook.sheetnames:
            ws = workbook[name]
            grid = [list(row) for row in ws.iter_rows(values_only=True)]
            merges = [
                (mr.min_row - 1, mr.max_row, mr.min_col - 1, mr.max_col)
                for mr in ws.merged_cells.ranges
            ]
            yield name, grid, merges
    finally:
        workbook.close()


def _xls_sheet_stream(data: bytes):
    """Yield ``(name, grid, merged_ranges)`` for each sheet via xlrd.

    xlrd (>=2.0) reads legacy BIFF ``.xls`` only. Date cells are converted to
    ``datetime`` here (xlrd otherwise yields the raw serial float); the shared
    ``_normalize_value`` then collapses midnight datetimes to ``date``, matching
    openpyxl. ``merged_cells`` already returns half-open, 0-indexed
    ``(rlo, rhi, clo, chi)`` tuples.
    """
    import xlrd
    from xlrd import xldate

    book = xlrd.open_workbook(file_contents=data)
    datemode = book.datemode
    for index in range(book.nsheets):
        sheet = book.sheet_by_index(index)
        grid = []
        for r in range(sheet.nrows):
            row = []
            for c in range(sheet.ncols):
                value = sheet.cell_value(r, c)
                if sheet.cell_type(r, c) == xlrd.XL_CELL_DATE:
                    try:
                        value = xldate.xldate_as_datetime(value, datemode)
                    except (xldate.XLDateError, ValueError, OverflowError):
                        pass  # leave the raw serial if it is not a valid date
                row.append(value)
            grid.append(row)
        yield sheet.name, grid, list(sheet.merged_cells)


def _iter_sheet_frames(data: bytes, *, only_sheet: Optional[str] = None, mime: Optional[str] = None):
    """Yield ``(sheet_name, pandas_frame)`` pairs from ``.xls``/``.xlsx`` bytes.

    Dispatches by container format (see ``_excel_format``): ``.xlsx`` through
    openpyxl, ``.xls`` through xlrd. Both feed ``_sheet_frame``.
    """
    stream = _xls_sheet_stream(data) if _excel_format(data, mime) == "xls" else _xlsx_sheet_stream(data)
    if only_sheet is not None:
        matched = [item for item in stream if item[0] == only_sheet]
        if not matched:
            raise ValueError(f"Sheet not found: {only_sheet}")
        stream = matched
    for name, grid, merges in stream:
        yield name, _sheet_frame(grid, merges)


def _summarize_frame(frame: Any) -> Dict[str, Any]:
    return {
        "columns": [str(column) for column in frame.columns],
        "row_count": int(len(frame)),
        "preview_rows": frame.head(PREVIEW_LIMIT).values.tolist(),
    }


def parse_excel_bytes(data: bytes, *, only_sheet: Optional[str] = None) -> Dict[str, Dict[str, Any]]:
    """Per-sheet ``{columns, row_count, preview_rows}`` from Excel (``.xls``/``.xlsx``) bytes."""
    return {name: _summarize_frame(frame) for name, frame in _iter_sheet_frames(data, only_sheet=only_sheet)}


# Backwards-compatible alias (was xlsx-only before legacy ``.xls`` support).
parse_xlsx_bytes = parse_excel_bytes


def extract_file_meta(data: bytes, mime: str) -> Dict[str, Any]:
    """Best-effort built-in document properties (author / last modifier).

    Metadata-only read (no page text): cheap even on large files. Never
    raises — unknown formats or corrupt headers yield {}. The gateway stores
    this as ``doc_meta`` and shows it separately from the platform uploader.
    """
    meta: Dict[str, Any] = {}
    try:
        normalized = normalize_mime(mime)
        if normalized in PDF_MIMES:
            from pypdf import PdfReader

            info = PdfReader(io.BytesIO(data)).metadata
            if info is not None:
                if info.author:
                    meta["author"] = str(info.author)
                if info.creator and str(info.creator) != str(info.author or ""):
                    meta["creator"] = str(info.creator)
        elif normalized in DOCX_MIMES:
            from docx import Document

            core = Document(io.BytesIO(data)).core_properties
            if core.author:
                meta["author"] = str(core.author)
            if core.last_modified_by and str(core.last_modified_by) != str(core.author or ""):
                meta["modified_by"] = str(core.last_modified_by)
    except Exception:
        pass
    return meta


def extract_pdf_text(data: bytes, *, cap: int = PDF_TEXT_CAP) -> Dict[str, Any]:
    """Extract text from PDF bytes, capped at ``cap`` chars.

    Page text is joined with newlines; extraction is best-effort per page
    (a page that fails to extract contributes nothing rather than failing
    the whole document).
    """
    from pypdf import PdfReader

    reader = PdfReader(io.BytesIO(data))
    parts: List[str] = []
    total = 0
    truncated = False
    for page in reader.pages:
        try:
            text = page.extract_text() or ""
        except Exception:
            text = ""
        if not text:
            continue
        sep = "\n" if parts else ""
        allowed = cap - total - len(sep)
        if allowed <= 0:
            truncated = True
            break
        if len(text) > allowed:
            parts.append(sep + text[:allowed])
            total += len(sep) + allowed
            truncated = True
            break
        parts.append(sep + text)
        total += len(sep) + len(text)
    joined = "".join(parts)
    if len(joined) > cap:
        joined = joined[:cap]
        truncated = True
    return {"text": joined, "truncated": truncated, "char_count": len(joined), "page_count": len(reader.pages)}


def _cap_text(text: str, *, cap: int) -> Dict[str, Any]:
    """Cap free text at ``cap`` chars (shared by the legacy extractors)."""
    truncated = len(text) > cap
    clipped = text[:cap] if truncated else text
    return {"text": clipped, "truncated": truncated, "char_count": len(clipped)}


def _docling_enabled() -> bool:
    return _env_flag(DOCLING_ENABLED_ENV)


_docling_converter: Any = None
# P3 on-demand OCR converter: separate lazy singleton so the first OCR
# request (which downloads OCR weights on demand) never affects the
# default converter's memory/startup. Built only when ocr=True is asked.
_docling_converter_ocr: Any = None


def _new_docling_converter(force_ocr: bool = False) -> Any:
    """Construct the (expensive, model-downloading) docling converter.

    Seam for tests. OCR follows ``force_ocr`` or ``DOCLING_OCR`` (both
    default off); table structure stays on — it is the main quality win
    over pypdf for reports. Weights land in the HF hub cache; mount a
    persistent volume there (and prewarm once) so cold starts don't
    re-download. OCR weights are NOT prewarmed (image size) — the first
    ocr=True request downloads them, subsequent ones reuse the cache.
    """
    from docling.datamodel.base_models import InputFormat
    from docling.datamodel.pipeline_options import PdfPipelineOptions
    from docling.document_converter import DocumentConverter, PdfFormatOption

    pdf_options = PdfPipelineOptions()
    pdf_options.do_ocr = force_ocr or _env_flag(DOCLING_OCR_ENV)
    return DocumentConverter(format_options={InputFormat.PDF: PdfFormatOption(pipeline_options=pdf_options)})


def _get_docling_converter(force_ocr: bool = False) -> Any:
    global _docling_converter, _docling_converter_ocr
    if force_ocr:
        if _docling_converter_ocr is None:
            _docling_converter_ocr = _new_docling_converter(force_ocr=True)
        return _docling_converter_ocr
    if _docling_converter is None:
        _docling_converter = _new_docling_converter()
    return _docling_converter


def _convert_with_docling(data: bytes, *, filename: str, mime: str) -> str:
    """Run docling over in-memory bytes, return Markdown. Raises on failure.

    Module-level seam so tests can stub docling without its model stack.
    """
    return convert_docling_document(data, filename=filename, mime=mime).export_to_markdown()


def convert_docling_document(data: bytes, *, filename: str, mime: str, ocr: bool = False) -> Any:
    """Run docling over in-memory bytes, return the Document object.

    Separated from ``_convert_with_docling`` so callers that need the native
    JSON (knowledge-base persistence) don't pay for two conversions.
    ``ocr=True`` uses the lazily-built OCR converter (separate cache).
    """
    from docling.datamodel.base_models import DocumentStream

    stream = DocumentStream(name=filename, mime_type=mime, stream=io.BytesIO(data))
    return _get_docling_converter(force_ocr=ocr).convert(stream).document


def _export_docling_json(doc: Any) -> Optional[str]:
    """Native docling JSON for knowledge-base persistence (None when unavailable)."""
    for method in ("export_to_json", "model_dump_json"):
        try:
            candidate = getattr(doc, method)
            text = candidate()
            if isinstance(text, str) and text:
                return text
        except Exception:
            continue
    return None


def _soffice_available() -> bool:
    return shutil.which("soffice") is not None


def _preview_extension(mime: str) -> str:
    normalized = normalize_mime(mime)
    if normalized in DOCX_MIMES or "wordprocessing" in normalized:
        return ".docx"
    if normalized in PPTX_MIMES or "presentation" in normalized:
        return ".pptx"
    if normalized in EXCEL_MIMES or "spreadsheet" in normalized or normalized == "application/vnd.ms-excel":
        return ".xlsx"
    return ".bin"


def convert_office_to_pdf(data: bytes, mime: str, *, timeout: int = SOFFICE_TIMEOUT_SECS) -> bytes:
    """Convert an Office document to PDF via headless LibreOffice.

    Raises ``RuntimeError`` when soffice is absent/times out/fails (callers
    map it to 500/502), ``ValueError`` for non-convertible MIMEs (400).
    Needs CJK fonts in the image (fonts-noto-cjk) or CJK pages render tofu.
    """
    if normalize_mime(mime) not in PREVIEW_CONVERT_MIMES:
        raise ValueError(f"Preview conversion not supported for: {mime or 'unknown'}.")
    if not _soffice_available():
        raise RuntimeError("LibreOffice (soffice) is not installed in this image.")
    with tempfile.TemporaryDirectory(prefix="preview-") as tmpdir:
        src = os.path.join(tmpdir, f"input{_preview_extension(mime)}")
        with open(src, "wb") as fh:
            fh.write(data)
        try:
            proc = subprocess.run(
                ["soffice", "--headless", "--norestore", "--nolockcheck",
                 "--convert-to", "pdf", "--outdir", tmpdir, src],
                capture_output=True,
                timeout=timeout,
            )
        except subprocess.TimeoutExpired as e:
            raise RuntimeError(f"LibreOffice conversion timed out after {timeout}s.") from e
        if proc.returncode != 0:
            stderr = (proc.stderr or b"").decode("utf-8", errors="replace")[-500:]
            raise RuntimeError(f"LibreOffice conversion failed: {stderr or 'unknown error'}")
        out_path = os.path.join(tmpdir, "input.pdf")
        if not os.path.exists(out_path):
            raise RuntimeError("LibreOffice produced no output.")
        size = os.path.getsize(out_path)
        if size > PREVIEW_PDF_MAX_BYTES:
            raise ValueError(f"Converted preview too large ({size} bytes).")
        with open(out_path, "rb") as fh:
            return fh.read()


def extract_docx_text(data: bytes, *, cap: int = PDF_TEXT_CAP) -> Dict[str, Any]:
    """Paragraph + table text from Word bytes (legacy path, no models)."""
    from docx import Document

    doc = Document(io.BytesIO(data))
    parts = [p.text for p in doc.paragraphs if p.text and p.text.strip()]
    for table in doc.tables:
        for row in table.rows:
            cells = [cell.text.strip() for cell in row.cells]
            if any(cells):
                parts.append(" | ".join(cells))
    return _cap_text("\n".join(parts), cap=cap)


def extract_pptx_text(data: bytes, *, cap: int = PDF_TEXT_CAP) -> Dict[str, Any]:
    """Slide text from PowerPoint bytes (legacy path, no models)."""
    from pptx import Presentation

    slides: List[str] = []
    presentation = Presentation(io.BytesIO(data))
    for index, slide in enumerate(presentation.slides, start=1):
        texts = [shape.text for shape in slide.shapes if shape.has_text_frame and shape.text.strip()]
        if texts:
            slides.append(f"--- slide {index} ---\n" + "\n".join(texts))
    # Word (.docx) has flow layout with no inherent page count, so only PDF
    # and slides carry page_count; other documents omit the key (null).
    return {**_cap_text("\n".join(slides), cap=cap), "page_count": len(presentation.slides)}


class _HtmlTextExtractor(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self._parts: List[str] = []
        self._skip = 0

    def handle_starttag(self, tag: str, attrs: Any) -> None:
        if tag in ("script", "style"):
            self._skip += 1

    def handle_endtag(self, tag: str) -> None:
        if tag in ("script", "style") and self._skip:
            self._skip -= 1

    def handle_data(self, data: str) -> None:
        if not self._skip and data.strip():
            self._parts.append(data.strip())

    def text(self) -> str:
        import html as html_module

        return html_module.unescape("\n".join(self._parts))


def extract_html_text(data: bytes, *, cap: int = PDF_TEXT_CAP) -> Dict[str, Any]:
    """Visible text from HTML bytes (legacy path, stdlib only)."""
    extractor = _HtmlTextExtractor()
    extractor.feed(data.decode("utf-8", errors="replace"))
    return _cap_text(extractor.text(), cap=cap)


def scanned_chars_per_page_threshold() -> int:
    """Chars/page below which a PDF counts as likely scanned (env-tunable)."""
    try:
        return max(1, int(os.environ.get(FAST_SCANNED_CHARS_PER_PAGE_ENV, "") or FAST_SCANNED_CHARS_PER_PAGE_DEFAULT))
    except ValueError:
        return FAST_SCANNED_CHARS_PER_PAGE_DEFAULT


def _env_float(name: str, default: float) -> float:
    """Env-tunable float with a safe fallback (garbled heuristics)."""
    try:
        value = float(os.environ.get(name, "") or default)
    except ValueError:
        return default
    return value if value >= 0 else default


def _env_int(name: str, default: int) -> int:
    try:
        return max(1, int(os.environ.get(name, "") or default))
    except ValueError:
        return default


_CID_RE = re.compile(r"\(cid:\d+\)")


#: Hand-curated high-frequency CJK core (simplified + traditional forms).
#: Used ONLY as a sanity baseline for the coverage heuristic below: normal
#: prose - even technical/classical text - is dominated by these, while a
#: wrong ToUnicode map yields near-uniform rare characters. Deliberately
#: conservative and incomplete; rare-but-legit text is protected by the
#: coverage threshold, unique-char and mojibake signals, not by this list
#: being exhaustive. Small closed scripts (kana, jamo, hangul syllables,
#: bopomofo) are counted as common by Unicode range instead.
#: Over-inclusion only makes false positives harder, never easier.
COMMON_CJK = frozenset(
    "一七万三上下不与丑专且丘东丝两严並个中丰临丹为主丽举乃久么之乎乐九也乡书买亂了事二亏云五井些亞交产享亭亲人亿什仅今他付仟以们仰件份伍伏伐众优会传伤伯但位低体何余"
    "佛作你佰佳使侄來侈侧侨便俊信修俺們倒候借债值假偵偶偿傲傳像價儒優儿兄充兆先光克兑兔党全兩八六兰共关兴其具养兽内冈册再写军冠冬冲决况冶冷凉凖几凤凳出击函刀分切列刘"
    "则刚创判利别刮到制刻剁前剑剧創劈劉力功加劣动助励势勁勉動勘務勝勢勵勾包化北匙区医匾區十千升半华协卑单卖南占卡卤印即却厂厅历压厚原去叁又叉及双反发叔变口古另只叫可"
    "台右号吃各合吊同名后吕君吞否含听吹呆告周呼命和咏咱咸哀品哈哉响哥哪哭唐唱問喜喝單喻嗓器嚴四回因园困国图國園土圣在地场址坏坐块坚垂城域執堂堅堆報場塑塘塞墙增墨壁壓"
    "声壹处复夏夕外多夜够夢大天太夫失头夸夹夺奇奏奔奢女奶好如妇妹妻始姐姑姓姜姥姨姿娥婚婿媳嫦子孔字孙孟季学孩孫學孺它宇安宗官宙定宝审客宣宮宰家宽宾宿寄富寒察實審寫寶"
    "对导封將專尊導小少就尽层居屏展山屿岁岂岛岸川巡工左巨己已市布师帐帘帝带帳常幅幔幕干平年并幼广庄庆床庑应底庙府度座康廊廠廣廳建开异弓弗弟张弦弱張強弹强彈归当录形彤"
    "影役彻彼往待很律後得心必忘忧快念忽怀态怎怒怜思急恃恋恍恐恭息恼悟您悲惊惑惟惧惯愁愛感愤愧愿慕慢憶應懒戈戎戏成我或戟戰户所手才打扣扩批技把报抽担拉拌拍招拜拦择括拱"
    "拳拾持挤捌捏捐换据掌排掘探接控推揉換搅搓摄摆摇播擇擊擦攬支收改攻放政故效敗教敢敲敵文斋斗断新斷方於旁族旗无既日旦旧旨时昃昆明昏易星映春昨是昼時晓晨普景晴暑暗暢暮"
    "曲更最月有服朗朝期木本术朱杀杂李杏条来杯松极析枕林果枣枪枯枱架柏某柒染柚柜柠查柰柳柿标栏栗校样核根格桃案桌梅梦梨梭检棂棍棒森棵椅椒業楹楼概榭榻標横橘橙機橫檢檬檯"
    "櫃櫉櫥欄欠次欢欲款歌正此步武歲歷殲段殷殿毀毁母每比毛毯氏民气氣水求汇汉汐汗江池汤沉沙沫河油泉泊法泡波泪洁洋洗津洪洲活派流浅测济浪浮海涟涧涨涮淡深渡温測港湖湾湿源"
    "準溪滚满滤滩滯滴漆漠漪潜潮濟瀑灌灣火灯灰灵炉炒炖炙炸点為炼烂烈烘烤烦烫热焉焖無焦然煎照煮熏熟熱營燥爭爱父爷牀片牌牧物特犯狂独狼猜獎獨玄率玉王玖环现珍珠現理琴瑟瓜"
    "瓶瓷生產甥用田电男画留略畫疏疑疫病瘦登發白百的皆皇皮盃盆盈盐盒盖盘盤盪相省眉真眾着矣知短矮矿码砍研砚碗碟碼碾磨磬礁示礼社祖祝神票禅禪离秋种科秒秘积称移稣稷稻究空"
    "穿窄窗立站章端競竹笔笙笛第等答筛筷签简算管箫箭箱篆篇簧籌类粉粗粟粥糕糖索紧紫累結維線總繼續红约纫纸纹纺线练细织终经结绘给绝统继绳维绿缓编缝缺罔罪羊羌美羔群羲羽翁"
    "習翔翰老考者而耳耶联聞聲聽肆肉肤肯育背胖能脍脚脫脸腊腌腾臆臣臨自致舅與興舉舊舍舞舟般船良色艺节芋芥花苑若苦范茅茶荀草荒莫获菊菜菩華萬落著葱蒜蒸蓝蕉蕩薄薩薯藏蘭虑"
    "虚虞號虹虽虾螂融螳蟹蠢血行術街衛衡衣表袋被裁裔補裡裳西要覆覌視覺觀见观规览觉解触言計記訪話認語說論講識警譯議讀讓计订认让议记讲讶识词译试诗话详诧语说读谁调谈谓谣"
    "谦谱谷豁豆豐豪貅貔貝財貨貴買費貿賣賬賽贏贓贝贞负贤货贫贯贰贱贵贷费赋赖赞赤走赵趁超趙足跌跑距跟路跺蹈身躬車軍輸轉轟轧轨轩轻较辈辣辰达迁过迎运近返还这进远连迟迩迴"
    "迹退送适选這通造週進遊運遐道達遗適遲遷選遺避那邻郭都酒酱醋醫采釉释里重野量金銷錢錦针钟钥钱钹钻铙铜铭银铸链销锁锅错锣锦锻镜長长門開間關门问闰间闷闻阁阔阙队阳阴阿"
    "陆院除陵陶陸隘难集雕難雨雪零雷雹電雾霆霓霜霞露霾靈青静非靠靡面革鞠韩韭音響預頭願顧顯页顶项顾顿颂预颗颜额风飛飞食餘餮饕饨饭饰饺饼馄馍馒首馬驗驹验骨高鬥鬼魔鲜鳖鳞"
    "鳳鸟鸣鹤麒麟麦麼黄黍黎黑點黨鼋鼍鼓齊齐龍龙龚龜龟"
)


def _cjk_chars(text: str) -> list:
    """CJK-ish characters: CJK Unified Ideographs (+extensions, compat)."""
    out = []
    for ch in text:
        code = ord(ch)
        if (
            0x4E00 <= code <= 0x9FFF
            or 0x3400 <= code <= 0x4DBF
            or 0x20000 <= code <= 0x2A6DF
            or 0xF900 <= code <= 0xFAFF
        ):
            out.append(ch)
    return out


def _is_small_closed_cjk(ch: str) -> bool:
    """Hiragana/katakana/jamo/hangul-syllables/bopomofo: closed small sets,
    always counted as common (no frequency list needed)."""
    code = ord(ch)
    return (
        0x3040 <= code <= 0x309F
        or 0x30A0 <= code <= 0x30FF
        or 0x1100 <= code <= 0x11FF
        or 0xAC00 <= code <= 0xD7AF
        or 0x3100 <= code <= 0x312F
    )


def _common_cjk_ratio(cjk_chars: list) -> float:
    if not cjk_chars:
        return 1.0
    good = sum(1 for ch in cjk_chars if ch in COMMON_CJK or _is_small_closed_cjk(ch))
    return good / len(cjk_chars)


def _readable_ratio(text: str) -> float:
    """Share of non-space chars that are letters/numbers/punctuation.

    Unicode categories L* (incl. CJK Lo) and N* plus P* punctuation count
    as readable; control codes, lone surrogates, private-use and format
    chars do not. Whitespace is structural, excluded from both sides.
    """
    import unicodedata

    total = 0
    good = 0
    for ch in text:
        if ch.isspace():
            continue
        total += 1
        cat = unicodedata.category(ch)
        if cat[0] in ("L", "N", "P"):
            good += 1
    if total == 0:
        return 1.0
    return good / total


def is_likely_garbled(text: str) -> bool:
    """True when fast-extracted text looks like decoder garbage.

    Deterministic heuristics (all env-tunable, see FAST_GARBLED_*):
    replacement-char ratio, literal "(cid:NNN)" ratio, readable-char
    share, and degenerate character diversity. Short texts are exempt.
    Empty text is garbled by definition (nothing usable was extracted).
    """
    if not text or not text.strip():
        return True
    dense = "".join(text.split())
    if len(dense) < _env_int(FAST_GARBLED_MIN_CHARS_ENV, FAST_GARBLED_MIN_CHARS_DEFAULT):
        return False
    total = len(dense)
    replacement = dense.count("\ufffd") / total
    if replacement >= _env_float(
        FAST_GARBLED_REPLACEMENT_RATIO_ENV, FAST_GARBLED_REPLACEMENT_RATIO_DEFAULT
    ):
        return True
    cid_chars = sum(len(m.group(0)) for m in _CID_RE.finditer(text))
    if cid_chars / total >= _env_float(FAST_GARBLED_CID_RATIO_ENV, FAST_GARBLED_CID_RATIO_DEFAULT):
        return True
    if _readable_ratio(text) < _env_float(
        FAST_GARBLED_READABLE_MIN_ENV, FAST_GARBLED_READABLE_MIN_DEFAULT
    ):
        return True
    floor = _env_float(
        FAST_GARBLED_UNIQUE_MIN_RATIO_ENV, FAST_GARBLED_UNIQUE_MIN_RATIO_DEFAULT
    )
    windows = [
        dense[start : start + FAST_GARBLED_UNIQUE_WINDOW]
        for start in range(0, max(1, total - FAST_GARBLED_UNIQUE_WINDOW + 1), FAST_GARBLED_UNIQUE_STEP)
    ] or [dense]
    degenerate = sum(1 for window in windows if len(set(window)) / len(window) < floor)
    if degenerate * 2 > len(windows):
        return True
    # CJK mojibake / wrong-map output: all-valid-but-wrong characters that
    # sail through the checks above. Two complementary signals:
    # (1) Latin-1-supplement soup (UTF-8 bytes misdecoded as single-byte
    # text) with almost no real CJK - legit European prose never does this
    # (accents stay well under the ratio);
    # (2) low common-character coverage over a decent CJK sample.
    latin1 = sum(1 for ch in dense if "\u0080" <= ch <= "\u00ff")
    cjk = _cjk_chars(dense)
    if total >= _env_int(FAST_GARBLED_MIN_CHARS_ENV, FAST_GARBLED_MIN_CHARS_DEFAULT):
        if latin1 / total >= _env_float(
            "FAST_GARBLED_MOJIBAKE_RATIO", 0.15
        ) and len(cjk) / total <= _env_float("FAST_GARBLED_MOJIBAKE_CJK_MAX", 0.10):
            return True
        min_cjk = _env_int("FAST_GARBLED_COMMON_MIN_CHARS", 50)
        if len(cjk) >= min_cjk and _common_cjk_ratio(cjk) < _env_float(
            "FAST_GARBLED_COMMON_MIN_RATIO", 0.70
        ):
            return True
    return False


def is_likely_scanned(char_count: int, page_count: Optional[int]) -> bool:
    """True when a fast-extracted PDF looks image-only (see threshold above).

    Only meaningful when the page count is known (PDFs/slides); flow-layout
    documents (docx/html) report no page count and are never "scanned" here.
    """
    if not page_count or page_count <= 0:
        return False
    return (char_count / page_count) < scanned_chars_per_page_threshold()


def _legacy_extract(
    data: bytes, normalized: str, *, cap: int
) -> Dict[str, Any]:
    """Bundled legacy extractors only — never imports docling.

    Deliberately NOT decisive about CJK quality here: pypdf (PDF),
    python-docx (Word), python-pptx (slides) and the stdlib HTML stripper
    all operate on decoded Unicode text, so CJK survives. pypdf is weaker - CJK PDFs
    without ToUnicode maps come out as replacement chars, literal
    "(cid:NNN)" markers, or mojibake WITH plenty of characters, which
    the scanned heuristic (char count) does not catch. That class is
    caught by ``is_likely_garbled`` instead (see ``_with_scan_flags``);
    only text passing both checks counts as a usable fast result.
    """
    if normalized in PDF_MIMES:
        return {**extract_pdf_text(data, cap=cap), "engine": "pypdf", "doc_meta": extract_file_meta(data, normalized)}
    if normalized in DOCX_MIMES:
        return {**extract_docx_text(data, cap=cap), "engine": "docx", "doc_meta": extract_file_meta(data, normalized)}
    if normalized in PPTX_MIMES:
        return {**extract_pptx_text(data, cap=cap), "engine": "pptx"}
    if normalized in HTML_MIMES:
        return {**extract_html_text(data, cap=cap), "engine": "html"}
    raise ValueError(f"Unsupported document type: {normalized or 'unknown'}.")


def extract_document_text(
    data: bytes,
    mime: str,
    *,
    filename: str = "upload",
    cap: int = PDF_TEXT_CAP,
    include_json: bool = False,
    engine: str = "auto",
    ocr: bool = False,
) -> Dict[str, Any]:
    """Best-effort document text for the ``DOCUMENT_MIMES`` set.

    ``engine`` selects the extraction path: ``"fast"`` uses only the
    bundled legacy extractors (seconds, never imports docling);
    ``"docling"`` forces the docling path and raises when docling is
    disabled or fails (no silent fallback); ``"auto"`` (default) keeps the
    historical behavior — docling first when enabled, legacy fallback.

    Raises ``ValueError`` for unsupported MIMEs (and unknown engines),
    ``RuntimeError`` when the selected path fails. The result carries
    ``engine`` for observability, plus ``docling_json`` (native docling JSON
    string) when ``include_json`` is set and the docling path produced the
    text (None for legacy engines). PDF results also carry ``page_count``,
    ``char_count`` and ``likely_scanned`` so the gateway can decide whether
    the cheap text suffices or the docling enhance pass is required.
    """
    if engine not in PARSE_ENGINES:
        raise ValueError(f"Unknown parse engine: {engine!r} (expected one of {', '.join(PARSE_ENGINES)}).")
    normalized = normalize_mime(mime)
    if normalized not in DOCUMENT_MIMES:
        raise ValueError(f"Unsupported document type: {mime or 'unknown'}.")
    if engine == "fast":
        out = _legacy_extract(data, normalized, cap=cap)
    elif engine == "docling":
        if not _docling_enabled():
            raise RuntimeError("docling parse requested but docling is not enabled (DOCLING_ENABLED=1 + docling extra).")
        try:
            doc = convert_docling_document(data, filename=filename, mime=normalized, ocr=ocr)
        except Exception as e:
            raise RuntimeError(f"docling parse failed for {filename}: {e}") from e
        out = {**_cap_text(doc.export_to_markdown(), cap=cap), "engine": "docling"}
        if include_json:
            out["docling_json"] = _export_docling_json(doc)
        else:
            out["docling_json"] = None
        out["doc_meta"] = extract_file_meta(data, normalized)
    else:  # auto: historical behavior
        if _docling_enabled():
            try:
                doc = convert_docling_document(data, filename=filename, mime=normalized, ocr=ocr)
                out = {**_cap_text(doc.export_to_markdown(), cap=cap), "engine": "docling"}
                if include_json:
                    out["docling_json"] = _export_docling_json(doc)
                else:
                    out["docling_json"] = None
                out["doc_meta"] = extract_file_meta(data, normalized)
                return _with_scan_flags(out)
            except Exception as e:
                # Logged for ops (gateway only sees the legacy result); fall
                # through to the legacy extractors below.
                import logging

                logging.getLogger(__name__).warning("docling failed for %s, falling back: %s", filename, e)
        out = _legacy_extract(data, normalized, cap=cap)
    return _with_scan_flags(out)


def _with_scan_flags(out: Dict[str, Any]) -> Dict[str, Any]:
    """Attach ``char_count`` / ``likely_scanned`` to a document result.

    ``char_count`` is derived from the (already capped) text; ``page_count``
    rides along when the extractor reported it. Missing page counts
    (docx/html) mean "not scanned" — only paginated output is judged.
    """
    text = out.get("text")
    char_count = out.get("char_count")
    if not isinstance(char_count, int):
        char_count = len(text) if isinstance(text, str) else 0
        out["char_count"] = char_count
    page_count = out.get("page_count")
    out["likely_scanned"] = is_likely_scanned(
        char_count, page_count if isinstance(page_count, int) else None
    )
    # Garbled is orthogonal to scanned (garbled output is usually LONG):
    # either flag means "fast text unusable, needs docling". Kept as a
    # separate key so likely_scanned keeps its historical meaning.
    # Only legacy-extracted text is judged: docling output is never stamped
    # garbled (a docling result that looks bad is a model/parsing problem,
    # not an extraction-encoding problem, and must not loop back to docling).
    out["likely_garbled"] = out.get("engine") != "docling" and is_likely_garbled(
        text if isinstance(text, str) else ""
    )
    return out


def _sanitize_stem(key: str) -> str:
    stem = key.rsplit("/", 1)[-1].rsplit(".", 1)[0] or "upload"
    stem = re.sub(r"[^A-Za-z0-9._-]+", "_", stem).strip("._") or "upload"
    return stem


def _sanitize_sheet(name: str) -> str:
    return re.sub(r"[^A-Za-z0-9._-]+", "_", name).strip("._") or "sheet"


def normalize_mime(mime: Optional[str]) -> str:
    """Bare lowercased MIME (strip ``;`` params browsers append)."""
    return ((mime or "").split(";")[0].strip().lower() or "application/octet-stream")


def parse_table(
    bucket: str,
    key: str,
    mime: str,
    *,
    sheet: Optional[str] = None,
    derived_prefix: Optional[str] = None,
    include_json: bool = False,
    engine: str = "auto",
    ocr: bool = False,
) -> Dict[str, Any]:
    """Parse one uploaded object; see module docstring for the per-type shape.

    Table results (CSV/XLSX) are
    ``{kind: "table", columns, row_count, preview_rows, derived_key, ...}``;
    documents (PDF/Word/PowerPoint/HTML) are
    ``{kind: "document", text, truncated, char_count, engine, docling_json,
    page_count, likely_scanned}`` (``docling_json`` is None unless
    ``include_json`` is set and docling produced the text — knowledge-base
    persistence asks for it; ``page_count`` is present for PDF/slides,
    absent for flow-layout docs; ``likely_scanned`` flags image-only PDFs).

    ``engine`` (``"auto"``/``"fast"``/``"docling"``, default ``"auto"``)
    only affects documents — tables never touch docling.

    ``derived_prefix`` (plan 010) overrides the legacy
    ``derived/<stem>/`` prefix: derived keys become
    ``<prefix>/<sanitized-sheet>.parquet`` so re-uploads of the same stable
    table overwrite the same objects. ``None`` (or empty) keeps the legacy
    stem fallback for older callers.
    """
    normalized = normalize_mime(mime)
    if not bucket or not key:
        raise ValueError("bucket and key are required.")
    if normalized not in CSV_MIMES and normalized not in EXCEL_MIMES and normalized not in DOCUMENT_MIMES:
        raise ValueError(f"Unsupported file type for parsing: {mime or 'unknown'}.")
    conn = _duckdb_connect()
    try:
        configure_s3(conn)
        if normalized in CSV_MIMES:
            result = parse_csv_source(s3_url(bucket, key), conn)
            return {"kind": "table", **result, "derived_key": None}
        if normalized in EXCEL_MIMES:
            data = _download_bytes(bucket, key, conn)
            # Plan 010: org-scoped deterministic prefix when the gateway
            # passes one (derived/<orgId>/<slug>); legacy stem fallback
            # otherwise.
            base = derived_prefix or f"derived/{_sanitize_stem(key)}"
            derived: Dict[str, str] = {}
            primary_name: Optional[str] = None
            for name, frame in _iter_sheet_frames(data, only_sheet=sheet):
                derived_key = f"{base}/{_sanitize_sheet(name)}.parquet"
                _materialize_parquet(frame, s3_url(bucket, derived_key), conn)
                derived[name] = derived_key
                if primary_name is None:
                    primary_name = name
            if primary_name is None:
                raise ValueError("Workbook has no readable sheets.")
            # Read back the stored Parquet for the reported schema so the
            # caller sees exactly what later queries will see.
            stored = parse_parquet_source(s3_url(bucket, derived[primary_name]), conn)
            return {
                "kind": "table",
                "sheet": primary_name,
                "columns": stored["columns"],
                "row_count": stored["row_count"],
                "preview_rows": stored["preview_rows"],
                "derived_key": derived[primary_name],
                "sheets": derived,
            }
        if normalized in DOCUMENT_MIMES:
            data = _download_bytes(bucket, key, conn)
            extracted = extract_document_text(
                data,
                normalized,
                filename=key.rsplit("/", 1)[-1] or "upload",
                include_json=include_json,
                engine=engine,
                ocr=ocr,
            )
            return {"kind": "document", **extracted}
        raise ValueError(f"Unsupported file type for parsing: {mime or 'unknown'}.")
    finally:
        conn.close()


def parse_parquet_source(source: str, conn: Optional[Any] = None) -> Dict[str, Any]:
    """Schema + row count + preview for a Parquet file (path or s3://)."""
    own = conn is None
    if own:
        conn = _duckdb_connect()
    try:
        quoted = _quote_literal(source)
        row_count = conn.execute(f"SELECT COUNT(*) FROM read_parquet('{quoted}')").fetchone()[0]
        cursor = conn.execute(f"SELECT * FROM read_parquet('{quoted}') LIMIT {PREVIEW_LIMIT}")
        columns = [desc[0] for desc in cursor.description]
        preview_rows = [list(row) for row in cursor.fetchall()]
        return {"columns": columns, "row_count": int(row_count), "preview_rows": preview_rows}
    finally:
        if own:
            conn.close()

