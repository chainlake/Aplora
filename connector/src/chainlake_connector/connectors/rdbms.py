"""SQLAlchemy-based RDBMS connector.

Stripped down from DB-GPT's dbgpt.datasource.rdbms.base.RDBMSConnector.
"""

from __future__ import annotations

import logging
import re
from contextlib import contextmanager
from typing import Any, Dict, Generator, List, Optional, Tuple
from urllib.parse import quote
from urllib.parse import quote_plus as urlquote

import sqlparse
from sqlalchemy import MetaData, create_engine, inspect, text
from sqlalchemy.engine import Engine
from sqlalchemy.orm import scoped_session, sessionmaker
from sqlalchemy.orm.session import Session
from sqlalchemy.pool import NullPool

from .base import BaseConnector

logger = logging.getLogger(__name__)


def _rewrite_sqlalchemy_params(sql: str, params: List[Any]) -> str:
    """Rewrite the gateway's positional ``?`` placeholders into SQLAlchemy named
    ``:pN`` bind parameters, preserving order (the i-th ``?`` -> ``params[i]``).

    SQLAlchemy's ``text()`` does not understand ``?``; it uses ``:name`` named
    binds, so the connector performs the same ``?`` -> driver-syntax mapping the
    ClickHouse connector does. ``?`` only appears as a bind placeholder in
    gateway-generated SQL, so a positional scan is safe.
    """
    out: List[str] = []
    idx = 0
    for ch in sql:
        if ch == "?":
            if idx >= len(params):
                raise ValueError("SQL contains more '?' placeholders than provided params.")
            out.append(":p%d" % idx)
            idx += 1
        else:
            out.append(ch)
    if idx != len(params):
        raise ValueError("SQL contains fewer '?' placeholders than provided params.")
    return "".join(out)


class RDBMSConnector(BaseConnector):
    """SQLAlchemy-based connector for standard relational databases.

    Supports: MySQL, PostgreSQL, MSSQL, Oracle, SQLite, DuckDB, and any
    database with a SQLAlchemy dialect.
    """

    db_type: str = "generic"
    driver: str = ""

    def __init__(
        self,
        engine: Engine,
        schema: Optional[str] = None,
    ):
        self._engine = engine
        self._schema = schema
        self._inspector = inspect(engine)

        session_factory = sessionmaker(bind=engine)
        self._scoped_session = scoped_session(session_factory)
        self._metadata = MetaData()

        try:
            self._metadata.reflect(
                bind=engine, schema=schema, views=True
            )
        except Exception as e:
            logger.warning(f"Failed to reflect metadata: {e}")
            self._metadata = MetaData()

    # ------------------------------------------------------------------
    #  Factory methods
    # ------------------------------------------------------------------

    @classmethod
    def from_config(cls, config: Dict[str, Any]) -> RDBMSConnector:
        """Create from a flat config dict."""
        return cls.from_uri(cls._build_uri(cls.driver, config))

    @classmethod
    def from_uri(
        cls,
        uri: str,
        engine_kwargs: Optional[Dict[str, Any]] = None,
        **kwargs: Any,
    ) -> RDBMSConnector:
        """Create from a SQLAlchemy URI."""
        _kwargs = engine_kwargs or {}
        return cls(create_engine(uri, poolclass=NullPool, **_kwargs), **kwargs)

    @staticmethod
    def _build_uri(driver: str, config: Dict[str, Any]) -> str:
        host = config["host"]
        port = config.get("port", "")
        user = config.get("user", "")
        password = config.get("password", "")
        database = config.get("database", "")

        creds = f"{quote(user)}:{urlquote(password)}" if user else ""
        netloc = f"{creds}@{host}" if creds else host
        if port:
            netloc = f"{netloc}:{port}"

        uri = f"{driver}://{netloc}/{database}"
        return uri

    # ------------------------------------------------------------------
    #  Context manager
    # ------------------------------------------------------------------

    @contextmanager
    def session_scope(self) -> Generator[Session, None, None]:
        session = self._scoped_session()
        try:
            yield session
            session.commit()
        except Exception:
            session.rollback()
            raise
        finally:
            session.close()

    # ------------------------------------------------------------------
    #  Core query interface
    # ------------------------------------------------------------------

    def run(
        self,
        sql: str,
        fetch: str = "all",
        params: Optional[List[Any]] = None,
        session: Optional[Session] = None,
    ) -> Tuple[List[str], List[str], List[Tuple[Any, ...]], Dict[str, int]]:
        """Execute a SQL statement.

        If the statement is a SELECT, returns results.
        If INSERT/UPDATE/DELETE, executes and returns empty result.

        When `params` is provided (ordered bind values matching the gateway's
        positional ``?`` placeholders), they are bound via SQLAlchemy named
        parameters instead of being concatenated into `sql`.

        When `session` is provided, the statement runs on that open session
        (owned/committed by the caller) instead of a fresh one. This is
        required for DuckDB ``:memory:`` S3 reads: with ``NullPool`` every
        fresh session is a brand-new empty database, so a ``CREATE SECRET``
        preamble and the query MUST share one session or the secret is
        invisible to the query.
        """
        if session is None:
            with self.session_scope() as owned:
                return self._run_in_session(owned, sql, fetch, params)
        return self._run_in_session(session, sql, fetch, params)

    def _run_in_session(
        self,
        session: Session,
        sql: str,
        fetch: str = "all",
        params: Optional[List[Any]] = None,
    ) -> Tuple[List[str], List[str], List[Tuple[Any, ...]], Dict[str, int]]:
        if not sql or not sql.strip():
            return [], [], [], {}

        sql = sql.strip()
        parsed = sqlparse.parse(sql)[0]
        stmt_type = parsed.get_type()

        if params:
            stmt = text(_rewrite_sqlalchemy_params(sql, params))
            bind = {"p%d" % i: v for i, v in enumerate(params)}
            if stmt_type == "SELECT" or stmt_type == "UNKNOWN":
                return self._execute_query(session, stmt, fetch, bind)
            result = session.execute(stmt, bind)
            return [], ["integer"], [("rows_affected", result.rowcount)], {}
        if stmt_type == "SELECT" or stmt_type == "UNKNOWN":
            return self._execute_query(session, text(sql), fetch)
        result = session.execute(text(sql))
        return [], ["integer"], [("rows_affected", result.rowcount)], {}

    def _execute_query(
        self,
        session: Session,
        stmt: Any,
        fetch: str = "all",
        bind: Optional[Dict[str, Any]] = None,
    ) -> Tuple[List[str], List[str], List[Tuple[Any, ...]], Dict[str, int]]:
        cursor = session.execute(stmt, bind) if bind is not None else session.execute(stmt)
        if cursor.returns_rows:
            rows = cursor.fetchall() if fetch == "all" else [cursor.fetchone()]
            cols = list(cursor.keys())
            types = self._resolve_types(cursor, rows)
            return cols, types, [tuple(r) for r in rows if r is not None], {}
        return [], [], [], {}

    @staticmethod
    def _resolve_types(cursor: Any, rows: List[Any]) -> List[str]:
        """Resolve column types from cursor description or first-row inference."""
        types: List[str] = []
        try:
            desc = cursor.cursor.description if hasattr(cursor, 'cursor') else None
            if desc:
                for i, _ in enumerate(cursor.keys()):
                    type_code = desc[i][1] if i < len(desc) else None
                    types.append(type_code.__name__ if hasattr(type_code, '__name__') else str(type_code) if type_code else 'unknown')
                return types
        except Exception:
            pass
        # Fallback: infer from first row values
        if rows and rows[0]:
            for val in rows[0]:
                types.append(type(val).__name__)
        else:
            types = ['unknown'] * len(cursor.keys())
        return types

    # ------------------------------------------------------------------
    #  Connectivity test
    # ------------------------------------------------------------------

    def ping(self) -> bool:
        """Test database connectivity."""
        try:
            with self._engine.connect() as conn:
                conn.execute(text("SELECT 1"))
            return True
        except Exception:
            return False

    # ------------------------------------------------------------------
    #  Metadata discovery
    # ------------------------------------------------------------------

    @property
    def dialect_name(self) -> str:
        return self._engine.dialect.name

    def get_table_names(self) -> List[str]:
        tables = set(
            self._inspector.get_table_names(schema=self._schema)
            + self._inspector.get_view_names(schema=self._schema)
        )
        return sorted(tables)

    def get_columns(self, table_name: str, schema: Optional[str] = None) -> List[Dict[str, Any]]:
        cols = self._inspector.get_columns(table_name, schema=schema if schema else self._schema)
        return [
            {
                "name": c["name"],
                "type": str(c["type"]),
                "nullable": c.get("nullable", True),
                "default": str(c.get("default")) if c.get("default") else None,
                "comment": c.get("comment", ""),
            }
            for c in cols
        ]

    def get_table_engine(self, table_name: str, schema: Optional[str] = None) -> str:
        """RDBMS engines don't map to a single generic concept; MySQL exposes
        one via ``get_table_options``, everything else reports ``''``."""
        try:
            options = self._inspector.get_table_options(table_name, schema=schema if schema else self._schema)
            engine = options.get("engine") or options.get("mysql_engine") or ""
            return str(engine)
        except Exception:
            return ""

    def get_table_comment(self, table_name: str, schema: Optional[str] = None) -> str:
        try:
            comment = self._inspector.get_table_comment(
                table_name, schema=schema if schema else self._schema
            )
            return comment.get("text") or ""
        except Exception:
            return ""

    def get_databases(self) -> List[str]:
        dialect = self.dialect_name
        if dialect == "postgresql":
            # pg_database is cluster-wide and readable from any connection.
            try:
                with self._engine.connect() as conn:
                    rows = conn.execute(
                        text(
                            "SELECT datname FROM pg_database "
                            "WHERE datistemplate = false AND datallowconn = true "
                            # Only surface databases the connecting role can
                            # actually reach. The connector authenticates as the
                            # data-source user (e.g. agent_ro), so this makes the
                            # explorer tree reflect real privileges: revoking
                            # CONNECT on a database hides it from the UI instead
                            # of failing with a 502 when expanded.
                            "AND has_database_privilege(current_user, datname, 'CONNECT') "
                            "ORDER BY datname"
                        )
                    ).fetchall()
                    return [str(r[0]) for r in rows]
            except Exception:
                pass
        if dialect == "sqlite":
            return ["main"]
        try:
            return sorted(self._inspector.get_schema_names())
        except Exception:
            with self._engine.connect() as conn:
                rows = conn.execute(text("SHOW DATABASES")).fetchall()
                return sorted(
                    r[0]
                    for r in rows
                    if r[0]
                    not in (
                        "information_schema",
                        "performance_schema",
                        "mysql",
                        "sys",
                    )
                )

    def get_schemas(self) -> List[str]:
        """Schemas of the connected database.

        Only dialects with a real schema layer (PostgreSQL) return entries; the
        explorer tree then renders database → schema → tables. Other RDBMS
        dialects have no schema level and return an empty list (the tree goes
        database → tables directly).
        """
        if self.dialect_name != "postgresql":
            return []
        try:
            names = self._inspector.get_schema_names()
            return sorted(
                n for n in names if n and n != "information_schema" and not n.startswith("pg_")
            )
        except Exception:
            return []

    def get_function_names(self) -> List[Dict[str, Any]]:
        """Get available SQL function names. Query varies by dialect."""
        dialect = self.dialect_name
        try:
            with self._engine.connect() as conn:
                if dialect == "mysql":
                    rows = conn.execute(
                        text(
                            "SELECT ROUTINE_NAME FROM INFORMATION_SCHEMA.ROUTINES "
                            "WHERE ROUTINE_TYPE = 'FUNCTION' ORDER BY ROUTINE_NAME"
                        )
                    ).fetchall()
                elif dialect == "postgresql":
                    rows = conn.execute(
                        text(
                            "SELECT proname, proisagg FROM pg_proc "
                            "WHERE pronamespace NOT IN "
                            "(SELECT oid FROM pg_namespace WHERE nspname IN "
                            "('pg_catalog', 'information_schema')) "
                            "ORDER BY proname"
                        )
                    ).fetchall()
                    return [
                        {"name": r[0], "is_aggregate": bool(r[1])}
                        for r in rows
                    ]
                elif dialect == "mssql":
                    rows = conn.execute(
                        text(
                            "SELECT name FROM sys.objects "
                            "WHERE type IN ('FN', 'IF', 'TF', 'AF') ORDER BY name"
                        )
                    ).fetchall()
                elif dialect == "oracle":
                    rows = conn.execute(
                        text(
                            "SELECT OBJECT_NAME FROM USER_OBJECTS "
                            "WHERE OBJECT_TYPE = 'FUNCTION' ORDER BY OBJECT_NAME"
                        )
                    ).fetchall()
                elif dialect == "sqlite":
                    rows = conn.execute(
                        text(
                            "SELECT name FROM pragma_function_list ORDER BY name"
                        )
                    ).fetchall()
                else:
                    return []
                return [{"name": str(r[0]), "is_aggregate": False} for r in rows]
        except Exception:
            return []

    # ------------------------------------------------------------------
    #  Explorer metadata (dialect-aware lazy tree / details / preview)
    #
    # The gateway browses one level at a time and passes the target database
    # via the connection `database` param (from_config connects to it), so
    # these methods operate on the *connected* database. `schema` is the
    # sub-level (PostgreSQL) — empty for dialects without a schema layer.
    # ------------------------------------------------------------------

    def _quote_identifier(self, name: str) -> str:
        """Quote a table/schema identifier using the engine's own dialect
        preparer (backticks for MySQL, double quotes for PostgreSQL, etc.)."""
        return self._engine.dialect.identifier_preparer.quote(name)

    def get_tree(self) -> List[Dict[str, Any]]:
        has_schemas = self.dialect_name == "postgresql"
        return [
            {"name": name, "has_schemas": has_schemas}
            for name in self.get_databases()
        ]

    def get_tables(self, schema: str = "") -> List[Dict[str, str]]:
        sch = schema or self._schema
        tables = [
            {"name": name, "type": "table"}
            for name in self._inspector.get_table_names(schema=sch)
        ]
        tables += [
            {"name": name, "type": "view"}
            for name in self._inspector.get_view_names(schema=sch)
        ]
        return sorted(tables, key=lambda t: t["name"])

    def get_database_details(self) -> Dict[str, Any]:
        dialect = self.dialect_name
        details: Dict[str, Any] = {"engine": dialect, "table_count": 0}
        try:
            with self._engine.connect() as conn:
                if dialect == "postgresql":
                    row = conn.execute(
                        text(
                            "SELECT count(*), "
                            "pg_size_pretty(coalesce(sum(pg_total_relation_size(c.oid)), 0)) "
                            "FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace "
                            "WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema' "
                            "AND c.relkind IN ('r','v','m','p','f')"
                        )
                    ).fetchone()
                    if row:
                        details["table_count"] = row[0]
                        details["total_bytes"] = str(row[1])
                elif dialect == "mysql":
                    db = self._engine.url.database
                    row = conn.execute(
                        text(
                            "SELECT COUNT(*), COALESCE(SUM(data_length + index_length), 0) "
                            "FROM information_schema.tables WHERE table_schema = :db"
                        ),
                        {"db": db},
                    ).fetchone()
                    if row:
                        details["table_count"] = row[0]
                        details["total_bytes"] = str(row[1])
                else:
                    tables = self._inspector.get_table_names(schema=None) + self._inspector.get_view_names(schema=None)
                    details["table_count"] = len(tables)
        except Exception:
            pass
        return details

    def _table_stats(self, schema: str, table: str) -> Dict[str, Any]:
        dialect = self.dialect_name
        # Dialects without a schema level (MySQL) scope stats to the connected
        # database; PostgreSQL scopes to the schema.
        ns = schema or (self._engine.url.database if dialect == "mysql" else None)
        try:
            with self._engine.connect() as conn:
                if dialect == "postgresql":
                    row = conn.execute(
                        text(
                            "SELECT CASE WHEN c.reltuples < 0 THEN NULL ELSE c.reltuples::bigint END, "
                            "pg_total_relation_size(c.oid) "
                            "FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace "
                            "WHERE n.nspname = :ns AND c.relname = :t LIMIT 1"
                        ),
                        {"ns": ns, "t": table},
                    ).fetchone()
                    if row:
                        return {"total_rows": row[0], "total_bytes": str(row[1])}
                if dialect == "mysql":
                    row = conn.execute(
                        text(
                            "SELECT TABLE_ROWS, DATA_LENGTH + INDEX_LENGTH "
                            "FROM information_schema.tables "
                            "WHERE table_schema = :ns AND table_name = :t LIMIT 1"
                        ),
                        {"ns": ns, "t": table},
                    ).fetchone()
                    if row:
                        return {
                            "total_rows": int(row[0]) if row[0] is not None else None,
                            "total_bytes": str(row[1]),
                        }
        except Exception:
            pass
        return {}

    def get_table_details(self, schema: str, table: str) -> Dict[str, Any]:
        sch = schema or self._schema
        details: Dict[str, Any] = {
            "columns": self.get_columns(table, schema=sch),
            "engine": self.get_table_engine(table, schema=sch),
            "comment": self.get_table_comment(table, schema=sch),
        }
        stats = self._table_stats(schema, table)
        if stats:
            details.update(stats)
        return details

    def get_table_preview(
        self, schema: str, table: str, limit: int = 10
    ) -> Tuple[List[str], List[str], List[Tuple[Any, ...]], Dict[str, int]]:
        sch = schema or None
        if sch:
            sql = "SELECT * FROM {}.{} LIMIT {}".format(
                self._quote_identifier(sch),
                self._quote_identifier(table),
                int(limit),
            )
        else:
            sql = "SELECT * FROM {} LIMIT {}".format(
                self._quote_identifier(table),
                int(limit),
            )
        return self.run(sql)

    # ------------------------------------------------------------------
    #  Cleanup
    # ------------------------------------------------------------------

    def close(self) -> None:
        try:
            self._scoped_session.remove()
            self._engine.dispose()
        except Exception:
            pass
