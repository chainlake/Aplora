"""All RDBMS connectors.

Each connector is 2–3 lines: a class with db_type + driver.
This pattern supports any database with a SQLAlchemy dialect.

Dialect reference: https://docs.sqlalchemy.org/en/20/dialects/
"""

from __future__ import annotations

from .rdbms import RDBMSConnector


# ── Open-source RDBMS ──


class MySQLConnector(RDBMSConnector):
    db_type: str = "mysql"
    driver: str = "mysql+pymysql"


class MariaDBConnector(RDBMSConnector):
    db_type: str = "mariadb"
    driver: str = "mysql+pymysql"


class PostgreSQLConnector(RDBMSConnector):
    db_type: str = "postgresql"
    driver: str = "postgresql+psycopg2"


class SQLiteConnector(RDBMSConnector):
    db_type: str = "sqlite"
    driver: str = "sqlite"


class DuckDBConnector(RDBMSConnector):
    db_type: str = "duckdb"
    driver: str = "duckdb"


# ── Commercial / Cloud RDBMS ──


class MSSQLConnector(RDBMSConnector):
    db_type: str = "mssql"
    driver: str = "mssql+pymssql"


class OracleConnector(RDBMSConnector):
    db_type: str = "oracle"
    driver: str = "oracle+oracledb"


class SnowflakeConnector(RDBMSConnector):
    db_type: str = "snowflake"
    driver: str = "snowflake"


class BigQueryConnector(RDBMSConnector):
    db_type: str = "bigquery"
    driver: str = "bigquery"


class RedshiftConnector(RDBMSConnector):
    db_type: str = "redshift"
    driver: str = "redshift+psycopg2"


class DatabricksConnector(RDBMSConnector):
    db_type: str = "databricks"
    driver: str = "databricks"


# ── Distributed / MPP ──


class PrestoConnector(RDBMSConnector):
    db_type: str = "presto"
    driver: str = "presto"


class TrinoConnector(RDBMSConnector):
    db_type: str = "trino"
    driver: str = "trino"


class HiveConnector(RDBMSConnector):
    db_type: str = "hive"
    driver: str = "hive"


class SparkConnector(RDBMSConnector):
    db_type: str = "spark"
    driver: str = "databricks"


class StarRocksConnector(RDBMSConnector):
    db_type: str = "starrocks"
    driver: str = "mysql+pymysql"


class DorisConnector(RDBMSConnector):
    db_type: str = "doris"
    driver: str = "mysql+pymysql"


class DruidConnector(RDBMSConnector):
    db_type: str = "druid"
    driver: str = "druid"


# ── PostgreSQL-compatible ──


class CockroachDBConnector(RDBMSConnector):
    db_type: str = "cockroachdb"
    driver: str = "cockroachdb+psycopg2"


class TimescaleDBConnector(RDBMSConnector):
    db_type: str = "timescaledb"
    driver: str = "postgresql+psycopg2"


class GreenplumConnector(RDBMSConnector):
    db_type: str = "greenplum"
    driver: str = "postgresql+psycopg2"


class YugabyteDBConnector(RDBMSConnector):
    db_type: str = "yugabytedb"
    driver: str = "postgresql+psycopg2"


class RisingWaveConnector(RDBMSConnector):
    db_type: str = "risingwave"
    driver: str = "postgresql+psycopg2"


# ── MySQL-compatible ──


class TiDBConnector(RDBMSConnector):
    db_type: str = "tidb"
    driver: str = "mysql+pymysql"


class OceanBaseConnector(RDBMSConnector):
    db_type: str = "oceanbase"
    driver: str = "mysql+ob"


class SingleStoreConnector(RDBMSConnector):
    db_type: str = "singlestore"
    driver: str = "mysql+pymysql"


# ── Enterprise / Niche ──


class DB2Connector(RDBMSConnector):
    db_type: str = "db2"
    driver: str = "db2+ibm_db"


class VerticaConnector(RDBMSConnector):
    db_type: str = "vertica"
    driver: str = "vertica+vertica_python"


class TeradataConnector(RDBMSConnector):
    db_type: str = "teradata"
    driver: str = "teradatasql"


class ExasolConnector(RDBMSConnector):
    db_type: str = "exasol"
    driver: str = "exa+pyexasol"


class SAPHanaConnector(RDBMSConnector):
    db_type: str = "sap_hana"
    driver: str = "hana+hdbcli"


class FirebirdConnector(RDBMSConnector):
    db_type: str = "firebird"
    driver: str = "firebird"


class SybaseConnector(RDBMSConnector):
    db_type: str = "sybase"
    driver: str = "sybase+pysybase"


class MonetDBConnector(RDBMSConnector):
    db_type: str = "monetdb"
    driver: str = "monetdb+pymonetdb"


class CrateDBConnector(RDBMSConnector):
    db_type: str = "cratedb"
    driver: str = "crate"


# ── Elasticsearch / OpenSearch (SQL interface via SQLAlchemy) ──


class ElasticsearchConnector(RDBMSConnector):
    db_type: str = "elasticsearch"
    driver: str = "elasticsearch+https"


class OpenSearchConnector(RDBMSConnector):
    db_type: str = "opensearch"
    driver: str = "opensearch"
