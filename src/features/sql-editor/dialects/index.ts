/**
 * Dialect registry — resolves a database type to its DialectDefinition.
 *
 * Resolution order:
 *   1. Exact match in OVERRIDES (db_type → specific dialect file)
 *   2. Family match in SQL_FAMILY (db_type → family default)
 *   3. ANSI SQL fallback (_base.ts)
 */
import type { DialectDefinition } from './types';
import { resolveFamily } from './families';
import { ansiDialect } from './_base';
import { mysqlDialect } from './mysql';
import { postgresqlDialect } from './postgresql';
import { clickhouseDialect } from './clickhouse';
import { sqliteDialect } from './sqlite';
import { oracleDialect } from './oracle';
import { mssqlDialect } from './mssql';
import { bigqueryDialect } from './bigquery';
import { snowflakeDialect } from './snowflake';

/** Family default dialects — loaded when a db_type belongs to a family. */
const FAMILY_DIALECTS: Record<string, DialectDefinition> = {
  mysql: mysqlDialect,
  postgresql: postgresqlDialect,
  clickhouse: clickhouseDialect,
  sqlite: sqliteDialect,
  oracle: oracleDialect,
  mssql: mssqlDialect,
  bigquery: bigqueryDialect,
  snowflake: snowflakeDialect
};

/** Explicit overrides — use when a db_type needs a specific dialect file
 *  that differs from its family default. */
const OVERRIDES: Record<string, DialectDefinition> = {
  /* Example:
   * 'clickhouse': clickhouseDialect,  // already covered by family
   */
};

/** Resolve a dialect for a database type. Never returns null — always falls back to ANSI. */
export function resolveDialect(dbType: string): DialectDefinition {
  const normalized = dbType.toLowerCase();

  // 1. Exact override
  if (OVERRIDES[normalized]) {
    return OVERRIDES[normalized];
  }

  // 2. Family match
  const family = resolveFamily(normalized);
  if (family && FAMILY_DIALECTS[family]) {
    return FAMILY_DIALECTS[family];
  }

  // 3. ANSI fallback
  return ansiDialect;
}

export type { DialectDefinition, DialectSuggestion, DataTypeInfo, SqlSnippet } from './types';
