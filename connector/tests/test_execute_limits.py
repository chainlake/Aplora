"""Batch-3 item 4 — connector-side row cap (memory-exhaustion guard).

/connectors/execute materializes full result sets. The gateway LIMITs its
own explorer queries, but direct/internal callers had no bound. This locks:
  * default cap from CONNECTOR_MAX_ROWS (default 100_000),
  * per-request max_rows override (clamped to the env cap),
  * response carries truncated: true when rows were cut.
"""
from __future__ import annotations

import os
import sqlite3
import tempfile

import pytest
from fastapi.testclient import TestClient

from chainlake_connector.main import app

client = TestClient(app, raise_server_exceptions=False)

N_ROWS = 5000


@pytest.fixture(scope="module")
def big_db() -> str:
    d = tempfile.mkdtemp()
    path = os.path.join(d, "big.db")
    conn = sqlite3.connect(path)
    conn.execute("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)")
    conn.executemany("INSERT INTO t (v) VALUES (?)", [(f"r{i}",) for i in range(N_ROWS)])
    conn.commit()
    conn.close()
    return path


def post(sql: str, db: str, **kw):
    # sqlite URIs are file paths: empty host keeps _build_uri valid
    # (sqlite:////abs/path).
    body = {
        "type": "sqlite",
        "parameters": {"host": "", "database": db},
        "sql": sql,
        **kw,
    }
    return client.post("/connectors/execute", json=body)


def test_default_cap_truncates(monkeypatch, big_db: str):
    monkeypatch.setenv("CONNECTOR_MAX_ROWS", "1000")
    r = post("SELECT id, v FROM t ORDER BY id", big_db)
    assert r.status_code == 200, r.text
    payload = r.json()
    assert payload["truncated"] is True
    assert len(payload["rows"]) == 1000
    assert payload["row_count"] == 1000


def test_under_cap_passes_through(monkeypatch, big_db: str):
    monkeypatch.setenv("CONNECTOR_MAX_ROWS", "100000")
    r = post("SELECT id, v FROM t ORDER BY id LIMIT 10", big_db)
    assert r.status_code == 200, r.text
    payload = r.json()
    assert payload["truncated"] is False
    assert len(payload["rows"]) == 10


def test_request_max_rows_clamped_to_env_cap(monkeypatch, big_db: str):
    monkeypatch.setenv("CONNECTOR_MAX_ROWS", "500")
    r = post("SELECT id, v FROM t ORDER BY id", big_db, max_rows=1000000)
    assert r.status_code == 200, r.text
    payload = r.json()
    assert payload["truncated"] is True
    assert len(payload["rows"]) == 500


def test_request_max_rows_below_cap(monkeypatch, big_db: str):
    monkeypatch.setenv("CONNECTOR_MAX_ROWS", "100000")
    r = post("SELECT id, v FROM t ORDER BY id", big_db, max_rows=50)
    assert r.status_code == 200, r.text
    payload = r.json()
    assert payload["truncated"] is True
    assert len(payload["rows"]) == 50
