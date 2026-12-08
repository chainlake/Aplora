/**
 * SQL dialect family mapping.
 *
 * Maps database types to their SQL syntax family.
 * Families group databases with similar SQL dialects so that
 * autocomplete and syntax highlighting work correctly out of the box
 * without needing per-database definition files.
 *
 * To add a new database type, add it to the appropriate family below.
 * If the database has a truly unique SQL syntax, create a dedicated
 * dialect file and add it to the OVERRIDES map in index.ts instead.
 */

export const SQL_FAMILY: Record<string, string[]> = {
  mysql: [
    'mysql',
    'mariadb',
    'tidb',
    'oceanbase',
    'doris',
    'starrocks',
    'singlestore',
    'hive',
    'spark',
    'presto',
    'trino'
  ],
  postgresql: [
    'postgresql',
    'cockroachdb',
    'greenplum',
    'timescaledb',
    'yugabytedb',
    'risingwave',
    'redshift',
    'vertica',
    'gaussdb',
    'opengauss',
    'kingbase'
  ],
  clickhouse: ['clickhouse'],
  pinot: ['pinot'],
  sqlite: ['sqlite', 'duckdb'],
  oracle: ['oracle', 'dm', 'oscar'],
  mssql: ['mssql', 'sybase', 'azuresql'],
  bigquery: ['bigquery'],
  snowflake: ['snowflake']
} as const;

/** Resolve a database type to its SQL dialect family. */
export function resolveFamily(dbType: string): string | undefined {
  const normalized = dbType.toLowerCase();
  for (const [family, members] of Object.entries(SQL_FAMILY)) {
    if (members.includes(normalized)) {
      return family;
    }
  }
  return undefined;
}
