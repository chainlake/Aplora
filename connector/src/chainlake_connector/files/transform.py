"""Governed, bounded DuckDB transformations over Gateway-resolved uploads.

The SQL surface is deliberately limited to a single SELECT query. Logical
source names are rewritten to private CTEs; callers never supply file paths,
S3 URLs, credentials, or write statements.
"""

from __future__ import annotations

import base64
import json
import re
import threading
import time
from dataclasses import dataclass
from typing import Any, Callable, List, Sequence, Tuple
from urllib.parse import quote, unquote

import sqlglot
from pydantic import BaseModel, ConfigDict, Field
from sqlglot import exp
from sqlglot.errors import ParseError

from .parse import _duckdb_connect
from .objects import (
    ObjectNotFoundError,
    ObjectTimeoutError,
    ObjectTooLargeError,
    remove_object,
    stat_object,
    stream_object_sha256,
)
from .s3 import configure_s3, s3_url

MAX_INPUT_BYTES = 25 * 1024 * 1024
MAX_PREVIEW_ROWS = 200
MAX_OUTPUT_ROWS = 1_000_000
MAX_OPERATION_SECONDS = 30
MAX_SOURCE_COUNT = 8
MAX_SCHEMA_COLUMNS = 500
MAX_CELL_BYTES = 4 * 1024
MAX_PREVIEW_PAYLOAD_BYTES = 1 * 1024 * 1024
MAX_MATERIALIZED_BYTES = 256 * 1024 * 1024
_MAX_SCHEMA_TEXT_BYTES = 64
_MAX_ROW_CELL_BYTES = min(MAX_CELL_BYTES, MAX_PREVIEW_PAYLOAD_BYTES // (MAX_SCHEMA_COLUMNS * 4))
_MAX_BINARY_CELL_BYTES = (_MAX_ROW_CELL_BYTES * 3) // 4

_BUCKET = re.compile(r"^[A-Za-z0-9][A-Za-z0-9.-]{1,61}[A-Za-z0-9]$")
_DESTINATION_KEY = re.compile(
    r"^derived/[A-Za-z0-9_-]+/datasets/[A-Za-z0-9_-]+/versions/[A-Za-z0-9_-]+/data\.parquet$"
)
_SUPPORTED_MIMES = {"text/csv", "application/parquet", "application/vnd.apache.parquet"}
_FORBIDDEN_NODES = {
    "Alter", "Attach", "Call", "Command", "Copy", "Create", "Delete",
    "Detach", "Drop", "Grant", "Insert", "Install", "LoadData", "Pragma",
    "Revoke", "Rollback", "Set", "Transaction", "TruncateTable", "Update",
    "Use", "Vacuum",
}
_FORBIDDEN_FUNCTIONS = {
    "checkpoint", "force_checkpoint", "glob", "http_get", "http_post",
    "load_extension", "nextval", "query", "query_table", "setseed", "setval",
}


class TransformInput(BaseModel):
    """One authorized source resolved by the Gateway after tenant checks."""

    model_config = ConfigDict(extra="forbid")

    source_id: str = Field(..., description="Opaque logical table name used in transform SQL")
    bucket: str = Field(..., description="Gateway-resolved bucket holding the upload")
    key: str = Field(..., description="Gateway-resolved object key within the bucket")
    mime: str = Field(..., description="Stored upload MIME; only CSV and Parquet are supported")


class ProfileRequest(BaseModel):
    """Profile Gateway-authorized source objects without persisting results."""

    model_config = ConfigDict(extra="forbid")

    inputs: List[TransformInput] = Field(..., min_length=1, max_length=MAX_SOURCE_COUNT)


class PreviewRequest(ProfileRequest):
    """Preview a validated SELECT over the supplied authorized sources."""

    sql: str = Field(..., min_length=1, max_length=100_000)


class MaterializeRequest(PreviewRequest):
    """Materialize a validated SELECT to one generated Parquet object key."""

    destination_key: str = Field(..., description="Gateway-generated version Parquet object key")


class ColumnSchema(BaseModel):
    name: str
    type: str


class ProfileSourceResult(BaseModel):
    source_id: str
    schema_: List[ColumnSchema] = Field(..., alias="schema")
    row_count: int
    null_counts: dict[str, int]
    preview_rows: List[List[Any]]
    truncated: bool
    warnings: List[str] = Field(default_factory=list)


class ProfileResponse(BaseModel):
    sources: List[ProfileSourceResult]


class PreviewResponse(BaseModel):
    schema_: List[ColumnSchema] = Field(..., alias="schema")
    rows: List[List[Any]]
    row_count: int
    truncated: bool
    row_count_estimate: int | None = None
    warnings: List[str] = Field(default_factory=list)


class MaterializeResponse(BaseModel):
    schema_: List[ColumnSchema] = Field(..., alias="schema")
    row_count: int
    byte_size: int
    checksum_sha256: str
    schema_truncated: bool = False


@dataclass(frozen=True)
class ValidatedQuery:
    sql: str
    source_ids: Tuple[str, ...]


class MissingSourceError(RuntimeError):
    """An authorized input object could not be found or read."""


class OperationTimeoutError(RuntimeError):
    """DuckDB exceeded the server-side transform deadline."""


class OutputLimitError(RuntimeError):
    """The transform result exceeds the server-side row limit."""


class OutputCleanupError(RuntimeError):
    """A failed write could not be confirmed removed from object storage."""

    def __init__(self, cleanup_failure_type: str):
        super().__init__("Data-prep failed and output cleanup could not be confirmed.")
        self.cleanup_failure_type = cleanup_failure_type


class InputLimitError(RuntimeError):
    """A source count or source object exceeds its server-side bound."""


def _valid_source_id(source_id: str) -> bool:
    return (
        isinstance(source_id, str)
        and 0 < len(source_id) <= 128
        and source_id == source_id.strip()
        and not source_id.casefold().startswith("__cl_")
        and not any(ord(character) < 32 or ord(character) == 127 for character in source_id)
    )


def validate_inputs(inputs: Sequence[TransformInput]) -> Tuple[TransformInput, ...]:
    """Validate the bounded input list before any S3 or DuckDB work."""
    if not inputs:
        raise ValueError("at least one source input is required.")
    if len(inputs) > MAX_SOURCE_COUNT:
        raise InputLimitError(f"The source limit is {MAX_SOURCE_COUNT} inputs.")

    seen: set[str] = set()
    validated: list[TransformInput] = []
    for item in inputs:
        source_id = item.source_id
        if not _valid_source_id(source_id):
            raise ValueError("Source IDs must be non-empty opaque identifiers of at most 128 characters.")
        folded_id = source_id.casefold()
        if folded_id in seen:
            raise ValueError(f"duplicate source ID: {source_id}.")
        seen.add(folded_id)

        if not _BUCKET.fullmatch(item.bucket):
            raise ValueError("Invalid source bucket.")
        decoded_key = unquote(item.key)
        if (
            not item.key
            or decoded_key.startswith(("/", "\\"))
            or "\\" in decoded_key
            or "\0" in decoded_key
            or any(part in ("", ".", "..") for part in decoded_key.split("/"))
            or re.search(r"%(?:2f|5c)", item.key, re.IGNORECASE)
            or item.key.startswith(("s3://", "http://", "https://"))
        ):
            raise ValueError("Invalid source object key.")
        if item.mime.strip().lower() not in _SUPPORTED_MIMES:
            raise ValueError(f"Unsupported source MIME: {item.mime!r}.")
        validated.append(item)
    return tuple(validated)


def validate_transform_sql(sql: str, source_ids: Sequence[str]) -> ValidatedQuery:
    """Parse one read-only SELECT and rewrite authorized base tables.

    DuckDB itself is not used as the SQL security parser. SQLGlot's DuckDB AST
    lets us distinguish table identifiers from table-valued functions, inspect
    nested CTEs/subqueries, and reject every non-query statement before execute.
    """
    ids = tuple(source_ids)
    allowlist = {source_id.casefold(): index for index, source_id in enumerate(ids)}
    if not ids or len(allowlist) != len(ids):
        raise ValueError("Source IDs must be non-empty and unique.")
    if any(not _valid_source_id(source_id) for source_id in ids):
        raise ValueError("Source IDs must be non-empty opaque identifiers of at most 128 characters.")

    try:
        statements = [statement for statement in sqlglot.parse(sql, read="duckdb") if statement is not None]
    except ParseError as exc:
        raise ValueError("Malformed transform SQL.") from exc
    if len(statements) != 1:
        raise ValueError("Exactly one SELECT statement is required.")
    query = statements[0]
    if not isinstance(query, (exp.Select, exp.SetOperation)):
        raise ValueError("Only a SELECT or WITH query is allowed.")
    if any(isinstance(select, exp.Select) and not select.expressions for select in query.find_all(exp.Select)):
        raise ValueError("Malformed transform SQL.")

    for node in query.walk():
        if type(node).__name__ in _FORBIDDEN_NODES:
            raise ValueError("Transform SQL contains a forbidden statement.")
        if isinstance(node, exp.Identifier) and node.name.casefold().startswith("__cl_"):
            raise ValueError("Transform SQL uses a reserved identifier.")
        if isinstance(node, exp.Func):
            function_name = (node.name or node.sql_name() or "").casefold()
            if (
                function_name in _FORBIDDEN_FUNCTIONS
                or function_name.startswith("read_")
                or function_name.endswith("_scan")
                or function_name.startswith("pragma_")
            ):
                raise ValueError("Transform SQL contains a forbidden function.")

    cte_names = {cte.alias_or_name.casefold() for cte in query.find_all(exp.CTE)}
    if cte_names & set(allowlist):
        raise ValueError("A CTE name cannot shadow an authorized source ID.")

    replacements: list[tuple[exp.Table, int]] = []
    for table in query.find_all(exp.Table):
        if not isinstance(table.this, exp.Identifier) or table.args.get("db") or table.args.get("catalog"):
            # A Table whose `this` is a function is a table-valued/external reader.
            raise ValueError("Only allowlisted logical source tables and CTEs are allowed.")
        name = table.name.casefold()
        if name in cte_names:
            continue
        if name not in allowlist:
            raise ValueError(f"Unlisted source table: {table.name}.")
        replacements.append((table, allowlist[name]))

    for table, source_index in replacements:
        alias = table.args.get("alias")
        if alias is None:
            # Preserve any `source_id.column` qualifiers after the base table
            # identifier is rewritten to its private source CTE.
            alias = exp.TableAlias(this=table.this.copy())
        replacement = exp.Table(this=exp.to_identifier(f"__cl_src_{source_index}"), alias=alias)
        table.replace(replacement)

    return ValidatedQuery(sql=query.sql(dialect="duckdb"), source_ids=ids)


def validate_destination_key(key: str) -> str:
    """Accept only the exact Gateway-generated dataset version object path."""
    if (
        not isinstance(key, str)
        or not _DESTINATION_KEY.fullmatch(key)
        or unquote(key) != key
        or "\\" in key
        or ".." in key.split("/")
    ):
        raise ValueError("Invalid generated dataset destination key.")
    return key


def _source_url(source: TransformInput) -> str:
    """Build an object URL solely from a validated Gateway source record."""
    encoded_key = quote(source.key, safe="/-._~")
    return f"s3://{source.bucket}/{encoded_key}"


def _destination_url(bucket: str, key: str) -> str:
    return s3_url(bucket, key)


def _quote_literal(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def _source_expression(source: TransformInput) -> str:
    url = _quote_literal(_source_url(source))
    if source.mime.strip().lower() == "text/csv":
        return f"read_csv_auto({url}, max_line_size={MAX_INPUT_BYTES})"
    return f"read_parquet({url})"


def _query_with_sources(sql: str, inputs: Sequence[TransformInput]) -> str:
    ctes = [
        f"__cl_src_{index} AS (SELECT * FROM {_source_expression(source)})"
        for index, source in enumerate(inputs)
    ]
    return "WITH " + ", ".join(ctes) + f" SELECT * FROM ({sql}) AS __cl_result"


def _source_size(source: TransformInput, deadline: float) -> int:
    try:
        size = stat_object(source.bucket, source.key, deadline=deadline)
    except ObjectNotFoundError:
        raise MissingSourceError("An authorized source object was not found.") from None
    except ObjectTimeoutError:
        raise OperationTimeoutError("The data-prep operation exceeded its time limit.") from None
    if size > MAX_INPUT_BYTES:
        raise InputLimitError(f"Source object exceeds the {MAX_INPUT_BYTES}-byte input limit.")
    return size


def _schema(conn: Any, query: str, limit: int = MAX_SCHEMA_COLUMNS) -> tuple[List[dict[str, str]], bool]:
    """Read at most ``limit + 1`` schema rows, never an unbounded DESCRIBE."""
    cursor = conn.execute(f"DESCRIBE {query}")
    rows = cursor.fetchmany(limit + 1)
    return (
        [{"name": str(row[0]), "type": str(row[1])} for row in rows[:limit]],
        len(rows) > limit,
    )


def _clip_utf8(value: str, maximum: int) -> tuple[str, bool]:
    raw = value.encode("utf-8")
    if len(raw) <= maximum:
        return value, False
    return raw[:maximum].decode("utf-8", errors="ignore"), True


def _response_schema(
    schema: Sequence[dict[str, str]],
) -> tuple[List[dict[str, str]], List[str], bool]:
    response: list[dict[str, str]] = []
    names: list[str] = []
    used: set[str] = set()
    clipped = False
    for index, column in enumerate(schema):
        name, name_clipped = _clip_utf8(column["name"], _MAX_SCHEMA_TEXT_BYTES)
        type_name, type_clipped = _clip_utf8(column["type"], _MAX_SCHEMA_TEXT_BYTES)
        clipped = clipped or name_clipped or type_clipped
        if name in used:
            suffix = f"#{index + 1}"
            name, suffix_clipped = _clip_utf8(name, _MAX_SCHEMA_TEXT_BYTES - len(suffix))
            name += suffix
            clipped = clipped or suffix_clipped
        used.add(name)
        names.append(name)
        response.append({"name": name, "type": type_name})
    return response, names, clipped


def _json_size(value: Any) -> int:
    return len(json.dumps(value, ensure_ascii=False, separators=(",", ":"), default=str).encode("utf-8"))


def _check_deadline(deadline: float) -> None:
    if time.monotonic() >= deadline:
        raise OperationTimeoutError("The data-prep operation exceeded its time limit.")


def _is_fixed_scalar_type(type_name: str) -> bool:
    normalized = type_name.upper().strip()
    return bool(
        re.fullmatch(
            r"(?:U?TINYINT|U?SMALLINT|U?INTEGER|U?BIGINT|HUGEINT|UHUGEINT|FLOAT|REAL|DOUBLE|"
            r"DECIMAL\([^)]*\)|BOOLEAN|DATE|TIME(?: WITH TIME ZONE)?|TIMESTAMP(?:_[A-Z]+)?(?: WITH TIME ZONE)?|"
            r"UUID|INTERVAL|NULL|ENUM\([^)]*\))",
            normalized,
        )
    )


def _safe_preview_projection(query: str, schema: Sequence[dict[str, str]]) -> tuple[str, bool]:
    """Clip string/blob outputs inside DuckDB before fetching any row into Python."""
    projections: list[str] = []
    has_omitted_cells = False
    string_chars = max(1, _MAX_ROW_CELL_BYTES // 4)
    for index, column in enumerate(schema):
        name = _quote_identifier(column["name"])
        alias = _quote_identifier(column["name"])
        type_name = column["type"].upper().strip()
        flag = _quote_identifier(f"__cl_preview_truncated_{index}")
        if type_name in {"VARCHAR", "JSON"} or type_name.startswith("VARCHAR("):
            value = (
                f"CASE WHEN length({name}) > {string_chars} THEN left({name}, {string_chars}) "
                f"ELSE {name} END"
            )
            was_truncated = f"length({name}) > {string_chars}"
        elif type_name == "BLOB":
            value = (
                f"CASE WHEN octet_length({name}) > {_MAX_BINARY_CELL_BYTES} "
                f"THEN substring({name}, 1, {_MAX_BINARY_CELL_BYTES}) ELSE {name} END"
            )
            was_truncated = f"octet_length({name}) > {_MAX_BINARY_CELL_BYTES}"
        elif _is_fixed_scalar_type(type_name):
            value = name
            was_truncated = "false"
        else:
            # Nested values and unsupported variable-width types can expand
            # unpredictably when JSON encoded. Omit the cell explicitly.
            value = "NULL"
            was_truncated = "true"
            has_omitted_cells = True
        projections.append(f"{value} AS {alias}")
        projections.append(f"({was_truncated}) AS {flag}")
    if not projections:
        raise ValueError("The transform query must return at least one column.")
    projection_sql = ", ".join(projections)
    return f"SELECT {projection_sql} FROM ({query}) AS __cl_bounded_result", has_omitted_cells


def _safe_cell(value: Any) -> Any:
    if isinstance(value, (bytes, bytearray, memoryview)):
        return base64.b64encode(bytes(value)).decode("ascii")
    return value


def _fetch_safe_rows(
    conn: Any,
    query: str,
    schema: Sequence[dict[str, str]],
    limit: int,
):
    bounded_query, omitted_cells = _safe_preview_projection(query, schema)
    cursor = conn.execute(f"{bounded_query} LIMIT {limit + 1}")
    for index in range(limit + 1):
        raw_row = cursor.fetchone()
        if raw_row is None:
            break
        if index >= limit:
            yield None, False, True, omitted_cells
            break
        values = [_safe_cell(raw_row[column * 2]) for column in range(len(schema))]
        cell_truncated = omitted_cells or any(bool(raw_row[column * 2 + 1]) for column in range(len(schema)))
        yield values, cell_truncated, False, omitted_cells


def _run_bounded(
    inputs: Sequence[TransformInput],
    operation: Callable[[Any, float], Any],
) -> Any:
    """Run one complete operation on an interruptible, short-lived connection."""
    conn = _duckdb_connect()
    expired = threading.Event()

    def interrupt() -> None:
        expired.set()
        try:
            conn.interrupt()
        except Exception:
            pass

    timer = threading.Timer(MAX_OPERATION_SECONDS, interrupt)
    timer.daemon = True
    started = time.monotonic()
    deadline = started + MAX_OPERATION_SECONDS
    try:
        if not callable(getattr(conn, "interrupt", None)):
            raise RuntimeError("This DuckDB build does not support interruptible operations.")
        timer.start()
        configure_s3(conn)
        for source in inputs:
            _source_size(source, deadline)
        result = operation(conn, deadline)
        if expired.is_set() or time.monotonic() - started >= MAX_OPERATION_SECONDS:
            raise OperationTimeoutError(
                f"The data-prep operation exceeded its {MAX_OPERATION_SECONDS}-second limit."
            )
        return result
    except Exception as exc:
        if expired.is_set():
            raise OperationTimeoutError(
                f"The data-prep operation exceeded its {MAX_OPERATION_SECONDS}-second limit."
            ) from exc
        raise
    finally:
        timer.cancel()
        conn.close()


def _source_logical_query(index: int, source: TransformInput) -> str:
    return f"WITH __cl_src_{index} AS (SELECT * FROM {_source_expression(source)}) " \
        f"SELECT * FROM __cl_src_{index}"


def profile(inputs: Sequence[TransformInput]) -> dict[str, Any]:
    """Return bounded per-source schema, exact counts, nulls and samples."""
    sources = validate_inputs(inputs)

    def run(conn: Any, _deadline: float) -> dict[str, Any]:
        result: list[dict[str, Any]] = []
        remaining_columns = MAX_SCHEMA_COLUMNS
        payload_limited = False
        for index, source in enumerate(sources):
            _check_deadline(_deadline)
            query = _source_logical_query(index, source)
            schema, schema_more = _schema(conn, query, limit=remaining_columns)
            remaining_columns -= len(schema)
            response_schema, response_names, schema_text_truncated = _response_schema(schema)
            count = int(conn.execute(f"SELECT count(*) FROM ({query}) AS __cl_profile").fetchone()[0])
            null_projection = ", ".join(
                f"count(*) FILTER (WHERE {_quote_identifier(column['name'])} IS NULL)"
                for column in schema
            )
            null_values = (
                conn.execute(f"SELECT {null_projection} FROM ({query}) AS __cl_profile").fetchone()
                if schema
                else ()
            )
            warnings: list[str] = []
            if schema_more:
                warnings.append("schema_columns_truncated")
            if schema_text_truncated:
                warnings.append("schema_text_truncated")
            if count > MAX_PREVIEW_ROWS:
                warnings.append("row_limit_truncated")
            entry: dict[str, Any] = {
                "source_id": source.source_id,
                "schema": response_schema,
                "row_count": count,
                "null_counts": {
                    response_names[position]: int(null_values[position])
                    for position in range(len(schema))
                },
                "preview_rows": [],
                "truncated": bool(schema_more or schema_text_truncated or count > MAX_PREVIEW_ROWS),
                "warnings": warnings,
            }
            if not schema or payload_limited:
                if payload_limited:
                    entry["truncated"] = True
                    if "payload_limit_truncated" not in entry["warnings"]:
                        entry["warnings"].append("payload_limit_truncated")
                result.append(entry)
                continue

            for row, cell_truncated, row_limit_hit, omitted_cells in _fetch_safe_rows(
                conn, query, schema, MAX_PREVIEW_ROWS
            ):
                _check_deadline(_deadline)
                if row_limit_hit:
                    entry["truncated"] = True
                    if "row_limit_truncated" not in entry["warnings"]:
                        entry["warnings"].append("row_limit_truncated")
                    break
                candidate = dict(entry)
                candidate["preview_rows"] = [*entry["preview_rows"], row]
                candidate_warnings = list(entry["warnings"])
                if cell_truncated and "cell_values_truncated" not in candidate_warnings:
                    candidate_warnings.append("cell_values_truncated")
                if omitted_cells and "complex_cells_omitted" not in candidate_warnings:
                    candidate_warnings.append("complex_cells_omitted")
                candidate["warnings"] = candidate_warnings
                candidate["truncated"] = bool(entry["truncated"] or cell_truncated)
                if _json_size({"sources": [*result, candidate]}) > MAX_PREVIEW_PAYLOAD_BYTES:
                    payload_limited = True
                    entry["truncated"] = True
                    if "payload_limit_truncated" not in entry["warnings"]:
                        entry["warnings"].append("payload_limit_truncated")
                    break
                entry = candidate
            result.append(entry)
        response = {"sources": result}
        _check_deadline(_deadline)
        # Schema metadata is tightly bounded; this guard covers JSON encoder
        # overhead without ever materializing more source rows.
        if _json_size(response) > MAX_PREVIEW_PAYLOAD_BYTES:
            raise RuntimeError("Bounded profile metadata exceeded the response byte limit.")
        return response

    return _run_bounded(sources, run)


def _quote_identifier(identifier: str) -> str:
    return '"' + identifier.replace('"', '""') + '"'


def preview(inputs: Sequence[TransformInput], sql: str) -> dict[str, Any]:
    """Execute a validated SELECT without writing any object."""
    sources = validate_inputs(inputs)

    def run(conn: Any, _deadline: float) -> dict[str, Any]:
        _check_deadline(_deadline)
        validated = validate_transform_sql(sql, [source.source_id for source in sources])
        query = _query_with_sources(validated.sql, sources)
        schema, schema_more = _schema(conn, query)
        response_schema, _, schema_text_truncated = _response_schema(schema)
        warnings: list[str] = []
        if schema_more:
            warnings.append("schema_columns_truncated")
        if schema_text_truncated:
            warnings.append("schema_text_truncated")

        result: dict[str, Any] = {
            "schema": response_schema,
            "rows": [],
            "row_count": 0,
            "truncated": bool(schema_more or schema_text_truncated),
            "row_count_estimate": None,
            "warnings": warnings,
        }
        if not schema:
            raise ValueError("The transform query must return at least one column.")
        for row, cell_truncated, row_limit_hit, omitted_cells in _fetch_safe_rows(
            conn, query, schema, MAX_PREVIEW_ROWS
        ):
            _check_deadline(_deadline)
            if row_limit_hit:
                result["truncated"] = True
                if "row_limit_truncated" not in result["warnings"]:
                    result["warnings"].append("row_limit_truncated")
                break
            candidate = {**result, "rows": [*result["rows"], row], "row_count": result["row_count"] + 1}
            candidate_warnings = list(result["warnings"])
            if cell_truncated and "cell_values_truncated" not in candidate_warnings:
                candidate_warnings.append("cell_values_truncated")
            if omitted_cells and "complex_cells_omitted" not in candidate_warnings:
                candidate_warnings.append("complex_cells_omitted")
            candidate["warnings"] = candidate_warnings
            candidate["truncated"] = bool(result["truncated"] or cell_truncated)
            if _json_size(candidate) > MAX_PREVIEW_PAYLOAD_BYTES:
                result["truncated"] = True
                if "payload_limit_truncated" not in result["warnings"]:
                    result["warnings"].append("payload_limit_truncated")
                break
            result = candidate
        return result

    return _run_bounded(sources, run)


def materialize(inputs: Sequence[TransformInput], sql: str, destination_key: str) -> dict[str, Any]:
    """Write one bounded Parquet result to the exact generated dataset key."""
    sources = validate_inputs(inputs)
    key = validate_destination_key(destination_key)
    if len({source.bucket for source in sources}) != 1:
        raise ValueError("Materialization sources must use the same authorized bucket.")
    bucket = sources[0].bucket

    def run(conn: Any, deadline: float) -> dict[str, Any]:
        validated = validate_transform_sql(sql, [source.source_id for source in sources])
        query = _query_with_sources(validated.sql, sources)
        # LIMIT is applied before materialization, so DuckDB never constructs
        # more than one row beyond the server cap in this temporary table.
        conn.execute(
            f"CREATE TEMP TABLE __cl_output AS SELECT * FROM ({query}) "
            f"AS __cl_materialize LIMIT {MAX_OUTPUT_ROWS + 1}"
        )
        row_count = int(conn.execute("SELECT count(*) FROM __cl_output").fetchone()[0])
        if row_count > MAX_OUTPUT_ROWS:
            raise OutputLimitError(f"Transform output exceeds the {MAX_OUTPUT_ROWS}-row limit.")

        schema, schema_more = _schema(conn, "SELECT * FROM __cl_output")
        response_schema, _, _ = _response_schema(schema)
        destination = _destination_url(bucket, key)
        write_attempted = False
        try:
            # Set before COPY so even a failed/aborted remote multipart write
            # triggers an exact-key cleanup attempt.
            write_attempted = True
            conn.execute(f"COPY __cl_output TO {_quote_literal(destination)} (FORMAT PARQUET)")
            digest = stream_object_sha256(
                bucket,
                key,
                max_bytes=MAX_MATERIALIZED_BYTES,
                deadline=deadline,
            )
        except ObjectTooLargeError:
            _remove_failed_output(bucket, key, write_attempted)
            raise OutputLimitError(
                f"Transform output exceeds the {MAX_MATERIALIZED_BYTES}-byte limit."
            ) from None
        except ObjectTimeoutError:
            _remove_failed_output(bucket, key, write_attempted)
            raise OperationTimeoutError("The data-prep operation exceeded its time limit.") from None
        except Exception:
            _remove_failed_output(bucket, key, write_attempted)
            raise
        return {
            "schema": response_schema,
            "schema_truncated": schema_more,
            "row_count": row_count,
            "byte_size": digest.byte_size,
            "checksum_sha256": digest.checksum_sha256,
        }

    return _run_bounded(sources, run)


def _remove_failed_output(bucket: str, key: str, write_attempted: bool) -> None:
    if not write_attempted:
        return
    try:
        remove_object(bucket, key)
    except Exception as cleanup_exc:
        raise OutputCleanupError(type(cleanup_exc).__name__) from None
