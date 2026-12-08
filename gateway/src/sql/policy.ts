export function readOnlySql(value: unknown, maxRows: number, alias = 'chainlake_query'): string {
  const sql = typeof value === 'string' ? value.trim().replace(/;\s*$/, '') : '';
  if (!/^(SELECT|WITH)\b/i.test(sql) || sql.includes(';')) throw new Error('Only one SELECT or WITH query is allowed.');
  return `SELECT * FROM (${sql}) AS ${alias} LIMIT ${maxRows}`;
}

// A plain table reference: up to three dot-separated identifiers, each a valid
// SQL identifier (optionally quoted with " or `). Anything that is not this
// shape is treated as a SQL expression. Shared so both base_table validation
// (src/api/semantic-models.ts) and metric SQL generation (src/api/metrics.ts)
// classify base_table the same way — a plain table goes straight into FROM,
// while a SELECT/WITH expression must be wrapped in parentheses.
export const PLAIN_TABLE_REF = /^("[^"]+"|`[^`]+`|[\w]+)(\.("[^"]+"|`[^`]+`|[\w]+)){0,2}$/;

export function isPlainTableRef(value: string): boolean {
  return PLAIN_TABLE_REF.test(value.trim());
}

/**
 * Guardrails for whitelist-generated metric SQL. Unlike free-form ad-hoc
 * queries, every identifier in a metric query comes from the model's declared
 * dimension whitelist and every value travels as a bound parameter — so a
 * wider scan/time budget is safe. Covers the metric-query endpoint default
 * (`handleMetricQuery`), chart create/refresh and dashboard variable apply
 * (`runMetricExecution`), and therefore the agent's `render_query_metric`.
 */
export const METRIC_QUERY_TIMEOUT_SECONDS = 60;
export const METRIC_QUERY_MAX_BYTES = 5_368_709_120; // 5 GiB

/** Adds ClickHouse execution guardrails after the read-only statement has been validated. */
export function governedReadOnlySql(
  value: unknown,
  maxRows: number,
  alias: string,
  timeoutSeconds = 30,
  maxBytes = 1_073_741_824,
  dialect?: string
): string {
  const sql = readOnlySql(value, maxRows, alias);
  return governSql(sql, timeoutSeconds, maxBytes, dialect);
}

/**
 * Append ClickHouse `SETTINGS` execution governance to an already-validated
 * read-only statement. Other dialects have no inline equivalent, so their SQL
 * is returned unchanged (pass the connection's `db_type` as `dialect`).
 */
export function governSql(
  sql: string,
  timeoutSeconds = 30,
  maxBytes = 1_073_741_824,
  dialect?: string
): string {
  if (dialect && dialect !== 'clickhouse') return sql;
  const timeout = Math.max(1, Math.min(300, Math.floor(timeoutSeconds)));
  const bytes = Math.max(1_048_576, Math.floor(maxBytes));
  return `${sql} SETTINGS max_execution_time = ${timeout}, max_bytes_to_read = ${bytes}`;
}

export function boundedRows(value: unknown, fallback: number, maximum: number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Math.min(Math.max(Math.floor(Number.isFinite(parsed) ? parsed : fallback), 1), maximum);
}
