/**
 * D1-compatible database adapter backed by PostgreSQL (via postgres.js +
 * Cloudflare Hyperdrive).
 *
 * The rest of the codebase calls `env.DB.prepare(...).bind(...).first()/all()/run()`
 * and `env.DB.batch(...)` exactly as it did with Cloudflare D1. This adapter
 * reimplements that surface on top of `postgres.js` so all 414 call sites keep
 * working unchanged.
 *
 * Responsibilities / quirks handled here:
 *   1. `?` positional placeholders → postgres.js `$1, $2, ...`.
 *   2. SQLite-only `INSERT OR IGNORE` → `INSERT ... ON CONFLICT DO NOTHING`.
 *   3. PostgreSQL folds unquoted column aliases to lowercase (`AS providerType`
 *      becomes `providertype`). The application reads the original camelCase
 *      keys, so each result row's keys are restored to the case used in the
 *      SQL `AS` clause.
 *   4. `COUNT(*)` / `SUM(int)` return PostgreSQL `int8`, which postgres.js
 *      hands back as a string. Convert to number so `count` arithmetic and
 *      JSON payloads keep working.
 *   5. Bind params are normalised: JS `boolean` → 1/0 (columns are INTEGER),
 *      `undefined` → null, `ArrayBuffer` → Uint8Array.
 *   6. `.first()` returns `null` on no match (the app tests `if (!row)`).
 *   7. `.run()` meta exposes `changes` (Postgres affected-rows count), which
 *      several permission/scope code paths read (`meta.changes === 0`).
 *   8. `.batch()` is a transaction (matching D1's transactional batch),
 *      executed on the transaction-scoped client so all statements participate.
 */

import postgres from 'postgres';

type Sql = ReturnType<typeof postgres>;

/** Shape of a single statement result, mirroring the D1 result the app reads. */
export interface D1Result<T = unknown> {
  results: T[];
  success: boolean;
  meta: {
    duration: number;
    rows_read: number;
    rows_written: number;
    /** Postgres affected-rows count; mirrors D1's `meta.changes`. */
    changes: number;
    last_row_id?: number;
  };
}

/** The `prepare(...).bind(...).first/all/run()` statement surface the app uses. */
export interface PreparedLike {
  bind(...values: unknown[]): PreparedLike;
  first<T = unknown>(): Promise<T | null>;
  all<T = unknown>(): Promise<D1Result<T>>;
  run<T = unknown>(): Promise<D1Result<T>>;
}

/** The database surface the app uses (replace `D1Database` with this). */
export interface D1LikeDatabase {
  prepare(query: string): PreparedLike;
  batch<T = unknown>(statements: PreparedLike[]): Promise<D1Result<T>[]>;
}

// ---------------------------------------------------------------------------
// Query rewriting
// ---------------------------------------------------------------------------

/** Convert D1 `?` positional placeholders to Postgres `$1, $2, ...`. */
function toPgPlaceholders(query: string): string {
  let i = 0;
  return query.replace(/\?/g, () => `$${++i}`);
}

/**
 * SQLite-only upsert keyword. The only occurrence in this codebase is
 * `INSERT OR IGNORE INTO dashboard_chart_assets ... VALUES (?, ?, ?, ?)`.
 * Postgres equivalent: `INSERT INTO ... ON CONFLICT DO NOTHING`.
 */
function rewriteInsertOrIgnore(query: string): string {
  if (!/\bINSERT\s+OR\s+IGNORE\s+INTO\b/i.test(query)) return query;
  const base = query.replace(/\bINSERT\s+OR\s+IGNORE\s+INTO\b/i, 'INSERT INTO');
  // ON CONFLICT DO NOTHING must be the final clause; these are single
  // statements, so appending after any trailing semicolon is safe.
  return base.replace(/;\s*$/, '') + ' ON CONFLICT DO NOTHING';
}

/**
 * PostgreSQL lowercases unquoted identifiers, so `SELECT x AS providerType`
 * returns a column named `providertype`. Collect every `AS <alias>` so result
 * keys can be restored to the case the application reads.
 */
function buildAliasCaseMap(query: string): Map<string, string> {
  const map = new Map<string, string>();
  const re = /\bAS\s+([A-Za-z_][A-Za-z0-9_]*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(query)) !== null) {
    const alias = m[1];
    const lower = alias.toLowerCase();
    // Only aliases that differ from their folded form need restoring.
    if (lower !== alias && !map.has(lower)) map.set(lower, alias);
  }
  return map;
}

/** Rename result-row keys from folded (lowercase) back to `AS`-clause case. */
function restoreAliasCase<T>(row: T, aliasCase: Map<string, string>): T {
  if (aliasCase.size === 0 || row === null || typeof row !== 'object') return row;
  let out: Record<string, unknown> | null = null;
  const src = row as Record<string, unknown>;
  for (const key of Object.keys(src)) {
    const target = aliasCase.get(key.toLowerCase());
    if (target && target !== key) {
      if (!out) out = { ...src };
      out[target] = src[key];
      delete out[key];
    }
  }
  return (out ?? src) as T;
}

// ---------------------------------------------------------------------------
// Bind parameter normalisation
// ---------------------------------------------------------------------------

// PostgreSQL cannot infer the type of a bare `NULL` parameter in an ambiguous
// context (`(? IS NULL OR project_id = ?)`), failing with 42P18. The codebase
// uses exactly that pattern (src/api/agent.ts), so nulls are bound with an
// explicit TEXT OID. Declaring the type never changes the value (NULL stays
// NULL), and nulls inserted into non-text columns still cast cleanly.
const NULL_TEXT = 25; // Postgres TEXT type OID

function normalizeParam(value: unknown, sql: Sql): unknown {
  // Schema stores booleans as INTEGER 0/1; don't let PG see a real `true`.
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value === undefined) return null;
  if (value === null) return sql.typed(null, NULL_TEXT);
  // String parameters also need an explicit TEXT OID so PostgreSQL does not
  // fail with 42P18 when the parameter appears only in `$n IS NULL` context
  // (e.g. the optional-filter pattern `($4 IS NULL OR project_id = $4)`).
  // Sending OID 25 tells the parser the type upfront; PostgreSQL will
  // coerce TEXT → UUID / timestamp / etc. via its implicit cast rules.
  if (typeof value === 'string') return sql.typed(value, NULL_TEXT);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return value;
}

// ---------------------------------------------------------------------------
// Prepared statement
// ---------------------------------------------------------------------------

class PgPreparedStatement implements PreparedLike {
  private params: unknown[] = [];

  constructor(
    private readonly sql: Sql,
    private readonly query: string,
    private readonly aliasCase: Map<string, string>
  ) {}

  bind(...values: unknown[]): PreparedLike {
    this.params = values.map((value) => normalizeParam(value, this.sql));
    return this;
  }

  /**
   * Run against a given client (`this.sql`, or the transaction-scoped one from
   * `batch`). Not part of the PreparedLike interface; `batch` reaches it via
   * the concrete class to keep statements inside the transaction.
   */
  async execute<T>(client: Sql): Promise<D1Result<T>> {
    const startedAt = Date.now();
    // `sql.unsafe` with a non-empty params array uses the extended query
    // protocol with `$n` placeholders; with zero params it uses the simple
    // protocol, which is fine since there is nothing to bind.
    const rows = await client.unsafe(this.query, this.params as never[]);
    const duration = Date.now() - startedAt;
    const results = rows.map((row) => restoreAliasCase(row as T, this.aliasCase));
    const changes = typeof rows.count === 'number' ? rows.count : rows.length;
    return {
      results,
      success: true,
      meta: { duration, rows_read: results.length, rows_written: changes, changes },
    };
  }

  async first<T = unknown>(): Promise<T | null> {
    const result = await this.execute<T>(this.sql);
    return result.results[0] ?? null;
  }

  all<T = unknown>(): Promise<D1Result<T>> {
    return this.execute<T>(this.sql);
  }

  run<T = unknown>(): Promise<D1Result<T>> {
    return this.execute<T>(this.sql);
  }
}

// ---------------------------------------------------------------------------
// Database adapter
// ---------------------------------------------------------------------------

export class PgD1Adapter implements D1LikeDatabase {
  constructor(private readonly sql: Sql) {}

  prepare(query: string): PreparedLike {
    const rewritten = rewriteInsertOrIgnore(query);
    // Placeholders are converted once here; the alias map is derived from the
    // original (un-rewritten) query text.
    const sqlText = toPgPlaceholders(rewritten);
    const aliasCase = buildAliasCaseMap(rewritten);
    return new PgPreparedStatement(this.sql, sqlText, aliasCase);
  }

  async batch<T = unknown>(statements: PreparedLike[]): Promise<D1Result<T>[]> {
    // D1's `.batch()` is atomic; postgres.js `sql.begin()` runs the callback
    // in a transaction. Statements must execute on the transaction-scoped
    // client (first arg of the callback) or they would run outside the tx.
    return this.sql.begin(async (tx) => {
      const out: D1Result<T>[] = [];
      for (const statement of statements) {
        const prepared = statement as PgPreparedStatement;
        out.push(await prepared.execute<T>(tx as unknown as Sql));
      }
      return out;
    });
  }
}

/**
 * Build the postgres.js client used by the adapter.
 *
 * `int8` (PostgreSQL bigint, e.g. `COUNT(*)` / `SUM(int)`) is otherwise handed
 * back as a string by postgres.js; we parse it back to a number. `numeric`
 * (e.g. `SUM(real)`) is handled the same way for consistency.
 *
 * TLS: no explicit `ssl` option is set on purpose. Hyperdrive's generated
 * connection string carries `?sslmode=disable` (the Worker → Hyperdrive hop
 * stays inside Cloudflare's network; miniflare's local emulation does the same
 * and terminates TLS to the real database itself). postgres.js honours the URL
 * `sslmode`, so plaintext is used against Hyperdrive in both local dev and
 * production. A direct Postgres URL (e.g. the `CHAINLAKE_DB_URL` dev
 * fallback, or scripts) must carry `?sslmode=require` to get TLS.
 */
/**
 * Builds the in-cluster Postgres connection URL from the same split env
 * vars server.ts's containerized gateway already reads (DATABASE_HOST/
 * PORT/NAME/USER from the plain ConfigMap, CHAINLAKE_DB_PASSWORD from the
 * Secret) -- one implementation, not two, so scripts/apply-pg-schema.ts
 * (used both by hand and by the compose `migrate` service) can share the
 * exact same split vars as the main container
 * without needing a separate CHAINLAKE_PG_URL secret maintained in
 * lockstep with the split vars.
 */
export function buildDatabaseUrlFromEnv(): string {
  const host = process.env.DATABASE_HOST ?? 'postgres';
  const port = process.env.DATABASE_PORT ?? '5432';
  const database = process.env.DATABASE_NAME ?? 'chainlake';
  const user = process.env.DATABASE_USER ?? 'chainlake';
  const password = process.env.CHAINLAKE_DB_PASSWORD;
  if (!password) throw new Error('Missing required environment variable: CHAINLAKE_DB_PASSWORD');
  return `postgres://${user}:${encodeURIComponent(password)}@${host}:${port}/${database}`;
}

/**
 * Direct (non-pooled) connection string, for the ONE thing a transaction
 * pooler can't do: `LISTEN`. A transaction-pooled connection gets handed a
 * different backend connection every transaction, so a `LISTEN` registered
 * on it is not reliably still attached to whatever backend connection
 * actually receives a later `NOTIFY`. This bypasses any pooler entirely
 * and talks to Postgres directly (same host/port as the pooled connection
 * unless DATABASE_DIRECT_HOST/_PORT override them).
 *
 * Same credentials/database as the pooled connection -- this is the
 * exact same Postgres instance, just reached without the pooler in the
 * way. Used for exactly one thing: the dedicated LISTEN connection in
 * server.ts (see notifications/stream-registry.ts). Never used for
 * ordinary queries -- those still go through the pooled `env.DB`.
 */
export function buildDirectDatabaseUrlFromEnv(): string {
  const host = process.env.DATABASE_DIRECT_HOST ?? process.env.DATABASE_HOST ?? 'postgres';
  const port = process.env.DATABASE_DIRECT_PORT ?? process.env.DATABASE_PORT ?? '5432';
  const database = process.env.DATABASE_NAME ?? 'chainlake';
  const user = process.env.DATABASE_USER ?? 'chainlake';
  const password = process.env.CHAINLAKE_DB_PASSWORD;
  if (!password) throw new Error('Missing required environment variable: CHAINLAKE_DB_PASSWORD');
  return `postgres://${user}:${encodeURIComponent(password)}@${host}:${port}/${database}`;
}

export function createPostgresClient(
  connectionString: string,
  options?: { max?: number }
): Sql {
  return postgres(connectionString, {
    max: options?.max ?? 5,
    connect_timeout: 10,
    transform: {
      column: { to: (column) => column },
      value: {
        from: (value, column) =>
          typeof value === 'string' && (column.type === 20 || column.type === 1700)
            ? Number(value)
            : value,
      },
    },
  });
}
