"""Tests for cross-repository bind-parameter binding.

The gateway emits positional ``?`` placeholders plus an ordered ``query_params``
bag in the POST body to ``/connectors/execute``. This module locks the contract
that previously broke:

  * ``ExecuteQueryRequest`` must DECLARE ``query_params`` — otherwise Pydantic
    silently drops it and the connector never sees the filter values.
  * ``ClickHouseConnector.run`` must rewrite ``?`` -> ClickHouse named
    ``{pN:Type}`` parameters and bind them via the driver's ``parameters=`` kwarg.
  * ``RDBMSConnector.run`` must accept ``params`` and bind them via SQLAlchemy
    named ``:pN`` params (signature compatibility + real execution).
  * User input is bound as a parameter, never concatenated into the SQL string
    (SQL-injection regression).
"""
from __future__ import annotations

import os
import tempfile
from typing import Any, Dict, List, Tuple

from chainlake_connector.connectors.base import BaseConnector
from chainlake_connector.connectors.conn_clickhouse import ClickHouseConnector
from chainlake_connector.connectors.conn_pinot import _rewrite_pinot_params
from chainlake_connector.connectors.rdbms import RDBMSConnector
from chainlake_connector.main import ExecuteQueryRequest


def _new_sqlite_conn() -> RDBMSConnector:
    # A file-backed sqlite DB so the schema created in one `run` call is visible
    # to the next (pysqlite `:memory:` gives each connection a separate DB).
    d = tempfile.mkdtemp()
    return RDBMSConnector.from_uri("sqlite:///" + os.path.join(d, "test.db"))


# ---------------------------------------------------------------------------
# 1. The request model must not silently drop query_params
# ---------------------------------------------------------------------------

def test_execute_query_request_declares_query_params():
    req = ExecuteQueryRequest(
        type="clickhouse",
        parameters={"host": "h"},
        sql="SELECT 1",
        query_params=["completed", 100],
    )
    # Field is declared and carries the value through (the bug was that it was
    # silently dropped because it was never declared).
    assert req.query_params == ["completed", 100]


def test_execute_query_request_query_params_defaults_to_none():
    # Backward-compatible: legacy callers that omit query_params still parse.
    req = ExecuteQueryRequest.model_validate(
        {"type": "clickhouse", "parameters": {}, "sql": "SELECT 1"}
    )
    assert req.query_params is None


def test_execute_query_request_query_params_not_dropped_on_parse():
    # The exact failure mode: a body that includes query_params must retain it
    # after Pydantic validation (re-parsing proves the field survives, proving
    # it is declared rather than discarded).
    parsed = ExecuteQueryRequest.model_validate(
        {
            "type": "clickhouse",
            "parameters": {"host": "h"},
            "sql": "SELECT * FROM t WHERE status = ?",
            "query_params": ["completed"],
        }
    )
    assert parsed.query_params == ["completed"]


# ---------------------------------------------------------------------------
# 2. ClickHouse: ? -> {pN:Type} conversion + parameters= dict
# ---------------------------------------------------------------------------

class _FakeClickHouseClient:
    """Records the call to ``query`` so we can assert the rewrite without a real
    ClickHouse. Mirrors the small slice of the clickhouse-connect API we use."""

    def __init__(self) -> None:
        self.calls: List[Dict[str, Any]] = []

    def query(self, sql: str, parameters: Dict[str, Any] | None = None, **kwargs: Any) -> Any:
        self.calls.append({"sql": sql, "parameters": parameters})
        return _FakeResult()


class _FakeResult:
    column_names: List[str] = ["x"]
    column_types: List[Any] = [type("T", (), {"name": "String"})()]
    result_rows: List[Tuple[Any, ...]] = [("ok",)]
    summary: Dict[str, int] = {"read_rows": 0, "read_bytes": 0}


def test_clickhouse_run_converts_question_marks_to_named_params():
    client = _FakeClickHouseClient()
    conn = ClickHouseConnector(client)
    conn.run("SELECT * FROM t WHERE status = ? AND amount = ?", params=["completed", 100])

    assert len(client.calls) == 1
    call = client.calls[0]
    # Each positional ? becomes a typed named placeholder, in order.
    assert call["sql"] == "SELECT * FROM t WHERE status = {p0:String} AND amount = {p1:Int64}"
    # Values are forwarded as a typed parameters dict (injection-safe binding).
    assert call["parameters"] == {"p0": "completed", "p1": 100}


def test_clickhouse_run_infers_float_type():
    client = _FakeClickHouseClient()
    conn = ClickHouseConnector(client)
    conn.run("SELECT * FROM t WHERE ratio = ?", params=[0.5])
    assert client.calls[0]["sql"] == "SELECT * FROM t WHERE ratio = {p0:Float64}"
    assert client.calls[0]["parameters"] == {"p0": 0.5}


def test_clickhouse_run_injection_value_is_bound_not_concatenated():
    client = _FakeClickHouseClient()
    conn = ClickHouseConnector(client)
    injection = "' OR '1'='1"
    conn.run("SELECT * FROM t WHERE status = ?", params=[injection])

    call = client.calls[0]
    # The malicious fragment appears ONLY as a bound value, never in the SQL text.
    assert injection not in call["sql"]
    assert call["sql"] == "SELECT * FROM t WHERE status = {p0:String}"
    assert call["parameters"] == {"p0": injection}


def test_clickhouse_run_without_params_uses_plain_path():
    client = _FakeClickHouseClient()
    conn = ClickHouseConnector(client)
    conn.run("SELECT 1")
    assert client.calls[0]["sql"] == "SELECT 1"
    assert client.calls[0]["parameters"] is None


def test_clickhouse_run_mismatched_placeholder_count_raises():
    client = _FakeClickHouseClient()
    conn = ClickHouseConnector(client)
    # More params than placeholders.
    try:
        conn.run("SELECT * FROM t WHERE status = ?", params=["a", "b"])
    except ValueError:
        pass
    else:
        raise AssertionError("expected ValueError for mismatched placeholder count")
    # Fewer params than placeholders.
    try:
        conn.run("SELECT * FROM t WHERE a = ? AND b = ?", params=["a"])
    except ValueError:
        pass
    else:
        raise AssertionError("expected ValueError for mismatched placeholder count")


# ---------------------------------------------------------------------------
# 3. RDBMS: accepts params and binds via SQLAlchemy (real sqlite execution)
# ---------------------------------------------------------------------------

def test_rdbms_run_binds_params_via_sqlalchemy():
    conn = _new_sqlite_conn()
    conn.run("CREATE TABLE t (k TEXT, v INTEGER)")
    conn.run("INSERT INTO t (k, v) VALUES (?, ?)", params=["a", 1])
    cols, types, rows, stats = conn.run("SELECT v FROM t WHERE k = ?", params=["a"])

    assert cols == ["v"]
    assert rows == [(1,)]


def test_rdbms_run_injection_value_is_bound():
    conn = _new_sqlite_conn()
    conn.run("CREATE TABLE t (k TEXT)")
    injection = "' OR '1'='1"
    # The injection is stored verbatim as a bound value, proving it was never
    # executed as SQL.
    conn.run("INSERT INTO t (k) VALUES (?)", params=[injection])
    cols, types, rows, stats = conn.run("SELECT k FROM t WHERE k = ?", params=[injection])
    assert rows == [(injection,)]


def test_rdbms_run_without_params_keeps_existing_path():
    conn = _new_sqlite_conn()
    conn.run("CREATE TABLE t (k TEXT)")
    conn.run("INSERT INTO t (k) VALUES ('x')")
    cols, types, rows, stats = conn.run("SELECT k FROM t")
    assert rows == [("x",)]


# ---------------------------------------------------------------------------
# 4. The abstract base signature accepts the new params argument
# ---------------------------------------------------------------------------

def test_base_connector_run_signature_accepts_params():
    import inspect

    sig = inspect.signature(BaseConnector.run)
    assert "params" in sig.parameters
    assert sig.parameters["params"].default is None


# ---------------------------------------------------------------------------
# Pinot: ? -> pinotdb's %(pN)s pyformat placeholders
#
# Unlike ClickHouse/RDBMS, PinotConnector doesn't take an injectable client
# (it builds its own pinotdb.connect() per-query inside _cursor()), so these
# test the rewrite function directly rather than through conn.run(). That's
# where the actual regression risk lives: getting the placeholder syntax or
# the escaping wrong. Also asserted against pinotdb's own apply_parameters
# (the real installed package, not a mock) to prove the two together are
# injection-safe end to end, not just that the rewrite step looks right in
# isolation.
# ---------------------------------------------------------------------------


def test_pinot_rewrite_converts_question_marks_to_pyformat_params():
    sql, params = _rewrite_pinot_params(
        "SELECT * FROM t WHERE status = ? AND amount = ?", ["completed", 100]
    )
    assert sql == "SELECT * FROM t WHERE status = %(p0)s AND amount = %(p1)s"
    assert params == {"p0": "completed", "p1": 100}


def test_pinot_rewrite_without_params_is_unused():
    # run() only calls _rewrite_pinot_params when params is truthy; this just
    # locks that the function itself doesn't need a no-params special case.
    sql, params = _rewrite_pinot_params("SELECT 1", [])
    assert sql == "SELECT 1"
    assert params == {}


def test_pinot_rewrite_mismatched_placeholder_count_raises():
    import pytest

    with pytest.raises(ValueError):
        _rewrite_pinot_params("SELECT * FROM t WHERE a = ? AND b = ?", [1])
    with pytest.raises(ValueError):
        _rewrite_pinot_params("SELECT * FROM t WHERE a = ?", [1, 2])


def test_pinot_rewrite_injection_value_is_escaped_not_concatenated():
    """End-to-end against the REAL pinotdb.apply_parameters, not a mock --
    proves the rewrite's placeholder syntax is exactly what pinotdb expects
    and that its own escaping neutralizes the injection attempt."""
    from pinotdb.db import apply_parameters

    injection = "'; DROP TABLE t; --"
    sql, params = _rewrite_pinot_params("SELECT * FROM t WHERE name = ?", [injection])
    final = apply_parameters(sql, params)

    # A naive substring check doesn't understand SQL quoting -- the doubled
    # quote ('') legitimately contains a single ' as a substring, so
    # asserting the exact escaped output is what actually proves safety: the
    # leading ' is doubled (kept inside the string literal) rather than left
    # singular (which would terminate it and let the rest execute as SQL).
    assert final == "SELECT * FROM t WHERE name = '''; DROP TABLE t; --'"


def test_pinot_rewrite_bool_and_number_types_survive_pinotdb_escaping():
    from pinotdb.db import apply_parameters

    sql, params = _rewrite_pinot_params(
        "SELECT * FROM t WHERE a = ? AND b = ? AND c = ?", [42, "hello", True]
    )
    final = apply_parameters(sql, params)
    assert final == "SELECT * FROM t WHERE a = 42 AND b = 'hello' AND c = TRUE"

