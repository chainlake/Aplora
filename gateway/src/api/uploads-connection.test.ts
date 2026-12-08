// Tests for the synthetic uploads connection (plan 011): enumeration,
// metadata branches, SQL rewrite shapes, validation, and the NDJSON query
// path. Uses bun:sqlite as a D1 stand-in (same harness shape as
// agent-stream.test.ts). Connector + parse calls are mocked via
// globalThis.fetch; no network, no MinIO.

import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { handleExplorer } from './explorer';
import { executeExplorerQuery } from './query';
import { runUploadsAgentTool } from '../agents/tools';
import { executeExplorerQuery } from './query';
import {
  isTablelessSafeSelect,
  loadUploadsCatalog,
  rewriteUploadsSql,
  runUploadsQuery
} from './uploads-query';
import type { Env, Identity } from '../types';

const DDL = `
CREATE TABLE IF NOT EXISTS data_connections (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  name TEXT NOT NULL,
  db_type TEXT NOT NULL,
  config_json TEXT NOT NULL DEFAULT '{}',
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS resource_permissions (
  id TEXT PRIMARY KEY,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  owner_user_id TEXT,
  scope TEXT NOT NULL,
  shared_with_users TEXT NOT NULL DEFAULT '[]',
  promoted_by TEXT,
  promoted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_uploads (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  mime TEXT NOT NULL DEFAULT 'application/octet-stream',
  size_bytes INTEGER NOT NULL DEFAULT 0,
  storage_key TEXT NOT NULL,
  table_slug TEXT,
  kind TEXT NOT NULL DEFAULT 'other',
  status TEXT NOT NULL DEFAULT 'ready',
  schema_json TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'api',
  is_ephemeral INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT,
  digest_json TEXT,
  digest_status TEXT DEFAULT 'pending',
  digest_updated_at TEXT,
  digest_attempts INTEGER NOT NULL DEFAULT 0,
  digest_next_retry_at TEXT,
  tags TEXT NOT NULL DEFAULT '[]',
  visibility TEXT NOT NULL DEFAULT 'organization'
);
CREATE TABLE IF NOT EXISTS queries (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  sql_text TEXT NOT NULL,
  params_json TEXT,
  source TEXT NOT NULL,
  session_id TEXT,
  executed_by TEXT NOT NULL,
  database_name TEXT,
  table_refs_json TEXT,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  finished_at TEXT,
  row_count INTEGER,
  duration_ms INTEGER,
  bytes_scanned INTEGER,
  result_schema_json TEXT,
  result_sample_json TEXT,
  error_message TEXT
);
`;

function buildD1(sqlite: Database) {
  function prepare(sql: string) {
    function makeBound(args: unknown[]) {
      return {
        async first<T>(): Promise<T | null> {
          const stmt = sqlite.prepare(sql);
          const row = stmt.get(...(args as never[]));
          return (row ?? null) as T | null;
        },
        async all<T>(): Promise<{ results: T[] }> {
          const stmt = sqlite.prepare(sql);
          const rows = stmt.all(...(args as never[]));
          return { results: rows as T[] };
        },
        async run(): Promise<{ meta: { changes: number } }> {
          const stmt = sqlite.prepare(sql);
          const result = stmt.run(...(args as never[]));
          return { meta: { changes: result.changes } };
        }
      };
    }
    return {
      bind(...args: unknown[]) {
        return makeBound(args);
      },
      first: <T>() => makeBound([]).first<T>(),
      all: <T>() => makeBound([]).all<T>(),
      run: () => makeBound([]).run()
    };
  }
  return {
    async batch(): Promise<void> {},
    prepare
  } as unknown as D1Database;
}

let sqlite: Database;
let env: Env;

function makeIdentity(overrides: Partial<Identity> = {}): Identity {
  // No organizationId → the MFA guard returns null immediately.
  return {
    sub: overrides.sub ?? 'u-owner',
    orgId: overrides.orgId ?? 'org-1',
    organizationId: overrides.organizationId,
    organizationRole: overrides.organizationRole ?? 'org:member',
    platformRole: overrides.platformRole ?? 'user',
    exp: overrides.exp ?? Math.floor(Date.now() / 1000) + 60
  } as Identity;
}

const FUTURE = new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString();
const PAST = new Date(Date.now() - 1000).toISOString();

function seedUpload(row: {
  id: string;
  name: string;
  kind?: string;
  mime?: string;
  storageKey: string;
  slug?: string | null;
  schemaJson?: string | null;
  expiresAt?: string;
  userId?: string;
  orgId?: string;
  ephemeral?: boolean;
}): void {
  sqlite
    .prepare(
      'INSERT INTO agent_uploads (id, org_id, user_id, name, mime, size_bytes, storage_key, table_slug, kind, status, schema_json, expires_at, created_at, is_ephemeral) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
    .run(
      row.id,
      row.orgId ?? 'org-1',
      row.userId ?? 'u-owner',
      row.name,
      row.mime ?? 'application/octet-stream',
      100,
      row.storageKey,
      row.slug === undefined ? null : row.slug,
      row.kind ?? 'table',
      'ready',
      row.schemaJson ?? null,
      row.expiresAt ?? FUTURE,
      new Date().toISOString(),
      row.ephemeral ? 1 : 0
    );
}

function xlsxSchema(sheets: Array<{ name: string; derivedKey?: string | null; columns?: string[]; rowCount?: number }>): string {
  return JSON.stringify({
    sheets: sheets.map((s, i) => ({
      name: s.name,
      columns: (s.columns ?? ['a']).map((c) => ({ name: c, type: 'String' })),
      rowCount: s.rowCount ?? 7,
      previewRows: [['x']],
      derivedKey: s.derivedKey === undefined ? `derived/org-1/t${i}/${s.name}.parquet` : s.derivedKey
    }))
  });
}

function explorerRequest(path: string, connectionId?: string): { request: Request; url: URL } {
  const url = new URL(`http://x${path}${connectionId ? `?connectionId=${connectionId}` : ''}`);
  return { request: new Request(url.toString()), url };
}

beforeEach(() => {
  sqlite = new Database(':memory:');
  for (const stmt of DDL.split(';').map((s) => s.trim()).filter(Boolean)) sqlite.exec(stmt);
  env = {
    DB: buildD1(sqlite),
    MINIO_ENDPOINT: 'http://minio:9000',
    MINIO_BUCKET: 'test-bucket',
    MINIO_ACCESS_KEY: 'test-key',
    MINIO_SECRET_KEY: 'test-secret'
  } as unknown as Env;
});

afterEach(() => {
  sqlite.close();
});

describe('uploads connection enumeration', () => {
  beforeEach(() => {
    seedUpload({ id: 'f-seed', name: 'seed.csv', storageKey: 'k/seed.csv', slug: 'seed', schemaJson: xlsxSchema([{ name: 'x' }]) });
  });

  test('databases echo the synthetic connection', async () => {
    const { request, url } = explorerRequest('/api/explorer/databases', '__uploads__');
    const res = await handleExplorer(env, makeIdentity(), request, url.pathname, url);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; data: { connection: { id: string }; databases: { name: string }[] } };
    expect(body.data.connection.id).toBe('__uploads__');
    expect(body.data.databases).toEqual([{ name: 'files', has_schemas: false }]);
  });

  test('unknown connection id still 403s', async () => {
    const { request, url } = explorerRequest('/api/explorer/databases', 'nope');
    const res = await handleExplorer(env, makeIdentity(), request, url.pathname, url);
    expect(res.status).toBe(403);
  });

  test('schemas are empty', async () => {
    const { request, url } = explorerRequest('/api/explorer/databases/uploads/schemas', '__uploads__');
    const res = await handleExplorer(env, makeIdentity(), request, url.pathname, url);
    const body = (await res.json()) as { success: boolean; data: unknown[] };
    expect(body.data).toEqual([]);
  });
});

describe('uploads metadata branches', () => {
  test('tables split multi-sheet files and exclude expired/legacy rows', async () => {
    seedUpload({
      id: 'f-multi',
      name: 'Plan.xlsx',
      storageKey: 'k/plan.xlsx',
      slug: 'plan',
      schemaJson: xlsxSchema([
        { name: 'Sheet1', derivedKey: 'derived/org-1/plan/Sheet1.parquet' },
        { name: 'Daily Study', derivedKey: 'derived/org-1/plan/Daily_Study.parquet' }
      ])
    });
    seedUpload({ id: 'f-csv', name: 'a.csv', storageKey: 'k/a.csv', slug: 'a', schemaJson: xlsxSchema([{ name: 'a', derivedKey: null }]) });
    seedUpload({ id: 'f-old', name: 'old.xlsx', storageKey: 'k/old.xlsx', slug: 'old', expiresAt: PAST, ephemeral: true, schemaJson: xlsxSchema([{ name: 's' }]) });
    seedUpload({ id: 'f-noslug', name: 'legacy.xlsx', storageKey: 'k/legacy.xlsx', slug: null, schemaJson: xlsxSchema([{ name: 's' }]) });
    seedUpload({ id: 'f-doc', name: 'n.txt', kind: 'document', storageKey: 'k/n.txt', slug: 'n', schemaJson: null });
    const { request, url } = explorerRequest('/api/explorer/databases/uploads/tables', '__uploads__');
    const res = await handleExplorer(env, makeIdentity(), request, url.pathname, url);
    const body = (await res.json()) as { success: boolean; data: { name: string }[] };
    expect(body.data.map((t) => t.name).sort()).toEqual(['a', 'plan__Daily_Study', 'plan__Sheet1']);
  });

  test('table details resolve columns, unknown table 404s', async () => {
    seedUpload({
      id: 'f1',
      name: 'Plan.xlsx',
      storageKey: 'k/plan.xlsx',
      slug: 'plan',
      schemaJson: xlsxSchema([
        { name: 'Sheet1', derivedKey: 'derived/org-1/plan/Sheet1.parquet', columns: ['s'] },
        { name: 'Daily Study', derivedKey: 'derived/org-1/plan/Daily_Study.parquet', columns: ['d', 'h'] }
      ])
    });
    const known = explorerRequest('/api/explorer/table/uploads/plan__Daily_Study', '__uploads__');
    const res = await handleExplorer(env, makeIdentity(), known.request, known.url.pathname, known.url);
    const body = (await res.json()) as { success: boolean; data: { columns: { name: string }[] } };
    expect(body.data.columns.map((c) => c.name)).toEqual(['d', 'h']);
    const unknown = explorerRequest('/api/explorer/table/uploads/nope', '__uploads__');
    const res404 = await handleExplorer(env, makeIdentity(), unknown.request, unknown.url.pathname, unknown.url);
    expect(res404.status).toBe(404);
  });

  test('other users rows are invisible', async () => {
    seedUpload({ id: 'f-x', name: 'x.csv', storageKey: 'k/x.csv', slug: 'x', userId: 'u-other', schemaJson: xlsxSchema([{ name: 'x' }]) });
    const catalog = await loadUploadsCatalog(env, makeIdentity());
    expect(catalog.tables).toEqual([]);
  });

  test('catalog caps at 100 newest tables', async () => {
    for (let i = 0; i < 105; i++) {
      seedUpload({ id: `f-${i}`, name: `t${i}.csv`, storageKey: `k/t${i}.csv`, slug: `t${i}`, schemaJson: xlsxSchema([{ name: 'x' }]) });
    }
    const catalog = await loadUploadsCatalog(env, makeIdentity());
    expect(catalog.tables).toHaveLength(100);
  });
});

describe('runUploadsAgentTool branches', () => {
  const src = { id: '__uploads__', name: 'Files', dbType: 'uploads' };

  beforeEach(() => {
    seedUpload({
      id: 'f1',
      name: 'Plan.xlsx',
      storageKey: 'k/plan.xlsx',
      slug: 'plan',
      schemaJson: xlsxSchema([
        { name: 'Sheet1', derivedKey: 'derived/org-1/plan/Sheet1.parquet', columns: ['s'] },
        { name: 'Daily Study', derivedKey: 'derived/org-1/plan/Daily_Study.parquet', columns: ['d'] }
      ])
    });
  });

  test('list_databases/list_tables/get_table_schema', async () => {
    const dbs = (await runUploadsAgentTool(env, makeIdentity(), 'list_databases', {}, src)) as {
      databases: { name: string }[];
    };
    expect(dbs.databases).toEqual([{ name: 'files', comment: '' }]);
    const tables = (await runUploadsAgentTool(env, makeIdentity(), 'list_tables', {}, src)) as {
      tables: { name: string }[];
    };
    expect(tables.tables.map((t) => t.name).sort()).toEqual(['plan__Daily_Study', 'plan__Sheet1']);
    const schema = (await runUploadsAgentTool(env, makeIdentity(), 'get_table_schema', { table: 'plan__Daily_Study' }, src)) as {
      columns: { name: string }[];
    };
    expect(schema.columns.map((c) => c.name)).toEqual(['d']);
  });

  test('run_select_query and render_chart via mocked connector', async () => {
    const realFetch = globalThis.fetch;
    (globalThis as unknown as { fetch: unknown }).fetch = (async () =>
      new Response(
        JSON.stringify({ columns: ['d'], column_types: ['String'], rows: [['x']], row_count: 1 }),
        { status: 200 }
      )) as unknown as typeof fetch;
    try {
      const q = (await runUploadsAgentTool(env, makeIdentity(), 'run_select_query', { sql: 'SELECT d FROM plan__Daily_Study' }, src)) as {
        columns: { name: string }[];
        rows: Record<string, unknown>[];
      };
      expect(q.columns.map((c) => c.name)).toEqual(['d']);
      expect(q.rows).toEqual([{ d: 'x' }]);
      const chart = (await runUploadsAgentTool(
        env,
        makeIdentity(),
        'render_chart',
        { sql: 'SELECT d, COUNT(*) c FROM plan__Daily_Study GROUP BY d', chartType: 'bar', xAxis: 'd', yAxis: 'c' },
        src
      )) as { chartType: string; xAxis: string; sourceSql: string };
      expect(chart.chartType).toBe('bar');
      expect(chart.xAxis).toBe('d');
      expect(chart.sourceSql).toContain('plan__Daily_Study');
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test('unknown tool throws', async () => {
    await expect(runUploadsAgentTool(env, makeIdentity(), 'define_model', {}, src)).rejects.toThrow('not available on the uploads source');
  });
});

describe('rewriteUploadsSql shapes', () => {
  const uri = 's3://test-bucket/derived/org-1/plan/Daily_Study.parquet';

  async function seedPlan() {
    seedUpload({
      id: 'f1',
      name: 'Plan.xlsx',
      storageKey: 'k/plan.xlsx',
      slug: 'plan',
      schemaJson: xlsxSchema([
        { name: 'Sheet1', derivedKey: 'derived/org-1/plan/Sheet1.parquet' },
        { name: 'Daily Study', derivedKey: 'derived/org-1/plan/Daily_Study.parquet' }
      ])
    });
    return loadUploadsCatalog(env, makeIdentity());
  }

  test('bare, quoted, and literal shapes', async () => {
    const catalog = await seedPlan();
    expect(rewriteUploadsSql('SELECT * FROM plan__Daily_Study LIMIT 5', catalog)).toBe(
      `SELECT * FROM read_parquet('${uri}') LIMIT 5`
    );
    expect(rewriteUploadsSql('SELECT a FROM "plan__Daily_Study" AS t WHERE t.a > 1', catalog)).toBe(
      `SELECT a FROM read_parquet('${uri}') AS t WHERE t.a > 1`
    );
    expect(rewriteUploadsSql(`SELECT * FROM plan__Daily_Study WHERE note = 'plan__Daily_Study'`, catalog)).toBe(
      `SELECT * FROM read_parquet('${uri}') WHERE note = 'plan__Daily_Study'`
    );
  });

  test('qualified refs are left for DuckDB to error on', async () => {
    const catalog = await seedPlan();
    const out = rewriteUploadsSql('SELECT plan__Daily_Study.col FROM plan__Daily_Study', catalog);
    expect(out).toContain('plan__Daily_Study.col');
    expect(out).toContain(`FROM read_parquet('${uri}')`);
  });

  test('db-qualified uploads.<table> rewrites as a whole', async () => {
    const catalog = await seedPlan();
    expect(rewriteUploadsSql('SELECT * FROM uploads.plan__Daily_Study LIMIT 5', catalog)).toBe(
      `SELECT * FROM read_parquet('${uri}') LIMIT 5`
    );
    expect(rewriteUploadsSql('SELECT * FROM "uploads"."plan__Daily_Study"', catalog)).toBe(
      `SELECT * FROM read_parquet('${uri}')`
    );
    // A bare `uploads` alone never matches — unknown-table error instead.
    const unknown = await runUploadsQuery(env, makeIdentity(), 'SELECT * FROM uploads');
    expect(unknown.ok).toBe(false);
  });

  test('files.<table> is the canonical qualified form (uploads.* stays an alias)', async () => {
    const catalog = await seedPlan();
    expect(rewriteUploadsSql('SELECT * FROM files.plan__Daily_Study LIMIT 5', catalog)).toBe(
      `SELECT * FROM read_parquet('${uri}') LIMIT 5`
    );
    expect(rewriteUploadsSql('SELECT * FROM "files"."plan__Daily_Study"', catalog)).toBe(
      `SELECT * FROM read_parquet('${uri}')`
    );
  });

  test('foreign URIs rejected, unknown tables named', async () => {
    await seedPlan();
    const foreign = await runUploadsQuery(
      env,
      makeIdentity(),
      `SELECT * FROM read_parquet('s3://other-bucket/evil.parquet')`
    );
    expect(foreign.ok).toBe(false);
    if (!foreign.ok) expect(foreign.message).toContain('only your own upload tables');
    const unknown = await runUploadsQuery(env, makeIdentity(), 'SELECT * FROM nope');
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) {
      expect(unknown.message).toContain('Unknown table');
      expect(unknown.message).toContain('plan__Daily_Study');
    }
  });

  test('happy path queries via mocked connector', async () => {
    await seedPlan();
    const seen: string[] = [];
    const realFetch = globalThis.fetch;
    (globalThis as unknown as { fetch: unknown }).fetch = (async (url: unknown, init: unknown) => {
      seen.push(String(url));
      const body = JSON.parse(String((init as { body: string }).body)) as Record<string, unknown>;
      expect(body.type).toBe('duckdb');
      return new Response(
        JSON.stringify({ columns: ['d'], column_types: ['String'], rows: [['x'], ['y']], row_count: 2 }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;
    try {
      const result = await runUploadsQuery(env, makeIdentity(), 'SELECT * FROM plan__Daily_Study LIMIT 5');
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.columns).toEqual(['d']);
        expect(result.rows).toEqual([['x'], ['y']]);
      }
      expect(seen.some((u) => u.includes('/connectors/execute'))).toBe(true);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test('sample endpoint returns explorer sample shape', async () => {
    await seedPlan();
    const realFetch = globalThis.fetch;
    (globalThis as unknown as { fetch: unknown }).fetch = (async () =>
      new Response(
        JSON.stringify({ columns: ['d'], column_types: ['String'], rows: [['x']], row_count: 1 }),
        { status: 200 }
      )) as unknown as typeof fetch;
    try {
      const { request, url } = explorerRequest('/api/explorer/table/uploads/plan__Daily_Study/sample', '__uploads__');
      const res = await handleExplorer(env, makeIdentity(), request, url.pathname, url);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { success: boolean; data: { meta: { name: string }[]; data: unknown[] } };
      expect(body.data.meta.map((m) => m.name)).toEqual(['d']);
      expect(body.data.data).toEqual([{ d: 'x' }]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test('execute-stream answers NDJSON for the uploads connection', async () => {
    await seedPlan();
    const bodies: string[] = [];
    const realFetch = globalThis.fetch;
    (globalThis as unknown as { fetch: unknown }).fetch = (async (url: unknown, init: unknown) => {
      bodies.push(String((init as { body: string }).body));
      return new Response(
        JSON.stringify({ columns: ['d'], column_types: ['String'], rows: [['x']], row_count: 1 }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;
    try {
      const req = new Request('http://x/api/query/execute-stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: 'SELECT * FROM plan__Daily_Study', connectionId: '__uploads__' })
      });
      const res = await executeExplorerQuery(env, makeIdentity(), req);
      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toContain('ndjson');
      const text = await res.text();
      expect(text).toContain('"d"');
      expect(bodies.some((b) => b.includes("read_parquet('s3://test-bucket/derived/org-1/plan/Daily_Study.parquet')"))).toBe(true);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe('csv physical format (raw CSV reads via read_csv_auto)', () => {
  function seedCsv() {
    seedUpload({
      id: 'f-csv',
      name: 'report.csv',
      mime: 'text/csv',
      storageKey: 'k/report.csv',
      slug: 'report',
      schemaJson: JSON.stringify({
        sheets: [{ name: 'report', columns: [{ name: 'a', type: 'String' }], rowCount: 2, previewRows: [['x']], derivedKey: null }]
      })
    });
    return loadUploadsCatalog(env, makeIdentity());
  }

  test('raw CSV rewrites to read_csv_auto, not read_parquet', async () => {
    const catalog = await seedCsv();
    expect(catalog.tables.map((t) => t.format)).toEqual(['csv']);
    expect(rewriteUploadsSql('SELECT * FROM report LIMIT 5', catalog)).toBe(
      `SELECT * FROM read_csv_auto('s3://test-bucket/k/report.csv') LIMIT 5`
    );
    expect(rewriteUploadsSql('SELECT * FROM files.report', catalog)).toBe(
      `SELECT * FROM read_csv_auto('s3://test-bucket/k/report.csv')`
    );
  });

  test('extension decides when MIME is generic; unknown stays parquet', async () => {
    seedUpload({
      id: 'f-ext',
      name: 'data',
      mime: 'application/octet-stream',
      storageKey: 'k/data.CSV',
      slug: 'byext',
      schemaJson: JSON.stringify({
        sheets: [{ name: 'data', columns: [{ name: 'a', type: 'String' }], rowCount: 1, previewRows: [['x']], derivedKey: null }]
      })
    });
    seedUpload({
      id: 'f-unk',
      name: 'blob',
      storageKey: 'k/blob',
      slug: 'unknown',
      schemaJson: JSON.stringify({
        sheets: [{ name: 'blob', columns: [{ name: 'a', type: 'String' }], rowCount: 1, previewRows: [['x']], derivedKey: null }]
      })
    });
    const catalog = await loadUploadsCatalog(env, makeIdentity());
    const byName = new Map(catalog.tables.map((t) => [t.table, t.format]));
    expect(byName.get('byext')).toBe('csv');
    expect(byName.get('unknown')).toBe('parquet');
    expect(rewriteUploadsSql('SELECT * FROM unknown', catalog)).toBe(
      `SELECT * FROM read_parquet('s3://test-bucket/k/blob')`
    );
  });

  test('derived parquet takes precedence over a CSV original', async () => {
    seedUpload({
      id: 'f-mixed',
      name: 'mixed.csv',
      mime: 'text/csv',
      storageKey: 'k/mixed.csv',
      slug: 'mixed',
      schemaJson: JSON.stringify({
        sheets: [{ name: 'Sheet1', columns: [{ name: 'a', type: 'String' }], rowCount: 7, previewRows: [['x']], derivedKey: 'derived/org-1/mixed/Sheet1.parquet' }]
      })
    });
    const catalog = await loadUploadsCatalog(env, makeIdentity());
    const entry = catalog.tables.find((t) => t.slug === 'mixed');
    expect(entry?.format).toBe('parquet');
    expect(rewriteUploadsSql('SELECT * FROM mixed', catalog)).toBe(
      `SELECT * FROM read_parquet('s3://test-bucket/derived/org-1/mixed/Sheet1.parquet')`
    );
  });

  test('CSV get_table_sample works end to end', async () => {
    await seedCsv();
    const bodies: string[] = [];
    const realFetch = globalThis.fetch;
    (globalThis as unknown as { fetch: unknown }).fetch = (async (url: unknown, init: unknown) => {
      bodies.push(String((init as { body: string }).body));
      return new Response(
        JSON.stringify({ columns: ['a'], column_types: ['String'], rows: [['x'], ['y']], row_count: 2 }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;
    try {
      const result = await runUploadsAgentTool(env, makeIdentity(), 'get_table_sample', {
        database: 'files',
        table: 'report'
      }, null);
      expect(result.error).toBeUndefined();
      expect((result.rows as Array<Record<string, unknown>>)).toEqual([{ a: 'x' }, { a: 'y' }]);
      expect(bodies.some((b) => b.includes("read_csv_auto('s3://test-bucket/k/report.csv')"))).toBe(true);
      expect(bodies.some((b) => b.includes('read_parquet'))).toBe(false);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test('CSV run_select_query aggregation works end to end', async () => {
    await seedCsv();
    const bodies: string[] = [];
    const realFetch = globalThis.fetch;
    (globalThis as unknown as { fetch: unknown }).fetch = (async (url: unknown, init: unknown) => {
      bodies.push(String((init as { body: string }).body));
      return new Response(
        JSON.stringify({ columns: ['n'], column_types: ['BIGINT'], rows: [[2]], row_count: 1 }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;
    try {
      const result = await runUploadsAgentTool(env, makeIdentity(), 'run_select_query', {
        sql: 'SELECT COUNT(*) AS n FROM report'
      }, null);
      expect(result.error).toBeUndefined();
      expect(result.rows).toEqual([{ n: 2 }]);
      expect(bodies.some((b) => b.includes("read_csv_auto('s3://test-bucket/k/report.csv')"))).toBe(true);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe('table-less computed queries (no upload table needed)', () => {  function seedOneTable() {
    seedUpload({
      id: 'f1',
      name: 'Plan.xlsx',
      storageKey: 'k/plan.xlsx',
      slug: 'plan',
      schemaJson: xlsxSchema([{ name: 'Sheet1', derivedKey: 'derived/org-1/plan/Sheet1.parquet', columns: ['s'] }])
    });
  }

  function mockConnector(rows: unknown[][] = [['a', 1]]) {
    const seenSql: string[] = [];
    const realFetch = globalThis.fetch;
    (globalThis as unknown as { fetch: unknown }).fetch = (async (_url: unknown, init: unknown) => {
      const body = JSON.parse(String((init as { body: string }).body)) as Record<string, unknown>;
      seenSql.push(String(body.sql));
      return new Response(
        JSON.stringify({ columns: ['name', 'amount'], column_types: ['String', 'Int64'], rows, row_count: rows.length }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;
    return {
      seenSql,
      restore: () => {
        globalThis.fetch = realFetch;
      }
    };
  }

  test('isTablelessSafeSelect gates shapes', () => {
    expect(isTablelessSafeSelect(`SELECT * FROM (VALUES ('a', 1)) AS t(name, amount)`)).toBe(true);
    expect(isTablelessSafeSelect('WITH x AS (SELECT 1 AS n) SELECT n FROM x')).toBe(true);    expect(isTablelessSafeSelect('select 1')).toBe(true);
    expect(isTablelessSafeSelect('SELECT 1;')).toBe(true);
    expect(isTablelessSafeSelect('DELETE FROM t')).toBe(false);
    expect(isTablelessSafeSelect('SELECT 1; SELECT 2')).toBe(false);
    // Anything naming a table (bare or quoted) belongs to the typo
    // guidance, not the table-less path — even without a catalog hit.
    expect(isTablelessSafeSelect('SELECT * FROM nope')).toBe(false);
    expect(isTablelessSafeSelect('SELECT * FROM "my table"')).toBe(false);
    expect(isTablelessSafeSelect('SELECT * FROM t JOIN u ON t.id = u.id')).toBe(false);
    expect(isTablelessSafeSelect(`SELECT * FROM read_parquet('/etc/passwd')`)).toBe(false);
    expect(isTablelessSafeSelect(`SELECT * FROM read_csv_auto('s3://x/y.csv')`)).toBe(false);
    expect(isTablelessSafeSelect('SELECT * FROM parquet_scan(my_table)')).toBe(false);
    // Data values that merely mention file readers must not false-positive…
    expect(isTablelessSafeSelect(`SELECT * FROM (VALUES ('read_csv_auto')) AS t(note)`)).toBe(true);
    // …but storage URIs still take the allowlist path, never the fast path.
    expect(isTablelessSafeSelect(`SELECT * FROM read_parquet('s3://b/k.parquet')`)).toBe(false);
  });

  test('VALUES query executes with zero upload tables', async () => {
    const { seenSql, restore } = mockConnector();
    try {
      const sql = `SELECT * FROM (VALUES ('a', 1), ('b', 2)) AS t(name, amount)`;
      const result = await runUploadsQuery(env, makeIdentity(), sql);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.columns).toEqual(['name', 'amount']);
        expect(result.rows).toEqual([['a', 1]]);
      }
      // Passed through verbatim — no rewrite (nothing matched the catalog).
      expect(seenSql).toHaveLength(1);
      expect(seenSql[0]).toContain('VALUES');
    } finally {
      restore();
    }
  });

  test('file-reader SQL is rejected without touching the connector', async () => {
    seedOneTable();
    const { seenSql, restore } = mockConnector();
    try {
      const result = await runUploadsQuery(env, makeIdentity(), `SELECT * FROM read_parquet('/etc/passwd')`);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.message).toContain('Unknown table');
      expect(seenSql).toHaveLength(0);
    } finally {
      restore();
    }
  });

  test('unknown tables still get the legacy guidance', async () => {
    seedOneTable();
    const { restore } = mockConnector();
    try {
      const result = await runUploadsQuery(env, makeIdentity(), 'SELECT * FROM nope');
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.message).toContain('Unknown table');
    } finally {
      restore();
    }
  });
});
