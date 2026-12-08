import { queryConnector } from '../connectors/connector';
import { referencesOnlyAllowed } from '../agents/service';
import type { Env, Identity } from '../types';
import { uploadOwnerOrgIds } from './upload-scope';

/**
 * Plan 011 (uploads as Explorer tables): shared catalog + SQL rewrite +
 * execution for the synthetic `__uploads__` connection. Used by the
 * explorer metadata/query branches (`src/api/explorer.ts`, `src/api/query.ts`).
 *
 * Tables are `agent_uploads` rows (per-user: org_id + user_id, kind=table,
 * unexpired, slugged). SQL never touches raw S3 paths: every table-name
 * occurrence of a caller-owned slug is rewritten to the matching DuckDB
 * reader (`read_csv_auto('s3://...key.csv')` for raw CSV objects,
 * `read_parquet('s3://...derived...')` for derived Parquet), then the rewritten statement goes
 * through the UNCHANGED `queryConnector` → connector duckdb path (the
 * connector runs preamble + query on one session, so no cross-request
 * session sharing is needed).
 */

export const UPLOADS_CONNECTION_ID = '__uploads__';
export const UPLOADS_CONNECTION_NAME = 'Files';
/** Newest-N cap so one request never builds a giant rewrite map. */
export const UPLOADS_MAX_TABLES = 100;

export interface UploadsTableColumn {
  name: string;
  type: string;
}

export interface UploadsTableEntry {
  /** Explorer-facing table name: `<slug>` or `<slug>__<sheet>`. */
  table: string;
  slug: string;
  /** Sheet display name, or null for single-sheet files. */
  sheet: string | null;
  /** Original upload filename (display only). */
  fileName: string;
  columns: UploadsTableColumn[];
  rowCount: number | null;
  /** s3:// URI backing this table (derived parquet, or raw key for CSV). */
  s3Uri: string;
  /** Physical format of the queried object: derived keys are always
   *  parquet; raw keys follow the object (extension, then upload MIME). */
  format: 'csv' | 'parquet';
}

export interface UploadsCatalog {
  tables: UploadsTableEntry[];
  byName: Map<string, UploadsTableEntry>;
  /** Every s3/http URI the caller's SQL may reference (for validation). */
  allowUris: Set<string>;
}

interface UploadsRow {
  table_slug: string;
  name: string;
  mime: string | null;
  storage_key: string;
  schema_json: string | null;
  expires_at: string;
  is_ephemeral: number | null;
}

function bucketFor(env: Env): string {
  return env.MINIO_BUCKET || 'chainlake-agent-files';
}

function s3UriFor(env: Env, key: string): string {
  return `s3://${bucketFor(env)}/${key}`;
}

function parseSheets(schemaJson: string | null): Array<{
  name: string;
  columns: unknown;
  rowCount: unknown;
  derivedKey: unknown;
}> {
  try {
    const parsed: unknown = JSON.parse(schemaJson ?? 'null');
    if (!parsed || typeof parsed !== 'object') return [];
    const sheets = (parsed as { sheets?: unknown }).sheets;
    if (!Array.isArray(sheets)) return [];
    const out: Array<{ name: string; columns: unknown; rowCount: unknown; derivedKey: unknown }> = [];
    for (const s of sheets) {
      if (!s || typeof s !== 'object') continue;
      const r = s as Record<string, unknown>;
      if (typeof r.name !== 'string' || !r.name) continue;
      out.push({ name: r.name, columns: r.columns, rowCount: r.rowCount, derivedKey: r.derivedKey });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Physical format of the object a catalog entry actually queries.
 * Precedence: a derived key is always Parquet (only Parquet is ever
 * materialized there); otherwise the raw object's extension wins; the
 * upload MIME is the last resort; unknown defaults to Parquet to preserve
 * the historical rewrite behavior.
 */
function physicalFormat(derivedKey: string | null, storageKey: string, mime: string | null): 'csv' | 'parquet' {
  if (derivedKey) return 'parquet';
  const key = storageKey.toLowerCase();
  if (key.endsWith('.csv')) return 'csv';
  if (key.endsWith('.parquet')) return 'parquet';
  const bare = (mime ?? '').split(';')[0].trim().toLowerCase();
  if (bare === 'text/csv') return 'csv';
  if (bare === 'application/parquet' || bare === 'application/x-parquet') return 'parquet';
  return 'parquet';
}

/** DuckDB table function for one catalog entry. */
function readerFor(format: 'csv' | 'parquet', uri: string): string {
  return format === 'csv' ? `read_csv_auto('${uri}')` : `read_parquet('${uri}')`;
}

function sanitizeSheetSegment(name: string): string {
  // Mirrors connector _sanitize_sheet (parse.py): keep case, map every
  // non-[A-Za-z0-9] run to '_'. Table names must be single tokens so the
  // SQL rewriter can match them — display names (spaces, CJK) stay in
  // `sheet` for UI only.
  return name.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'sheet';
}

/** Display sheet name for a stored entry (single source for table suffixes). */
function sheetSegment(sheetName: string, derivedKey: string | null): string {
  if (derivedKey) {
    const base = derivedKey.split('/').pop() ?? '';
    const stem = base.endsWith('.parquet') ? base.slice(0, -'.parquet'.length) : base;
    if (stem) return stem;
  }
  return sanitizeSheetSegment(sheetName);
}

function toColumns(value: unknown): UploadsTableColumn[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((c) => {
      if (typeof c === 'string') return { name: c, type: 'String' };
      if (c && typeof c === 'object') {
        const r = c as Record<string, unknown>;
        if (typeof r.name === 'string') return { name: r.name, type: typeof r.type === 'string' ? r.type : 'String' };
      }
      return null;
    })
    .filter((c): c is UploadsTableColumn => c !== null);
}

/** Load the caller's upload tables (newest first, capped). Never throws for bad rows. */
export async function loadUploadsCatalog(env: Env, ctx: Identity): Promise<UploadsCatalog> {
  const orgs = uploadOwnerOrgIds(ctx);
  const rows = await env.DB.prepare(
    'SELECT table_slug, name, mime, storage_key, schema_json, expires_at, is_ephemeral FROM agent_uploads WHERE org_id IN (?, ?) AND user_id = ? AND kind = ? AND is_ephemeral = 0 AND table_slug IS NOT NULL ORDER BY created_at DESC LIMIT ?'
  )
    .bind(orgs[0], orgs[1], ctx.sub, 'table', UPLOADS_MAX_TABLES)
    .all<UploadsRow>();
  const now = Date.now();
  const tables: UploadsTableEntry[] = [];
  for (const row of rows.results) {
    if (!row.table_slug) continue;
    try {
      // Saved tables never expire; the guard only filters ephemeral rows
      // (which never reach this catalog anyway).
      if ((row.is_ephemeral ?? 0) !== 0 && Number.isFinite(Date.parse(row.expires_at)) && Date.parse(row.expires_at) <= now) continue;
    } catch {
      continue;
    }
    const sheets = parseSheets(row.schema_json);
    if (!sheets.length) continue;
    if (sheets.length === 1) {
      const sheet = sheets[0]!;
      const derivedKey = typeof sheet.derivedKey === 'string' && sheet.derivedKey ? sheet.derivedKey : null;
      tables.push({
        table: row.table_slug,
        slug: row.table_slug,
        sheet: null,
        fileName: row.name,
        columns: toColumns(sheet.columns),
        rowCount: typeof sheet.rowCount === 'number' ? sheet.rowCount : null,
        s3Uri: s3UriFor(env, derivedKey ?? row.storage_key),
        format: physicalFormat(derivedKey, row.storage_key, row.mime)
      });
    } else {
      for (const sheet of sheets) {
        if (typeof sheet.name !== 'string' || !sheet.name) continue;
        const derivedKey = typeof sheet.derivedKey === 'string' && sheet.derivedKey ? sheet.derivedKey : null;
        const segment = sheetSegment(
          sheet.name,
          derivedKey
        );
        tables.push({
          table: `${row.table_slug}__${segment}`,
          slug: row.table_slug,
          sheet: sheet.name,
          fileName: row.name,
          columns: toColumns(sheet.columns),
          rowCount: typeof sheet.rowCount === 'number' ? sheet.rowCount : null,
          s3Uri: s3UriFor(env, derivedKey ?? row.storage_key),
          format: physicalFormat(derivedKey, row.storage_key, row.mime)
        });
      }
    }
  }
  const byName = new Map(tables.map((t) => [t.table.toLowerCase(), t]));
  const endpoint = (env.MINIO_ENDPOINT || '').trim().replace(/\/+$/, '');
  const allowUris = new Set<string>();
  for (const t of tables) {
    allowUris.add(t.s3Uri);
    if (endpoint) {
      try {
        const url = new URL(endpoint);
        allowUris.add(`${url.protocol}//${url.host}/${bucketFor(env)}/${t.s3Uri.replace(/^s3:\/\/[^/]+\//, '')}`);
      } catch {
        // Malformed endpoint — s3:// form still enforced.
      }
    }
  }
  return { tables, byName, allowUris };
}

/**
 * Rewrite table-name occurrences of caller-owned slugs to the matching
 * DuckDB table function (`read_csv_auto('<s3-uri>')` for raw CSV objects,
 * `read_parquet('<s3-uri>')` otherwise). Rules (reviewer-prototyped, do not simplify):
 * single-quoted literals are skipped (`''`-escaped); double-quoted `"..."`
 * are IDENTIFIERS, not literals; names match case-insensitively
 * longest-first on `[A-Za-z0-9_]` word boundaries; occurrences followed by
 * optional-whitespace + `.` (qualified `slug.col`) are left for DuckDB to
 * error on (v1 limitation). The pseudo-database qualifier is accepted too:
 * `files.<table>` is the canonical qualified form (matches the Files tree
 * and the fixed `files` pseudo-schema); `uploads.<table>` stays as a
 * deprecated alias (quoted variants included) so saved queries, dashboards
 * and agent-generated SQL written before the rename keep executing.
 * A bare `uploads` never matches (unknown-table error names the tables
 * instead).
 */
export function rewriteUploadsSql(sql: string, catalog: UploadsCatalog): string {
  interface Form {
    match: string;
    uri: string;
    format: 'csv' | 'parquet';
  }
  const forms: Form[] = [];
  for (const t of catalog.tables) {
    forms.push({ match: t.table.toLowerCase(), uri: t.s3Uri, format: t.format });
    for (const prefix of ['files', '"files"', 'uploads', '"uploads"']) {
      forms.push({ match: `${prefix}.${t.table.toLowerCase()}`, uri: t.s3Uri, format: t.format });
      forms.push({ match: `${prefix}."${t.table.toLowerCase()}"`, uri: t.s3Uri, format: t.format });
    }
  }
  forms.sort((a, b) => b.match.length - a.match.length);
  if (!forms.length) return sql;
  const bare = new Map<string, Form>();
  for (const t of catalog.tables) bare.set(t.table.toLowerCase(), { match: t.table.toLowerCase(), uri: t.s3Uri, format: t.format });
  const litSpans: Array<[number, number]> = [];
  const litRe = /'(?:''|[^'])*'/g;
  let lm: RegExpExecArray | null;
  while ((lm = litRe.exec(sql)) !== null) litSpans.push([lm.index, lm.index + lm[0].length]);
  const inLiteral = (pos: number): [number, number] | null => {
    for (const s of litSpans) if (pos >= s[0] && pos < s[1]) return s;
    return null;
  };
  const isWord = (c: string | undefined): boolean => !!c && /[A-Za-z0-9_]/.test(c);
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const lit = inLiteral(i);
    if (lit) {
      out += sql.slice(i, lit[1]);
      i = lit[1];
      continue;
    }
    if (sql[i] === '"') {
      // Quoted two-part form `"files"."<table>"` (or the deprecated
      // `"uploads".*` alias): try the quoted-prefix forms before falling
      // back to a lone identifier.
      const quotedHit = forms.find(
        (form) =>
          form.match.startsWith('"') &&
          sql.slice(i, i + form.match.length).toLowerCase() === form.match &&
          !isWord(sql[i - 1]) &&
          !isWord(sql[i + form.match.length]) &&
          !/^\s*\./.test(sql.slice(i + form.match.length))
      );
      if (quotedHit) {
        out += readerFor(quotedHit.format, quotedHit.uri);
        i += quotedHit.match.length;
        continue;
      }
      const end = sql.indexOf('"', i + 1);
      if (end > i) {
        const inner = sql.slice(i + 1, end).toLowerCase();
        const hit = bare.get(inner);
        const rest = sql.slice(end + 1);
        if (hit && !/^\s*\./.test(rest)) {
          out += readerFor(hit.format, hit.uri);
          i = end + 1;
          continue;
        }
      }
      out += sql[i];
      i++;
      continue;
    }
    let hit: Form | null = null;
    for (const form of forms) {
      const match = form.match;
      if (sql.slice(i, i + match.length).toLowerCase() !== match) continue;
      // A bare name after a dot belongs to a qualified ref
      // (`otherdb.plan`, `uploads.plan` handled by its prefixed form
      // first since forms sort longest-first) — leave it alone.
      if (!match.includes('.') && sql[i - 1] === '.') continue;
      if (isWord(sql[i - 1]) || isWord(sql[i + match.length])) continue;
      if (/^\s*\./.test(sql.slice(i + match.length))) break;
      hit = form;
      break;
    }
    if (hit) {
      out += readerFor(hit.format, hit.uri);
      i += hit.match.length;
    } else {
      out += sql[i];
      i++;
    }
  }
  return out;
}

/**
 * Plan 011: "Files" prompt paragraph. Lists the caller's upload tables
 * with plain-SQL names + columns so the model queries them via
 * `run_select_query` with dataConnectionId "__uploads__" (or the
 * Explorer). Empty string when the caller has no tables (no prompt bloat).
 */
export async function buildUploadsPromptSection(env: Env, ctx: Identity): Promise<string> {
  const catalog = await loadUploadsCatalog(env, ctx);
  if (!catalog.tables.length) return '';
  const lines = catalog.tables.slice(0, 20).map((t) => {
    const cols = t.columns.map((c) => c.name).join(', ');
    const rows = t.rowCount === null ? 'unknown rows' : `${t.rowCount} rows`;
    return `- "files.${t.table}" (${t.fileName}, ${rows}${cols ? `; columns: ${cols}` : ''})`;
  });
  return [
    '## Files (your uploaded spreadsheet/CSV tables)',
    'These tables live in the "Files" source (dataConnectionId "__uploads__"). Query them with plain SQL table names via run_select_query, e.g. SELECT * FROM files.remote_job_application LIMIT 200 (`uploads.` works too, as a deprecated alias). Multi-sheet files appear as <file>__<Sheet> tables. Always SELECT with LIMIT 200 unless the user asks for a full export; a render_dashboard chart section with { query: { sql } } charts them like any other source.',
    'Dashboards over uploads MUST use { query: { sql } } sections (server-executed) — never paste rows from earlier query results, earlier turns, or other files into section data; pasted rows are how documents get mixed. One dashboard covers ONE file/table unless the user explicitly asked to combine; name the source file in each section title when ambiguous. Tables with generic column_1..N names (multi-row spreadsheet headers) need a sample-verified column map: inspect actual values first, state which column is which, and exclude header/total rows (e.g. a "全国" total row) from every aggregation.',
    'No table fits? A table-less SELECT runs directly on the DuckDB engine with no tables behind it — e.g. SELECT * FROM (VALUES (\'a\', 1), (\'b\', 2)) AS t(name, amount). Use this to query or chart small hand-built datasets (numbers extracted from a document, inline constants). Only SELECT/WITH, single statement, no file readers.',
    ...lines
  ].join('\n');
}

export interface UploadsQueryOk {
  ok: true;
  columns: string[];
  columnTypes: string[];
  rows: unknown[][];
  rowCount: number;
}

export interface UploadsQueryError {
  ok: false;
  message: string;
  status: 400 | 404 | 410 | 500 | 502;
}

/**
 * True when a statement is a table-less computed query that is safe to run
 * on the uploads DuckDB engine with no catalog table behind it — e.g.
 * `SELECT * FROM (VALUES (1, 'a'), (2, 'b')) AS t(id, name)`. This is what
 * lets the agent chart small hand-built datasets (numbers extracted from a
 * document, inline constants) with no live data source and no upload table.
 *
 * Safety: the statement must start with SELECT/WITH and contain no
 * semicolons (single statement, mirroring readOnlySql), no storage URIs
 * (checked separately), no file-reader functions, and no table references
 * except locally-defined names (CTEs, subquery aliases). File reads can only
 * enter through the catalog rewrite below, which only ever emits URIs for
 * the caller's own upload tables — a raw `read_parquet('/…')` in user SQL
 * can only target the connector container's local filesystem. String
 * literals and comments are scrubbed before matching so data values like
 * `'read_csv_auto'` don't false-positive (quoted identifiers are checked
 * separately before stripping).
 */
export function isTablelessSafeSelect(sql: string): boolean {
  const scrubbed = sql
    .trim()
    .replace(/;\s*$/, '')
    .replace(/'(?:''|[^'])*'/g, ' ')
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ');
  const noQuoted = scrubbed.replace(/"(?:""|[^"])*"/g, ' ');
  if (!/^(SELECT|WITH)\b/i.test(scrubbed)) return false;
  if (scrubbed.includes(';')) return false;
  if (/\bread_[a-z0-9_]+\b/i.test(scrubbed)) return false;
  if (/\b(parquet_scan|csv_scan|json_scan)\b/i.test(scrubbed)) return false;
  // A FROM/JOIN naming anything — bare (`FROM nope`) or quoted
  // (`FROM "my table"`, checked before quote-stripping) — means the query
  // expects a table behind it: typo guidance, not the table-less path.
  // `FROM (` (subqueries, VALUES) is computed, not a table reference, and
  // neither are names defined locally: CTEs (`WITH x AS (`) and subquery
  // aliases (`AS t(`), so `WITH x AS (...) SELECT n FROM x` still passes.
  // (Double-quoted identifiers are stripped from `scrubbed` above, hence
  // the separate `noQuoted` pass for the quoted form.)
  if (/\b(FROM|JOIN)\s+"/i.test(scrubbed)) return false;
  const local = new Set<string>();
  for (const pattern of [/([A-Za-z_][\w$]*)\s+AS\s*\(/gi, /\bAS\s+([A-Za-z_][\w$]*)\s*\(/gi]) {
    for (const match of scrubbed.matchAll(pattern)) local.add(match[1]!.toLowerCase());
  }
  for (const match of noQuoted.matchAll(/\b(?:FROM|JOIN)\s+([A-Za-z_][\w$]*)/gi)) {
    if (!local.has(match[1]!.toLowerCase())) return false;
  }
  return true;
}

/**
 * Run SQL against the caller's upload tables. Returns connector-shaped
 * rows for the caller to adapt (NDJSON in query.ts, sample shape in
 * explorer.ts). Errors are values, never thrown (except DB outages, which
 * propagate like every other handler's).
 */
export async function runUploadsQuery(
  env: Env,
  ctx: Identity,
  sql: string,
  opts?: { maxRows?: number }
): Promise<UploadsQueryOk | UploadsQueryError> {
  if (!env.MINIO_ENDPOINT || !env.MINIO_BUCKET || !env.MINIO_ACCESS_KEY || !env.MINIO_SECRET_KEY) {
    return { ok: false, message: 'File storage is not configured.', status: 500 };
  }
  const catalog = await loadUploadsCatalog(env, ctx);
  if (!catalog.tables.length) {
    // No tables at all: only table-less computed queries can run (they
    // need no catalog, no rewrite, no allowlist).
    if (!/s3:\/\/|https?:\/\//i.test(sql) && isTablelessSafeSelect(sql)) {
      return executeUploadsSql(env, sql, opts);
    }
    return { ok: false, message: 'No upload tables found. Upload a CSV or spreadsheet first.', status: 404 };
  }
  const rewritten = rewriteUploadsSql(sql, catalog);
  const changed = rewritten !== sql;
  const hasStorageRef = /s3:\/\/|https?:\/\//i.test(sql);
  if ((!changed && !hasStorageRef) || (!changed && hasStorageRef && !referencesOnlyAllowed(sql, catalog.allowUris))) {
    // No known table referenced. Before reporting it, allow table-less
    // computed queries (VALUES/CTE constants with no table behind them) —
    // they matched nothing precisely because there is nothing to match.
    if (!hasStorageRef && isTablelessSafeSelect(sql)) {
      return executeUploadsSql(env, sql, opts);
    }
    // No known table referenced: distinguish a typo'd table name (no
    // storage refs at all → name the available tables) from an
    // out-of-scope storage reference (→ the allowlist message).
    if (!hasStorageRef) {
      const available = catalog.tables.map((t) => t.table).join(', ');
      return { ok: false, message: `Unknown table. Available upload tables: ${available}.`, status: 400 };
    }
  }
  if (!referencesOnlyAllowed(rewritten, catalog.allowUris)) {
    return {
      ok: false,
      message: `SQL must read only your own upload tables (${catalog.tables.map((t) => t.table).join(', ')}) — no other storage references are allowed.`,
      status: 400
    };
  }
  return executeUploadsSql(env, rewritten, opts);
}

/**
 * Execute (possibly rewritten) SQL on the uploads DuckDB engine and adapt
 * the connector response. Shared by the table-backed path (rewritten SQL
 * with allowlisted Parquet URIs) and the table-less path (raw user SQL,
 * pre-validated by isTablelessSafeSelect).
 */
async function executeUploadsSql(
  env: Env,
  sql: string,
  opts?: { maxRows?: number }
): Promise<UploadsQueryOk | UploadsQueryError> {
  let result: { data?: Record<string, unknown>[]; meta?: { name: string; type: string }[]; rows?: number };
  try {
    const res = await queryConnector(
      env,
      {
        id: '__uploads__',
        db_type: 'duckdb',
        config: {
          s3_endpoint: env.MINIO_ENDPOINT,
          s3_access_key: env.MINIO_ACCESS_KEY,
          s3_secret_key: env.MINIO_SECRET_KEY
        }
      },
      sql
    );
    result = res as unknown as typeof result;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'File query failed.';
    return { ok: false, message, status: 502 };
  }
  // queryConnector already adapts the connector response: meta carries
  // [{name, type}], data carries record rows.
  const columns = Array.isArray(result.meta) ? result.meta.map((m) => String(m.name)) : [];
  const columnTypes = Array.isArray(result.meta)
    ? result.meta.map((m) => (typeof m.type === 'string' ? m.type : 'String'))
    : columns.map(() => 'String');
  const records = Array.isArray(result.data) ? result.data : [];
  const allRows = records.map((record) => columns.map((c) => record[c] ?? null));
  const maxRows = opts?.maxRows ?? 200;
  const rows = allRows.slice(0, maxRows);
  return {
    ok: true,
    columns,
    columnTypes,
    rows,
    rowCount: typeof result.rows === 'number' ? result.rows : allRows.length
  };
}
