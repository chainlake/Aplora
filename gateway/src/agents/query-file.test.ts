// runQueryFile reliability: timeout, one short-backoff retry (network/5xx
// only), structured logging, and actionable error messages.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';

import { runQueryFile } from './service';
import type { Env, Identity } from '../types';

let sqlite: Database;
let env: Env;
let fetchCalls: number;
let realFetch: typeof fetch;

function makeIdentity(): Identity {
  return {
    sub: 'u-owner',
    orgId: 'org-1',
    organizationId: 'org-1',
    organizationRole: 'org:member',
    platformRole: 'user',
    exp: Math.floor(Date.now() / 1000) + 60
  } as unknown as Identity;
}

function buildD1(sqlite: Database) {
  function prepare(sql: string) {
    const makeBound = (args: unknown[]) => ({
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
    });
    return {
      bind(...args: unknown[]) {
        return makeBound(args);
      },
      first: <T>() => makeBound([]).first<T>(),
      all: <T>() => makeBound([]).all<T>(),
      run: () => makeBound([]).run()
    };
  }
  return { prepare } as unknown as Env['DB'];
}

const future = () => new Date(Date.now() + 86400000).toISOString();

beforeEach(() => {
  sqlite = new Database(':memory:');
  sqlite.exec(
    `CREATE TABLE agent_uploads (
      id TEXT PRIMARY KEY, org_id TEXT NOT NULL, user_id TEXT NOT NULL,
      name TEXT NOT NULL, mime TEXT NOT NULL, size_bytes INTEGER NOT NULL,
      storage_key TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'ready',
      schema_json TEXT, expires_at TEXT NOT NULL, created_at TEXT NOT NULL,
      is_ephemeral INTEGER NOT NULL DEFAULT 0
    )`
  );
  const now = new Date().toISOString();
  sqlite
    .prepare(
      'INSERT INTO agent_uploads (id, org_id, user_id, name, mime, size_bytes, storage_key, kind, status, schema_json, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
    .run(
      'file-1',
      'org-1',
      'u-owner',
      'sales.csv',
      'text/csv',
      100,
      'k/sales.csv',
      'table',
      'ready',
      JSON.stringify({ sheets: [{ name: 'sales', columns: ['a'], rowCount: 1 }] }),
      future(),
      now
    );
  env = {
    DB: buildD1(sqlite),
    MINIO_ENDPOINT: 'http://minio:9000',
    MINIO_ACCESS_KEY: 'k',
    MINIO_SECRET_KEY: 's',
    CONNECTOR_ORIGIN: 'http://connector:8000',
    CONNECTOR_QUERY_TIMEOUT_MS: '5000',
    CONNECTOR_QUERY_RETRY_DELAY_MS: '10'
  } as unknown as Env;
  fetchCalls = 0;
  realFetch = globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  sqlite.close();
});

function args() {
  return {
    fileId: 'file-1',
    sql: "SELECT * FROM read_csv_auto('s3://chainlake-agent-files/k/sales.csv') LIMIT 200"
  };
}

function okResponse(rows: unknown[][] = [[1]]) {
  return new Response(
    JSON.stringify({ columns: ['a'], column_types: ['integer'], rows, row_count: rows.length }),
    { status: 200 }
  );
}

describe('runQueryFile transport', () => {
  test('network error twice → unreachable error with guidance, one retry', async () => {
    (globalThis as unknown as { fetch: typeof fetch }).fetch = (async () => {
      fetchCalls += 1;
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    const result = await runQueryFile(env, makeIdentity(), args());
    expect(fetchCalls).toBe(2);
    expect(String(result.error)).toContain('unreachable');
    expect(String(result.error)).toContain('schema');
  });

  test('5xx then success → retried once and returns rows', async () => {
    (globalThis as unknown as { fetch: typeof fetch }).fetch = (async () => {
      fetchCalls += 1;
      return fetchCalls === 1 ? new Response('boom', { status: 500 }) : okResponse([[7]]);
    }) as typeof fetch;
    const result = await runQueryFile(env, makeIdentity(), args());
    expect(fetchCalls).toBe(2);
    expect(result.rows).toEqual([{ a: 7 }]);
  });

  test('persistent 500 → backend-failed error with guidance', async () => {
    (globalThis as unknown as { fetch: typeof fetch }).fetch = (async () => {
      fetchCalls += 1;
      return new Response('boom', { status: 500 });
    }) as typeof fetch;
    const result = await runQueryFile(env, makeIdentity(), args());
    expect(fetchCalls).toBe(2);
    expect(String(result.error)).toContain('backend failed (500)');
    expect(String(result.error)).toContain('schema');
  });

  test('4xx → no retry, points at the SQL', async () => {
    (globalThis as unknown as { fetch: typeof fetch }).fetch = (async () => {
      fetchCalls += 1;
      return new Response('bad sql', { status: 400 });
    }) as typeof fetch;
    const result = await runQueryFile(env, makeIdentity(), args());
    expect(fetchCalls).toBe(1);
    expect(String(result.error)).toContain('backend rejected the request (400)');
    expect(String(result.error)).toContain('SQL');
  });

  test('hung connector → timeout error after the configured budget', async () => {
    (env as unknown as Record<string, string>).CONNECTOR_QUERY_TIMEOUT_MS = '50';
    (globalThis as unknown as { fetch: typeof fetch }).fetch = (async (
      _url: unknown,
      init?: { signal?: AbortSignal }
    ) => {
      fetchCalls += 1;
      await new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(Object.assign(new DOMException('This operation was aborted', 'AbortError')));
        });
      });
      throw new Error('unreachable');
    }) as unknown as typeof fetch;
    const result = await runQueryFile(env, makeIdentity(), args());
    expect(fetchCalls).toBe(2);
    expect(String(result.error)).toContain('timed out');
  });
});
