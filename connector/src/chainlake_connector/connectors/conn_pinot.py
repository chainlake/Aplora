"""Apache Pinot connector.

Pinot has a genuinely two-endpoint architecture, unlike every other
connector in this codebase (which all talk to one host:port):

  * Broker  -- runs SQL queries. Used for ``run()`` / ``get_table_preview()``.
  * Controller -- cluster/table administration REST API. Used for metadata
    (``get_table_names``, ``get_columns``, ...). Pinot has no
    ``information_schema``-style SQL introspection table the way ClickHouse
    does; table/schema listing is a separate JSON REST API
    (``GET /tables``, ``GET /tables/{name}/schema``), not a query.

Verified against the real ``pinotdb`` package (0.x, installed and inspected
directly, not assumed from docs): its DB-API ``Cursor`` only ever talks to
the broker -- there is no ``controller`` parameter anywhere in the query
path. The ``controller=`` query param that appears in pinotdb's SQLAlchemy
dialect examples is specific to that dialect's ``MetaData.reflect()``, which
this connector deliberately doesn't use (see conn_all.py's docstring: this
codebase's RDBMS connectors are already 2-3 lines via SQLAlchemy, but
Pinot's dual-endpoint shape and REST-based metadata don't fit that pattern,
so it gets its own connector, following ClickHouseConnector's template
instead).

NOT verified against a live Pinot cluster (none available in this
environment) -- the Controller REST API's exact JSON response shape
(``/tables`` returning ``{"tables": [...]}]``, table schemas using Pinot's
standard ``dimensionFieldSpecs``/``metricFieldSpecs``/``dateTimeFieldSpecs``
structure) is Pinot's long-standing, stable public schema format, not a
fast-moving implementation detail -- but this should be validated against a
real deployed cluster before being treated as fully proven.
"""

from __future__ import annotations

import logging
from typing import Any, Dict, List, Tuple

import httpx

from .base import BaseConnector

logger = logging.getLogger(__name__)


def _rewrite_pinot_params(sql: str, params: List[Any]) -> Tuple[str, Dict[str, Any]]:
    """Rewrite the gateway's positional ``?`` placeholders into pinotdb's
    ``%(pN)s`` pyformat placeholders, matching the ``?`` -> driver-syntax
    mapping every other connector in this codebase does.

    Note pinotdb's parameter substitution (``apply_parameters`` in the
    installed package) is client-side string interpolation with escaping
    (quoting strings, doubling embedded quotes, TRUE/FALSE for bools) --
    not a server-side prepared-statement bind like ClickHouse's
    ``{pN:Type}`` or SQLAlchemy's ``:pN``. Escaping is still applied, so
    this remains safe against injection for the value types the gateway
    ever sends (numbers/strings/bools), just via a different mechanism
    under the hood than the other connectors.
    """
    out: List[str] = []
    parameters: Dict[str, Any] = {}
    idx = 0
    for ch in sql:
        if ch == "?":
            if idx >= len(params):
                raise ValueError("SQL contains more '?' placeholders than provided params.")
            out.append("%%(p%d)s" % idx)
            parameters["p%d" % idx] = params[idx]
            idx += 1
        else:
            out.append(ch)
    if idx != len(params):
        raise ValueError("SQL contains fewer '?' placeholders than provided params.")
    return "".join(out), parameters


class PinotConnector(BaseConnector):
    """Apache Pinot connector: pinotdb (broker, queries) + REST (controller, metadata)."""

    db_type: str = "pinot"

    def __init__(
        self,
        broker_host: str,
        broker_port: int,
        controller_host: str,
        controller_port: int,
        scheme: str = "http",
        user: str = "",
        password: str = "",
        database: str = "",
    ):
        self._broker_host = broker_host
        self._broker_port = broker_port
        self._scheme = scheme
        self._user = user
        self._password = password
        self._database = database
        self._controller_base = f"{scheme}://{controller_host}:{controller_port}"
        self._http = httpx.Client(base_url=self._controller_base, timeout=15.0)

    # ------------------------------------------------------------------
    #  Factory
    # ------------------------------------------------------------------

    @classmethod
    def from_config(cls, config: Dict[str, Any]) -> "PinotConnector":
        return cls(
            broker_host=config["host"],
            broker_port=int(config.get("port", 8099)),
            controller_host=config["controller_host"],
            controller_port=int(config.get("controller_port", 9000)),
            scheme=config.get("scheme", "http"),
            user=config.get("user", ""),
            password=config.get("password", ""),
            database=config.get("database", ""),
        )

    def _cursor(self):
        import pinotdb

        kwargs: Dict[str, Any] = {
            "host": self._broker_host,
            "port": self._broker_port,
            "scheme": self._scheme,
            "path": "/query/sql",
        }
        if self._user and self._password:
            kwargs["username"] = self._user
            kwargs["password"] = self._password
        if self._database:
            kwargs["database"] = self._database
        conn = pinotdb.connect(**kwargs)
        return conn.cursor()

    # ------------------------------------------------------------------
    #  Query
    # ------------------------------------------------------------------

    def run(
        self, sql: str, fetch: str = "all", params: Any = None
    ) -> Tuple[List[str], List[str], List[Tuple[Any, ...]], Dict[str, int]]:
        cursor = self._cursor()
        try:
            if params:
                rewritten_sql, parameters = _rewrite_pinot_params(sql, params)
                cursor.execute(rewritten_sql, parameters)
            else:
                cursor.execute(sql)

            cols = [d[0] for d in (cursor.description or [])]
            # pinotdb's cursor.description type codes don't map to plain
            # strings the way clickhouse-connect's do; reporting the
            # driver's own repr rather than guessing a normalized type name.
            types = [str(d[1]) for d in (cursor.description or [])]
            rows = cursor.fetchall() if fetch == "all" else [cursor.fetchone()]
            stats = {
                "rows_read": int(getattr(cursor, "rowcount", -1) or 0),
                "bytes_read": 0,  # pinotdb's cursor doesn't expose bytes scanned
            }
            return cols, types, [tuple(r) for r in rows], stats
        finally:
            cursor.close()

    # ------------------------------------------------------------------
    #  Ping
    # ------------------------------------------------------------------

    def ping(self) -> bool:
        try:
            cursor = self._cursor()
            try:
                cursor.execute("SELECT 1")
                return True
            finally:
                cursor.close()
        except Exception:
            return False

    # ------------------------------------------------------------------
    #  Metadata (Controller REST API -- not a SQL query at all)
    # ------------------------------------------------------------------

    def _controller_get(self, path: str) -> Any:
        resp = self._http.get(path)
        resp.raise_for_status()
        return resp.json()

    def get_table_names(self) -> List[str]:
        data = self._controller_get("/tables")
        return list(data.get("tables", []))

    def get_columns(self, table_name: str) -> List[Dict[str, Any]]:
        schema = self._controller_get(f"/tables/{table_name}/schema")
        columns: List[Dict[str, Any]] = []
        for spec_key, kind in (
            ("dimensionFieldSpecs", "dimension"),
            ("metricFieldSpecs", "metric"),
            ("dateTimeFieldSpecs", "dateTime"),
        ):
            for field in schema.get(spec_key, []):
                columns.append({
                    "name": field.get("name", ""),
                    "type": field.get("dataType", ""),
                    "nullable": True,  # Pinot schema fields don't carry a nullability flag
                    "default": field.get("defaultNullValue"),
                    "comment": kind,  # surface dimension/metric/dateTime as the "comment" -- there's no richer metadata to show
                })
        return columns

    def get_databases(self) -> List[str]:
        # Classic Pinot has no database-grouping concept -- tables live
        # directly under the cluster. Returning a single pseudo-database so
        # the Explorer tree still has something to expand, matching how
        # ClickHouseConnector models "currentDatabase()" as the one node.
        return [self._database or "pinot"]

    def get_schemas(self) -> List[str]:
        return []

    def get_tree(self) -> List[Dict[str, Any]]:
        return [{"name": name, "has_schemas": False} for name in self.get_databases()]

    def get_tables(self, schema: str = "") -> List[Dict[str, Any]]:
        return [{"name": name, "type": "table"} for name in self.get_table_names()]

    def get_table_details(self, schema: str, table: str) -> Dict[str, Any]:
        try:
            config = self._controller_get(f"/tables/{table}")
        except Exception:
            config = {}
        return {
            "columns": self.get_columns(table),
            "engine": "Pinot",
            "comment": "",
            "total_rows": None,  # not exposed by the schema/table-config endpoints used here
            "total_bytes": None,
            "table_type": config.get("OFFLINE", config.get("REALTIME", {})).get("tableType")
            if isinstance(config, dict)
            else None,
        }

    def get_table_preview(
        self, schema: str, table: str, limit: int = 10
    ) -> Tuple[List[str], List[str], List[Tuple[Any, ...]], Dict[str, int]]:
        sql = f'SELECT * FROM "{table}" LIMIT {int(limit)}'
        return self.run(sql)

    # ------------------------------------------------------------------
    #  Cleanup
    # ------------------------------------------------------------------

    def close(self) -> None:
        try:
            self._http.close()
        except Exception:
            pass
