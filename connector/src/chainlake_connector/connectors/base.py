"""Base connector abstraction.

Stripped down from DB-GPT's dbgpt.datasource.base.BaseConnector.
"""

from __future__ import annotations

from abc import ABC, abstractmethod
from typing import Any, Dict, Iterable, List, Optional, Tuple, TypeVar

C = TypeVar("C", bound="BaseConnector")


class BaseConnector(ABC):
    """Minimal connector interface.

    Each concrete database connector implements this interface
    to provide a uniform way to test connections and run queries.
    """

    db_type: str = "__abstract__"

    @classmethod
    @abstractmethod
    def from_config(cls, config: Dict[str, Any]) -> BaseConnector:
        """Create a connector from a flat config dict.

        Args:
            config: Dict with keys like host, port, user, password, database.

        Returns:
            A new connector instance.
        """

    @abstractmethod
    def run(
        self, sql: str, fetch: str = "all", params: Optional[List[Any]] = None
    ) -> Tuple[List[str], List[str], List[Tuple[Any, ...]], Dict[str, int]]:
        """Execute a read-only SQL query.

        Args:
            sql: SQL statement to execute. Bind values use the gateway's
                positional ``?`` placeholder convention.
            fetch: 'all' for all rows, 'one' for a single row.
            params: Optional ordered bind-parameter values forwarded by the
                gateway, one per ``?`` placeholder in ``sql`` (positional order).
                Each concrete connector maps ``?`` to its driver-specific syntax:
                ClickHouse uses named ``{pN:Type}`` parameters, SQLAlchemy-based
                connectors use ``:pN`` named params. ``None`` / empty means the
                statement carries no parameters. Passing values here (rather than
                concatenating them into ``sql``) is what keeps user input from
                becoming executable SQL.

        Returns:
            Tuple of (column_names, column_types, rows, stats).
        """

    def get_table_names(self) -> List[str]:
        """Get all table names in the current database."""
        raise NotImplementedError

    def get_columns(self, table_name: str) -> List[Dict[str, Any]]:
        """Get column metadata for a table.

        Returns:
            List of dicts with keys: name, type, nullable, default, comment.
        """
        raise NotImplementedError

    def get_table_engine(self, table_name: str) -> str:
        """Return the table ENGINE if the connector models engine metadata.

        Defaults to ``''`` for connectors that don't report an engine concept
        (e.g. generic RDBMS). ClickHouse overrides this to read
        ``system.tables``. Returns ``''`` when unknown.
        """
        return ""

    def get_databases(self) -> List[str]:
        """Get all database names."""
        raise NotImplementedError

    def get_function_names(self) -> List[Dict[str, Any]]:
        """Get available SQL function names with descriptions.

        Returns:
            List of dicts with keys: name, description, is_aggregate.
        """
        raise NotImplementedError

    def get_schemas(self) -> List[str]:
        """Get all schema names (for databases that support schemas).

        Returns empty list for database types without schemas.
        """
        return []

    # ------------------------------------------------------------------
    #  Explorer metadata (dialect-aware lazy tree / details / preview)
    # ------------------------------------------------------------------

    def get_tree(self) -> List[Dict[str, Any]]:
        """Return the top-level explorer tree: databases the user can browse.

        Each entry is ``{"name": ..., "has_schemas": bool}``. ``has_schemas``
        tells the console whether expanding a database reveals a schema level
        (PostgreSQL) or tables directly (ClickHouse, MySQL, SQLite, ...).
        Connectors that cannot introspect return an empty list.
        """
        return []

    def get_tables(self, schema: str = "") -> List[Dict[str, Any]]:
        """Typed tables of the connected database.

        Returns ``[{"name", "type": "table"|"view"}]``. ``schema`` is used by
        dialects that group tables under schemas (PostgreSQL); other dialects
        ignore it.
        """
        return []

    def get_database_details(self) -> Dict[str, Any]:
        """Return stats for the connected database.

        May return a partial dict; unknown fields are omitted. Common keys:
        ``engine``, ``table_count``, ``total_bytes``.
        """
        return {}

    def get_table_details(self, schema: str, table: str) -> Dict[str, Any]:
        """Return column + engine + comment + row/size stats for one table.

        May return a partial dict. Common keys: ``columns`` (list of
        ``{name, type, nullable, default, comment}``), ``engine``,
        ``comment``, ``total_rows``, ``total_bytes``.
        """
        return {}

    def get_table_preview(
        self, schema: str, table: str, limit: int = 10
    ) -> Tuple[List[str], List[str], List[Tuple[Any, ...]], Dict[str, int]]:
        """Sample rows from one table using dialect-correct identifier quoting.

        Returns the same ``(column_names, column_types, rows, stats)`` shape
        as ``run()``.
        """
        return [], [], [], {}

    def ping(self) -> bool:
        """Test connectivity. Returns True on success."""
        raise NotImplementedError

    def close(self) -> None:
        """Release resources."""

    def __enter__(self) -> BaseConnector:
        return self

    def __exit__(self, *args: Any) -> None:
        self.close()
