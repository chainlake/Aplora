"""Connector registry and type definitions.

Inspired by DB-GPT's auto_register_resource pattern, but simplified
to a plain dict registry.  All RDBMS connectors share the same
parameter schema (host/port/user/password/database) with
database-specific defaults.
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional, Type

from .base import BaseConnector
from .conn_clickhouse import ClickHouseConnector
from .conn_pinot import PinotConnector

# All RDBMS connectors in one import; individual driver import errors
# are deferred until a connector is actually used.
from . import conn_all as _c  # noqa: E402


# ──────────────────────────────────────────────────────────────
#  RDBMS parameter defaults
#    db_type → (label, default_port, default_user, default_database)
# ──────────────────────────────────────────────────────────────

_RDBMS_DEFAULTS: Dict[str, tuple] = {
    # Open-source
    "mysql":            ("MySQL", 3306, "root", ""),
    "mariadb":          ("MariaDB", 3306, "root", ""),
    "postgresql":       ("PostgreSQL", 5432, "postgres", "postgres"),
    "sqlite":           ("SQLite", None, None, None),   # file-path, not host/port
    "duckdb":           ("DuckDB", None, None, None),
    # Commercial / Cloud
    "mssql":            ("SQL Server", 1433, "sa", ""),
    "oracle":           ("Oracle", 1521, "system", ""),
    "snowflake":        ("Snowflake", None, None, None),
    "bigquery":         ("BigQuery", None, None, None),
    "redshift":         ("Redshift", 5439, "awsuser", "dev"),
    "databricks":       ("Databricks", 443, "token", "default"),
    # MPP / Distributed
    "presto":           ("Presto", 8080, "", ""),
    "trino":            ("Trino", 8080, "", ""),
    "hive":             ("Hive", 10000, "", ""),
    "spark":            ("Spark SQL", 10000, "", ""),
    "starrocks":        ("StarRocks", 9030, "root", ""),
    "doris":            ("Doris", 9030, "root", ""),
    "druid":            ("Druid", 8888, "", ""),
    # PostgreSQL-compatible
    "cockroachdb":      ("CockroachDB", 26257, "root", "defaultdb"),
    "timescaledb":      ("TimescaleDB", 5432, "postgres", "postgres"),
    "greenplum":        ("Greenplum", 5432, "gpadmin", ""),
    "yugabytedb":       ("YugabyteDB", 5433, "yugabyte", "yugabyte"),
    "risingwave":       ("RisingWave", 4566, "root", "dev"),
    # MySQL-compatible
    "tidb":             ("TiDB", 4000, "root", "test"),
    "oceanbase":        ("OceanBase", 2881, "root", "test"),
    "singlestore":      ("SingleStore", 3306, "root", ""),
    # Enterprise / Niche
    "db2":              ("IBM Db2", 50000, "db2inst1", ""),
    "vertica":          ("Vertica", 5433, "dbadmin", ""),
    "teradata":         ("Teradata", 1025, "dbc", ""),
    "exasol":           ("Exasol", 8563, "sys", ""),
    "sap_hana":         ("SAP HANA", 30015, "SYSTEM", ""),
    "firebird":         ("Firebird", 3050, "sysdba", ""),
    "sybase":           ("Sybase", 5000, "sa", ""),
    "monetdb":          ("MonetDB", 50000, "monetdb", "monetdb"),
    "cratedb":          ("CrateDB", 5432, "crate", ""),
    # NoSQL (SQL interface)
    "elasticsearch":    ("Elasticsearch", 9200, "", ""),
    "opensearch":       ("OpenSearch", 9200, "", ""),
}


def _rdbms_params(
    port_default: Optional[int],
    user_default: str,
    database_default: str,
) -> List[Dict[str, Any]]:
    """Build the standard RDBMS parameter schema."""
    params: List[Dict[str, Any]] = []
    if port_default is not None:
        params += [
            {"name": "host", "type": "string", "label": "Host",
             "required": True, "default": "127.0.0.1"},
            {"name": "port", "type": "int", "label": "Port",
             "required": True, "default": port_default},
            {"name": "user", "type": "string", "label": "Username",
             "required": True, "default": user_default},
            {"name": "password", "type": "string", "label": "Password",
             "required": True, "default": "", "tags": ["privacy"]},
            {"name": "database", "type": "string", "label": "Database",
             "required": True, "default": database_default},
        ]
    else:
        # File-based or credential-based (SQLite, BigQuery, Snowflake)
        params += [
            {"name": "path", "type": "string", "label": "Path / URI",
             "required": True, "default": "",
             "description": "File path for SQLite/DuckDB, or connection URI"},
        ]
    return params


# ──────────────────────────────────────────────────────────────
#  Schema lookup
# ──────────────────────────────────────────────────────────────


def _build_param_schemas() -> Dict[str, List[Dict[str, Any]]]:
    schemas: Dict[str, List[Dict[str, Any]]] = {}
    for name, (label, port, user, db) in _RDBMS_DEFAULTS.items():
        schemas[name] = _rdbms_params(port, user or "", db or "")

    # ClickHouse (native driver, not SQLAlchemy)
    schemas["clickhouse"] = [
        {"name": "host", "type": "string", "label": "Host",
         "required": True, "default": "127.0.0.1"},
        {"name": "port", "type": "int", "label": "Port",
         "required": True, "default": 8123},
        {"name": "user", "type": "string", "label": "Username",
         "required": True, "default": "default"},
        {"name": "password", "type": "string", "label": "Password",
         "required": True, "default": "", "tags": ["privacy"]},
        {"name": "database", "type": "string", "label": "Database",
         "required": True, "default": "default"},
    ]

    # Pinot -- genuinely two endpoints, unlike every other connector here.
    # Broker runs queries; Controller is a separate REST API for table/schema
    # metadata. See conn_pinot.py's module docstring for why.
    schemas["pinot"] = [
        {"name": "host", "type": "string", "label": "Broker host",
         "required": True, "default": "127.0.0.1",
         "description": "Runs queries"},
        {"name": "port", "type": "int", "label": "Broker port",
         "required": True, "default": 8099},
        {"name": "controller_host", "type": "string", "label": "Controller host",
         "required": True, "default": "127.0.0.1",
         "description": "Table/schema metadata -- a separate service from the broker"},
        {"name": "controller_port", "type": "int", "label": "Controller port",
         "required": True, "default": 9000},
        {"name": "user", "type": "string", "label": "Username",
         "required": False, "default": ""},
        {"name": "password", "type": "string", "label": "Password",
         "required": False, "default": "", "tags": ["privacy"]},
        {"name": "database", "type": "string", "label": "Database",
         "required": False, "default": "",
         "description": "Only used by Pinot's logical multi-tenant database feature -- leave blank for a classic single-tenant cluster"},
    ]
    return schemas


PARAM_SCHEMA = _build_param_schemas()


# ──────────────────────────────────────────────────────────────
#  Connector lookup — maps db_type → class reference
# ──────────────────────────────────────────────────────────────

_CONNECTOR_CLASSES: Dict[str, Type[BaseConnector]] = {
    "mysql":        _c.MySQLConnector,
    "mariadb":      _c.MariaDBConnector,
    "postgresql":   _c.PostgreSQLConnector,
    "sqlite":       _c.SQLiteConnector,
    "duckdb":       _c.DuckDBConnector,
    "mssql":        _c.MSSQLConnector,
    "oracle":       _c.OracleConnector,
    "snowflake":    _c.SnowflakeConnector,
    "bigquery":     _c.BigQueryConnector,
    "redshift":     _c.RedshiftConnector,
    "databricks":   _c.DatabricksConnector,
    "presto":       _c.PrestoConnector,
    "trino":        _c.TrinoConnector,
    "hive":         _c.HiveConnector,
    "spark":        _c.SparkConnector,
    "starrocks":    _c.StarRocksConnector,
    "doris":        _c.DorisConnector,
    "druid":        _c.DruidConnector,
    "cockroachdb":  _c.CockroachDBConnector,
    "timescaledb":  _c.TimescaleDBConnector,
    "greenplum":    _c.GreenplumConnector,
    "yugabytedb":   _c.YugabyteDBConnector,
    "risingwave":   _c.RisingWaveConnector,
    "tidb":         _c.TiDBConnector,
    "oceanbase":    _c.OceanBaseConnector,
    "singlestore":  _c.SingleStoreConnector,
    "db2":          _c.DB2Connector,
    "vertica":      _c.VerticaConnector,
    "teradata":     _c.TeradataConnector,
    "exasol":       _c.ExasolConnector,
    "sap_hana":     _c.SAPHanaConnector,
    "firebird":     _c.FirebirdConnector,
    "sybase":       _c.SybaseConnector,
    "monetdb":      _c.MonetDBConnector,
    "cratedb":      _c.CrateDBConnector,
    "elasticsearch": _c.ElasticsearchConnector,
    "opensearch":   _c.OpenSearchConnector,
    "clickhouse":   ClickHouseConnector,
    "pinot":        PinotConnector,
}

# Only expose connectors whose drivers are actually importable
_AVAILABLE: Dict[str, Type[BaseConnector]] = {}
_IMPORT_ERRORS: Dict[str, str] = {}
for _name, _cls in _CONNECTOR_CLASSES.items():
    try:
        cls_instance = _cls
        _AVAILABLE[_name] = _cls
    except Exception as _e:
        _IMPORT_ERRORS[_name] = str(_e)


# ──────────────────────────────────────────────────────────────
#  Registry
# ──────────────────────────────────────────────────────────────


class ConnectorRegistry:
    """Registry mapping db_type strings to connector classes."""

    def __init__(self):
        self._connectors = dict(_AVAILABLE)

    def get_types(self) -> List[Dict[str, Any]]:
        """Return all supported connector types with their parameter schemas.

        This is the data that feeds the Console's ConfigurableForm UI.
        """
        types: List[Dict[str, Any]] = []
        for name in sorted(self._connectors.keys()):
            label, _port, _user, _db = _RDBMS_DEFAULTS.get(
                name, (name.capitalize(), None, "", "")
            )
            types.append({
                "name": name,
                "label": label,
                "parameters": PARAM_SCHEMA.get(name, [
                    {"name": "uri", "type": "string",
                     "label": "Connection URI", "required": True},
                ]),
                "supports_schemas": name in (
                    "postgresql", "mssql", "greenplum", "cockroachdb",
                    "timescaledb", "yugabytedb", "risingwave", "redshift",
                ),
                "import_error": _IMPORT_ERRORS.get(name),
            })
        return types

    def get_connector(self, db_type: str) -> Type[BaseConnector]:
        """Look up a connector class by type name."""
        cls = self._connectors.get(db_type)
        if cls is None:
            err = _IMPORT_ERRORS.get(db_type, "")
            hint = f" (driver missing: {err})" if err else ""
            supported = ", ".join(sorted(self._connectors.keys()))
            raise ValueError(
                f"Unsupported db_type: '{db_type}'{hint}. "
                f"Available: {supported}"
            )
        return cls


_registry: Optional[ConnectorRegistry] = None


def get_registry() -> ConnectorRegistry:
    global _registry
    if _registry is None:
        _registry = ConnectorRegistry()
    return _registry
