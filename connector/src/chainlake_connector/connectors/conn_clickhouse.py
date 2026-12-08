"""ClickHouse connector via clickhouse-connect native driver."""

from __future__ import annotations

from typing import Any, Dict, List, Tuple

from .base import BaseConnector


def _clickhouse_parameter_type(value: Any) -> str:
    """Map a Python value to a ClickHouse parameter type for the ``{pN:Type}`` syntax.

    The gateway always sends positional ``?`` placeholders with values whose JSON
    type matches the target column's type in normal usage (numbers -> numeric
    columns, strings -> string columns), so inferring the parameter type from the
    value is correct. Inference keeps the SQL generic on the gateway side (it only
    knows ``?``) while letting the connector pick a driver-appropriate, injection-safe
    parameter type.
    """
    if isinstance(value, bool):
        return "Bool"
    if isinstance(value, int):
        return "Int64"
    if isinstance(value, float):
        return "Float64"
    if isinstance(value, (bytes, bytearray)):
        return "String"
    return "String"


def _rewrite_clickhouse_params(
    sql: str, params: List[Any]
) -> Tuple[str, Dict[str, Any]]:
    """Rewrite the gateway's positional ``?`` placeholders into ClickHouse named
    ``{pN:Type}`` parameters and build the ``parameters`` dict forwarded to
    clickhouse-connect.

    The i-th ``?`` maps to ``params[i]`` so parameter ordering is preserved
    end-to-end. ``?`` only ever appears as a bind placeholder in gateway-generated
    SQL (user input is never concatenated), so a positional scan is safe.
    """
    out: List[str] = []
    parameters: Dict[str, Any] = {}
    idx = 0
    for ch in sql:
        if ch == "?":
            if idx >= len(params):
                raise ValueError("SQL contains more '?' placeholders than provided params.")
            out.append("{p%d:%s}" % (idx, _clickhouse_parameter_type(params[idx])))
            parameters["p%d" % idx] = params[idx]
            idx += 1
        else:
            out.append(ch)
    if idx != len(params):
        raise ValueError("SQL contains fewer '?' placeholders than provided params.")
    return "".join(out), parameters


class ClickHouseConnector(BaseConnector):
    """ClickHouse connector using the clickhouse-connect native driver.

    Uses HTTP interface (default port 8123), which works with Cloudflare
    Workers and container environments alike.
    """

    db_type: str = "clickhouse"

    def __init__(self, client: Any, database: str = ""):
        self._client = client
        self._database = database
        self._transport_settings = {"send_progress_in_http_headers": "1"}

    # ------------------------------------------------------------------
    #  Factory
    # ------------------------------------------------------------------

    @classmethod
    def from_config(cls, config: Dict[str, Any]) -> BaseConnector:
        import clickhouse_connect

        client = clickhouse_connect.get_client(
            host=config["host"],
            port=int(config.get("port", 8123)),
            username=config.get("user", ""),
            password=config.get("password", ""),
            database=config.get("database", ""),
        )
        return cls(client, config.get("database", ""))

    # ------------------------------------------------------------------
    #  Query
    # ------------------------------------------------------------------

    def run(
        self, sql: str, fetch: str = "all", params: Any = None
    ) -> Tuple[List[str], List[str], List[Tuple[Any, ...]], Dict[str, int]]:
        # Convert the gateway's positional `?` placeholders into ClickHouse named
        # parameters and bind them via the driver's `parameters=` kwarg. This is
        # the ONLY place the DB-specific placeholder syntax is introduced — the
        # gateway stays driver-agnostic (it only knows `?`). With no params the
        # call path is unchanged.
        if params:
            rewritten_sql, parameters = _rewrite_clickhouse_params(sql, params)
            result = self._client.query(
                rewritten_sql,
                parameters=parameters,
                transport_settings=self._transport_settings,
            )
        else:
            result = self._client.query(sql, transport_settings=self._transport_settings)
        cols = result.column_names
        types = [t.name for t in result.column_types]
        rows = [tuple(r) for r in result.result_rows]
        stats = {
            'rows_read': int(result.summary.get('read_rows', 0)),
            'bytes_read': int(result.summary.get('read_bytes', 0)),
        }
        return list(cols), list(types), rows, stats

    # ------------------------------------------------------------------
    #  Ping
    # ------------------------------------------------------------------

    def ping(self) -> bool:
        try:
            self._client.query("SELECT 1")
            return True
        except Exception:
            return False

    # ------------------------------------------------------------------
    #  Metadata
    # ------------------------------------------------------------------

    def get_table_names(self) -> List[str]:
        result = self._client.query(
            "SELECT name FROM system.tables "
            "WHERE database = currentDatabase() ORDER BY name"
        )
        return [r[0] for r in result.result_rows]

    def get_columns(self, table_name: str) -> List[Dict[str, Any]]:
        result = self._client.query(f"DESCRIBE TABLE {table_name}")
        return [
            {
                "name": r[0],
                "type": r[1],
                "nullable": "Nullable" in str(r[1]),
                "default": r[2] if len(r) > 2 else None,
                "comment": r[3] if len(r) > 3 else "",
            }
            for r in result.result_rows
        ]

    def get_table_engine(self, table_name: str) -> str:
        """Return the table ENGINE (e.g. ``MergeTree``, ``ReplacingMergeTree``)
        from ``system.tables``. Returns ``''`` if the table is not found.

        The table name is bound as a ``String`` parameter, not interpolated into
        the SQL text, so a user-controlled identifier cannot break out of the
        query. (ClickHouse cannot bind identifiers as parameters, but here
        ``name`` is a *value* compared in ``WHERE``, so parameterization is the
        correct, injection-safe choice.)
        """
        result = self._client.query(
            "SELECT engine FROM system.tables "
            "WHERE database = currentDatabase() AND name = {name:String}",
            parameters={"name": table_name},
        )
        rows = result.result_rows
        return rows[0][0] if rows else ""

    def get_databases(self) -> List[str]:
        result = self._client.query(
            "SELECT name FROM system.databases "
            "WHERE name NOT IN ('INFORMATION_SCHEMA', 'information_schema', "
            "'system') ORDER BY name"
        )
        return [r[0] for r in result.result_rows]

    def get_function_names(self) -> List[Dict[str, Any]]:
        result = self._client.query(
            "SELECT name, is_aggregate FROM system.functions ORDER BY name"
        )
        return [
            {"name": r[0], "is_aggregate": bool(r[1])}
            for r in result.result_rows
        ]

    # ------------------------------------------------------------------
    #  Explorer metadata (lazy tree / details / preview)
    #
    # ClickHouse has no schema layer between databases and tables, so
    # `has_schemas` is always False and `schema` is ignored.
    # ------------------------------------------------------------------

    def _quote(self, name: str) -> str:
        """Quote a ClickHouse identifier with backticks."""
        return "`" + name.replace("`", "``") + "`"

    def get_tree(self) -> List[Dict[str, Any]]:
        return [{"name": name, "has_schemas": False} for name in self.get_databases()]

    def get_schemas(self) -> List[str]:
        return []

    def get_tables(self, schema: str = "") -> List[Dict[str, str]]:
        result = self._client.query(
            "SELECT name, engine FROM system.tables "
            "WHERE database = currentDatabase() ORDER BY name"
        )
        return [
            {
                "name": r[0],
                "type": "view"
                if r[1] in ("View", "MaterializedView", "LiveView", "Live View")
                else "table",
            }
            for r in result.result_rows
        ]

    def get_database_details(self) -> Dict[str, Any]:
        dbinfo = self._client.query(
            "SELECT engine, comment FROM system.databases "
            "WHERE name = currentDatabase() LIMIT 1"
        )
        tables = self._client.query(
            "SELECT count(), sum(total_bytes) FROM system.tables "
            "WHERE database = currentDatabase()"
        )
        info_row = dbinfo.result_rows[0] if dbinfo.result_rows else None
        table_row = tables.result_rows[0] if tables.result_rows else (None, None)
        return {
            "engine": info_row[0] if info_row else "",
            "comment": info_row[1] if info_row else "",
            "table_count": table_row[0] if table_row[0] is not None else 0,
            "total_bytes": table_row[1] if table_row[1] is not None else None,
        }

    def get_table_details(self, schema: str, table: str) -> Dict[str, Any]:
        database = schema or self._database
        columns = self._client.query(
            f"DESCRIBE TABLE {self._quote(database)}.{self._quote(table)}"
        )
        info = self._client.query(
            "SELECT engine, comment, total_rows, total_bytes, partition_key, "
            "sorting_key, primary_key, create_table_query FROM system.tables "
            "WHERE database = {db:String} AND name = {t:String} LIMIT 1",
            parameters={"db": database, "t": table},
        )
        info_row = info.result_rows[0] if info.result_rows else None
        return {
            "columns": [
                {
                    "name": r[0],
                    "type": r[1],
                    "nullable": "Nullable" in str(r[1]),
                    "default": r[2] if len(r) > 2 else None,
                    "comment": r[3] if len(r) > 3 else "",
                }
                for r in columns.result_rows
            ],
            "engine": info_row[0] if info_row else "",
            "comment": info_row[1] if info_row else "",
            "total_rows": info_row[2] if info_row else None,
            "total_bytes": info_row[3] if info_row else None,
            "partition_key": info_row[4] if info_row else None,
            "sorting_key": info_row[5] if info_row else None,
            "primary_key": info_row[6] if info_row else None,
            "create_table_query": info_row[7] if info_row else None,
        }

    def get_table_preview(
        self, schema: str, table: str, limit: int = 10
    ) -> Tuple[List[str], List[str], List[Tuple[Any, ...]], Dict[str, int]]:
        database = schema or self._database
        sql = f"SELECT * FROM {self._quote(database)}.{self._quote(table)} LIMIT {int(limit)}"
        return self.run(sql)

    # ------------------------------------------------------------------
    #  Cleanup
    # ------------------------------------------------------------------

    def close(self) -> None:
        if self._client is not None:
            try:
                self._client.close()
            except Exception:
                pass
