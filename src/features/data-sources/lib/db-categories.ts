'use client';

/**
 * Gallery categories for the Data Sources page. The connector registry is
 * SQL-only (no message queues / document stores / cloud-vendor buckets),
 * so the categories follow what we can actually serve rather than copying
 * DataBuddy's taxonomy. The map is keyed by lowercase `db_type`; anything
 * the registry adds later falls back to `relational` and is flagged by
 * `db-categories.test.ts`, which asserts every currently known type is
 * mapped — update the map (not the fallback) when that test fails.
 */

export type DbCategory = 'relational' | 'olap' | 'search' | 'local';

export const DB_CATEGORIES: DbCategory[] = ['relational', 'olap', 'search', 'local'];

const CATEGORY_BY_TYPE: Record<string, DbCategory> = {
  // Relational systems of record.
  postgresql: 'relational',
  mysql: 'relational',
  mariadb: 'relational',
  mssql: 'relational',
  oracle: 'relational',
  tidb: 'relational',
  oceanbase: 'relational',
  cockroachdb: 'relational',
  timescaledb: 'relational',
  greenplum: 'relational',
  yugabytedb: 'relational',
  db2: 'relational',
  sap_hana: 'relational',
  firebird: 'relational',
  sybase: 'relational',
  singlestore: 'relational',
  // Analytical / warehouse engines.
  clickhouse: 'olap',
  snowflake: 'olap',
  bigquery: 'olap',
  redshift: 'olap',
  databricks: 'olap',
  trino: 'olap',
  presto: 'olap',
  hive: 'olap',
  spark: 'olap',
  starrocks: 'olap',
  doris: 'olap',
  druid: 'olap',
  pinot: 'olap',
  risingwave: 'olap',
  vertica: 'olap',
  teradata: 'olap',
  exasol: 'olap',
  monetdb: 'olap',
  cratedb: 'olap',
  // Full-text search.
  elasticsearch: 'search',
  opensearch: 'search',
  // File-embedded engines (query local files, no server).
  duckdb: 'local',
  sqlite: 'local'
};

export function dbCategoryOf(dbType: string): DbCategory {
  return CATEGORY_BY_TYPE[dbType.trim().toLowerCase()] ?? 'relational';
}

export interface GalleryFilter {
  category: DbCategory | 'all';
  query: string;
}

export interface GalleryType {
  name: string;
  label: string;
}

/** Category + text filter for the gallery grid. Pure for unit testing. */
export function filterGalleryTypes<T extends GalleryType>(types: T[], filter: GalleryFilter): T[] {
  const query = filter.query.trim().toLowerCase();
  return types.filter((type) => {
    if (filter.category !== 'all' && dbCategoryOf(type.name) !== filter.category) return false;
    if (!query) return true;
    return type.name.toLowerCase().includes(query) || type.label.toLowerCase().includes(query);
  });
}
