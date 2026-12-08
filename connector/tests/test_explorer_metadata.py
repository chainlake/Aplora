"""Tests for the dialect-aware explorer metadata (lazy tree / details / preview).

The gateway browses one level at a time: top-level databases (get_tree), then
schemas (get_schemas) or tables (get_tables), then per-table details and
preview. These tests lock the connector-side contract using SQLite (the same
driver the existing RDBMS execution tests use).
"""
from __future__ import annotations

import os
import tempfile

from chainlake_connector.connectors.rdbms import RDBMSConnector


def _new_sqlite_conn() -> RDBMSConnector:
    d = tempfile.mkdtemp()
    conn = RDBMSConnector.from_uri("sqlite:///" + os.path.join(d, "test.db"))
    conn.run("CREATE TABLE t (k TEXT, v INTEGER)")
    conn.run("INSERT INTO t (k, v) VALUES ('a', 1), ('b', 2)")
    conn.run("CREATE VIEW t_view AS SELECT k FROM t")
    return conn


def test_rdbms_get_tree_lists_top_level_databases():
    conn = _new_sqlite_conn()
    try:
        tree = conn.get_tree()
        assert tree, "expected at least one database"
        main = next(n for n in tree if n["name"] == "main")
        # SQLite has no schema layer, so databases expand straight to tables.
        assert main["has_schemas"] is False
    finally:
        conn.close()


def test_rdbms_get_schemas_empty_for_non_postgresql():
    conn = _new_sqlite_conn()
    try:
        assert conn.get_schemas() == []
    finally:
        conn.close()


def test_rdbms_get_tables_returns_typed_tables():
    conn = _new_sqlite_conn()
    try:
        tables = {t["name"]: t["type"] for t in conn.get_tables()}
        assert tables["t"] == "table"
        assert tables["t_view"] == "view"
    finally:
        conn.close()


def test_rdbms_get_database_details_counts_tables():
    conn = _new_sqlite_conn()
    try:
        details = conn.get_database_details()
        assert details["table_count"] == 2  # t + t_view
        assert "engine" in details
    finally:
        conn.close()


def test_rdbms_get_table_details_returns_columns_and_metadata():
    conn = _new_sqlite_conn()
    try:
        details = conn.get_table_details("", "t")
        col_names = {c["name"] for c in details["columns"]}
        assert col_names == {"k", "v"}
        assert "engine" in details
        assert "comment" in details
    finally:
        conn.close()


def test_rdbms_get_table_preview_quotes_identifiers_and_limits():
    conn = _new_sqlite_conn()
    try:
        cols, _types, rows, _stats = conn.get_table_preview("", "t", limit=1)
        assert cols == ["k", "v"]
        assert len(rows) == 1
    finally:
        conn.close()
