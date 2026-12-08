/** SQL dialect rules injected into the Agent system prompt to guide SQL generation. */

export interface SqlDialectRules {
  quoting: string;
  limitClause: string;
  stringConcat: string;
  commonFunctions: string;
  notes: string;
}

const SQL_DIALECT_RULES: Record<string, SqlDialectRules> = {
  clickhouse: {
    quoting: 'Use backticks for identifiers: `database`.`table`',
    limitClause: 'LIMIT N, OFFSET N',
    stringConcat: 'concat() or || operator',
    commonFunctions: 'toString(), toDate(), toDateTime(), formatReadableSize(), arrayJoin(), quantile(), uniqExact(), any(), sumIf(), countIf(), toStartOfDay()',
    notes: 'Use FINAL only on tables whose ENGINE (from get_table_schema) is ReplacingMergeTree, CollapsingMergeTree, VersionedCollapsingMergeTree, or AggregatingMergeTree — check the engine first. Plain MergeTree does not need FINAL and may reject it; do not add FINAL by default. PREWHERE before WHERE when possible. Use Array(T) for arrays. Do NOT quote: String, UInt64, Float64, Date, DateTime types.',
  },
  postgresql: {
    quoting: 'Use double-quotes for identifiers: "schema"."table"',
    limitClause: 'LIMIT N OFFSET N',
    stringConcat: '|| operator or concat()',
    commonFunctions: 'COALESCE(), DATE_TRUNC(), TO_CHAR(), EXTRACT(), AGE(), GENERATE_SERIES(), STRING_AGG(), ARRAY_AGG(), ILIKE, SIMILAR TO',
    notes: 'Use ILIKE for case-insensitive LIKE. NULLS FIRST/LAST in ORDER BY. VARCHAR, NUMERIC, TIMESTAMPTZ types. Use :: for type casting.',
  },
  mysql: {
    quoting: 'Use backticks for identifiers: `database`.`table`',
    limitClause: 'LIMIT N OFFSET N',
    stringConcat: 'CONCAT() or CONCAT_WS()',
    commonFunctions: 'IFNULL(), NULLIF(), DATE_FORMAT(), DATEDIFF(), GROUP_CONCAT(), FIND_IN_SET(), IF(), GREATEST(), LEAST()',
    notes: 'Use REGEXP for regex matching. VARCHAR, INT, DECIMAL(P,S) types. CURDATE(), NOW() for current time.',
  },
  sqlite: {
    quoting: 'Use double-quotes or backticks for identifiers',
    limitClause: 'LIMIT N OFFSET N',
    stringConcat: '|| operator',
    commonFunctions: 'COALESCE(), IFNULL(), NULLIF(), TYPEOF(), SUBSTR(), REPLACE(), LENGTH(), ROUND(), RANDOM()',
    notes: 'Very minimal SQL dialect. No stored procedures. No GRANT/REVOKE. date(), time(), datetime(), strftime() for date handling. Type affinity system (not strict typing).',
  },
  mssql: {
    quoting: 'Use square brackets for identifiers: [schema].[table]',
    limitClause: 'SELECT TOP N ... or OFFSET N ROWS FETCH NEXT N ROWS ONLY',
    stringConcat: '+ operator or CONCAT()',
    commonFunctions: 'ISNULL(), COALESCE(), GETDATE(), DATEADD(), DATEDIFF(), FORMAT(), STRING_AGG(), ROW_NUMBER() OVER(...)',
    notes: 'Use TOP N instead of LIMIT for simple cases. NVARCHAR, DATETIME2 types. No USING clause in JOINS — always use ON.',
  },
  oracle: {
    quoting: 'Use double-quotes for identifiers: "schema"."table"',
    limitClause: 'WHERE ROWNUM <= N (legacy) or OFFSET N ROWS FETCH NEXT N ROWS ONLY (12c+)',
    stringConcat: '|| operator or CONCAT()',
    commonFunctions: 'NVL(), NVL2(), DECODE(), TO_CHAR(), TO_DATE(), TO_NUMBER(), SYSDATE, SYSTIMESTAMP, LISTAGG(), RANK() OVER(...)',
    notes: 'No AS keyword for table aliases. VARCHAR2 instead of VARCHAR. Use DUAL for single-row queries. MINUS instead of EXCEPT.',
  },
  bigquery: {
    quoting: 'Use backticks for identifiers: `project`.`dataset`.`table`',
    limitClause: 'LIMIT N',
    stringConcat: 'CONCAT() or || operator',
    commonFunctions: 'FORMAT_TIMESTAMP(), PARSE_TIMESTAMP(), STRING_AGG(), ARRAY_AGG(), SAFE_CAST(), SAFE_DIVIDE(), GENERATE_ARRAY()',
    notes: 'No indexes or constraints in DDL. Use STRUCT and ARRAY types. Fully-qualified names: project.dataset.table. Use CREATE OR REPLACE TABLE.',
  },
  snowflake: {
    quoting: 'Use double-quotes for identifiers: "database"."schema"."table"',
    limitClause: 'LIMIT N',
    stringConcat: 'CONCAT() or || operator',
    commonFunctions: 'IFF(), TRY_CAST(), TRY_TO_NUMBER(), FLATTEN(), PARSE_JSON(), OBJECT_KEYS(), ARRAY_SIZE(), DATEADD(), DATEDIFF(), LISTAGG()',
    notes: 'Use VARIANT, OBJECT, ARRAY for semi-structured data. Three-part names: database.schema.table. SAMPLE (N) for random sampling. QUALIFY for window function filtering.',
  },
  ansi: {
    quoting: 'Use double-quotes for identifiers if needed',
    limitClause: 'LIMIT N',
    stringConcat: 'CONCAT() if available, else || operator',
    commonFunctions: 'COALESCE(), NULLIF(), CAST(), COUNT(), SUM(), AVG(), MIN(), MAX(), UPPER(), LOWER(), TRIM(), SUBSTRING(), NOW() or CURRENT_TIMESTAMP',
    notes: 'Write standard ANSI SQL where possible. Avoid vendor-specific syntax unless you are certain about the database type. Prefer JOIN ... ON over comma joins.',
  },
} as const;

/** Map database types to SQL dialect families. */
const FAMILY_MAP: Record<string, string> = {
  // PostgreSQL family
  postgresql: 'postgresql', cockroachdb: 'postgresql', greenplum: 'postgresql',
  timescaledb: 'postgresql', yugabytedb: 'postgresql', risingwave: 'postgresql',
  redshift: 'postgresql', vertica: 'postgresql', gaussdb: 'postgresql',
  opengauss: 'postgresql', kingbase: 'postgresql',
  // MySQL family
  mysql: 'mysql', mariadb: 'mysql', tidb: 'mysql', oceanbase: 'mysql',
  doris: 'mysql', starrocks: 'mysql', singlestore: 'mysql',
  hive: 'mysql', spark: 'mysql', presto: 'mysql', trino: 'mysql',
  // Independent
  clickhouse: 'clickhouse',
  sqlite: 'sqlite', duckdb: 'sqlite',
  mssql: 'mssql', sybase: 'mssql', azuresql: 'mssql',
  oracle: 'oracle', dm: 'oracle', oscar: 'oracle',
  bigquery: 'bigquery',
  snowflake: 'snowflake',
};

/** Resolve SQL dialect rules for a database type. Falls back to ANSI SQL. */
export function resolveDialectRules(dbType: string): SqlDialectRules {
  const normalized = dbType.toLowerCase();
  const family = FAMILY_MAP[normalized];
  if (family && SQL_DIALECT_RULES[family]) return SQL_DIALECT_RULES[family];
  if (SQL_DIALECT_RULES[normalized]) return SQL_DIALECT_RULES[normalized];
  return SQL_DIALECT_RULES.ansi;
}

/** Build a system-friendly dialect instruction block. */
export function buildDialectSection(dbType: string): string {
  const rules = resolveDialectRules(dbType);
  return `SQL Dialect: You are querying a ${dbType} database.
Follow these syntax rules:
1. ${rules.quoting}
2. Row limiting: ${rules.limitClause}
3. String operations: ${rules.stringConcat}
4. Common functions: ${rules.commonFunctions}
5. ${rules.notes}

Write all SQL following these rules. When unsure about a specific function, prefer standard ANSI SQL. Do NOT use functions or syntax from other database engines (e.g., no ClickHouse functions in PostgreSQL queries).`;
}
