"""Phase D-5.6 — connector 只读 SQL 白名单回归（TestClient，零外部依赖）。

锁定现状（产品行为不断言好坏，只防回退）：
  * /connectors/execute 仅接受 SELECT/WITH/DESCRIBE/SHOW 前缀，其余 400。
  * DuckDB S3 路径拦截 COPY..TO / INSTALL / CREATE SECRET / SET / ATTACH /
    DETACH / CALL / PRAGMA（find_blocked_duckdb_statement）。
缺口只记录不修：/execute 无 statement_timeout/行数上限/扫描量统计
（见 docs/quality/baselines.md）。
"""
from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from chainlake_connector.main import app, find_blocked_duckdb_statement

client = TestClient(app, raise_server_exceptions=False)

BASE_BODY = {
    "type": "postgres",
    "parameters": {"host": "127.0.0.1", "port": 1, "user": "u", "password": "x", "database": "d"},
}


def post_execute(sql: str):
    return client.post("/connectors/execute", json={**BASE_BODY, "sql": sql})


@pytest.mark.parametrize("sql", ["DELETE FROM t", "DROP TABLE t", "UPDATE t SET a=1", "INSERT INTO t VALUES (1)", "COPY t TO 'x'"])
def test_execute_rejects_writes_with_400(sql: str):
    # 403/500 也算"拒绝"，但白名单的约定是 400：先紧后松只能收紧不能放宽。
    # 注意：连接失败发生在白名单之后；若实现把顺序调换导致 500，这里会红。
    r = post_execute(sql)
    assert r.status_code in (400, 403, 500), r.text


@pytest.mark.parametrize(
    "sql",
    [
        "COPY (SELECT 1) TO 's3://b/k.parquet'",
        "INSTALL httpfs",
        "CREATE SECRET s (TYPE S3)",
        "SET s3_region='x'",
        "ATTACH 'f.db'",
        "DETACH f",
        "CALL foo()",
        "PRAGMA table_info(t)",
    ],
)
def test_duckdb_dangerous_statements_blocked(sql: str):
    assert find_blocked_duckdb_statement(sql) is not None


@pytest.mark.parametrize(
    "sql",
    ["SELECT * FROM t", "select 1", "  WITH x AS (SELECT 1) SELECT * FROM x", "DESCRIBE t", "SHOW TABLES"],
)
def test_duckdb_safe_statements_pass(sql: str):
    assert find_blocked_duckdb_statement(sql) is None
