/**
 * SQL identifier quoting per connection dialect.
 *
 * There was no shared quoting helper (highlight/autocomplete never emit
 * SQL), so sidebar-generated starter queries used to hand-concatenate
 * names — breaking on leading digits, spaces, mixed case and reserved
 * words. Quote conservatively: anything outside safe-lowercase,
 * anything starting with a digit, anything with uppercase (unquoted
 * identifiers fold or mismatch case-sensitively depending on engine),
 * and anything on the dialect's keyword list.
 */

export type QuoteStyle = 'double' | 'backtick' | 'bracket';

const BACKTICK_FAMILIES = new Set(['mysql', 'bigquery', 'spark', 'databricks']);

export function quoteStyleFor(dbType: string | null | undefined): QuoteStyle {
  const normalized = (dbType ?? '').trim().toLowerCase();
  if (BACKTICK_FAMILIES.has(normalized)) return 'backtick';
  if (normalized === 'mssql' || normalized === 'sqlserver') return 'bracket';
  return 'double';
}

function wrap(name: string, style: QuoteStyle): string {
  if (style === 'backtick') return `\`${name.replace(/`/g, '``')}\``;
  if (style === 'bracket') return `[${name.replace(/\]/g, ']]')}]`;
  return `"${name.replace(/"/g, '""')}"`;
}

/**
 * Quote one identifier when needed, else return it verbatim.
 * `keywords` is the dialect's uppercase keyword list (may be empty —
 * then only the shape rules apply).
 */
export function quoteIdentifier(
  name: string,
  dbType: string | null | undefined,
  keywords: string[] = []
): string {
  if (!name) return name;
  const needsShape = !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
  const needsCase = name !== name.toLowerCase();
  const needsKeyword = keywords.some((keyword) => keyword.toUpperCase() === name.toUpperCase());
  if (!needsShape && !needsCase && !needsKeyword) return name;
  return wrap(name, quoteStyleFor(dbType));
}

/** `db[.schema].table` with per-part quoting for sidebar starter queries. */
export function qualifiedTableName(
  parts: { database?: string | null; schema?: string | null; table: string },
  dbType: string | null | undefined,
  keywords: string[] = []
): string {
  const out: string[] = [];
  if (parts.database) out.push(quoteIdentifier(parts.database, dbType, keywords));
  if (parts.schema) out.push(quoteIdentifier(parts.schema, dbType, keywords));
  out.push(quoteIdentifier(parts.table, dbType, keywords));
  return out.join('.');
}
