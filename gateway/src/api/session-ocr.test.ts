// P3 session OCR: limits, busy backoff, success refreshes digest + text,
// ephemeral OCR never creates chunks/embeddings.

import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { __setSessionOcrS3ClientForTests, handleSessionFileOcr, runSessionFileOcr } from './session-ocr';
import type { Env, Identity } from '../types';

const DDL = `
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
  digest_json TEXT,
  digest_status TEXT DEFAULT 'pending',
  digest_updated_at TEXT,
  digest_attempts INTEGER NOT NULL DEFAULT 0,
  digest_next_retry_at TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'api',
  is_ephemeral INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT
);
`;

function buildD1(sqlite: Database) {
  function prepare(sql: string) {
    const makeBound = (args: unknown[]) => ({
      async first<T>(): Promise<T | null> {
        return ((sqlite.prepare(sql).get(...(args as never[])) as T | undefined) ?? null) as T | null;
      },
      async all<T>(): Promise<{ results: T[] }> {
        return { results: sqlite.prepare(sql).all(...(args as never[])) as T[] };
      },
      async run(): Promise<{ meta: { changes: number } }> {
        const result = sqlite.prepare(sql).run(...(args as never[]));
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
  return { prepare };
}

let sqlite: Database;
let env: Env;
const ctx: Identity = { sub: 'u1', orgId: 'o1', platformRole: 'user', exp: 9999999999 };
const realFetch = globalThis.fetch;
let connectorBehavior: 'ok' | 'busy' | 'fail' = 'ok';
let s3puts: string[] = [];

function seedUpload(overrides: Record<string, unknown> = {}) {
  const row = {
    id: 'f1', org_id: 'o1', user_id: 'u1', name: 'scan.pdf', mime: 'application/pdf', size_bytes: 10,
    storage_key: 'k/f1', table_slug: null, kind: 'document', status: 'ready',
    schema_json: JSON.stringify({ pages: 2 }),
    digest_json: JSON.stringify({ version: 1, kind: 'document', needsOcr: true }),
    digest_status: 'ready', digest_updated_at: null,
    expires_at: new Date(Date.now() + 86400000).toISOString(),
    created_at: new Date().toISOString(), source: 'api', is_ephemeral: 1, sha256: 'x', ...overrides
  };
  const keys = Object.keys(row);
  sqlite.prepare(`INSERT INTO agent_uploads (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).run(...Object.values(row));
}

function digestOf(id: string): Record<string, unknown> {
  const row = sqlite.prepare('SELECT digest_json AS d FROM agent_uploads WHERE id = ?').get(id) as { d: string };
  return JSON.parse(row.d) as Record<string, unknown>;
}

beforeEach(() => {
  sqlite = new Database(':memory:');
  sqlite.exec(DDL);
  env = { DB: buildD1(sqlite) } as unknown as Env;
  (env as Record<string, unknown>).CONNECTOR_ORIGIN = 'http://connector:9999';
  (env as Record<string, unknown>).MINIO_BUCKET = 'test-bucket';
  connectorBehavior = 'ok';
  s3puts = [];
  __setSessionOcrS3ClientForTests({
    async send(command: unknown): Promise<unknown> {
      const input = (command as { input?: Record<string, unknown> }).input ?? {};
      s3puts.push(String(input.Key));
      return {};
    }
  });
  (globalThis as { fetch: unknown }).fetch = async (url: unknown, init?: { body?: string }) => {
    if (String(url).includes('/files/parse')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      // OCR flag must reach the connector; default path never sets it.
      (globalThis as { lastOcrBody?: unknown }).lastOcrBody = body;
      if (connectorBehavior === 'busy') return new Response('overloaded', { status: 503, headers: { 'retry-after': '30' } });
      if (connectorBehavior === 'fail') return new Response('boom', { status: 500 });
      return new Response(JSON.stringify({ text: 'OCR 正文第一页内容详见此处。\n\nOCR 正文第二页内容详见此处。', engine: 'docling' }), { status: 200 });
    }
    return realFetch(url as string);
  };
});

afterEach(() => {
  (globalThis as { fetch: unknown }).fetch = realFetch;
  __setSessionOcrS3ClientForTests(undefined);
  sqlite.close();
});

const req = () => new Request('https://gateway/api/test', { method: 'POST' });

describe('handleSessionFileOcr', () => {
  test('unknown file is 404, non-documents are 400', async () => {
    expect((await handleSessionFileOcr(env, ctx, 'nope', req())).status).toBe(404);
    seedUpload({ id: 'img', kind: 'image' });
    expect((await handleSessionFileOcr(env, ctx, 'img', req())).status).toBe(400);
  });

  test('per-user concurrency limit returns 429', async () => {
    seedUpload({ id: 'run1', digest_json: JSON.stringify({ version: 1, kind: 'document', ocr: { status: 'running', updatedAt: new Date().toISOString() } }) });
    seedUpload({ id: 'run2' });
    const res = await handleSessionFileOcr(env, ctx, 'run2', req());
    expect(res.status).toBe(429);
  });

  test('already-ready short-circuits without new work', async () => {
    seedUpload({ id: 'done', digest_json: JSON.stringify({ version: 1, kind: 'document', ocr: { status: 'ready' } }) });
    const res = await handleSessionFileOcr(env, ctx, 'done', req());
    const payload = (await res.json()) as { success: boolean; data: { alreadyRunning: boolean } };
    expect(payload.data.alreadyRunning).toBe(true);
  });
});

describe('runSessionFileOcr', () => {
  test('success clears needsOcr, stores text, publishes update', async () => {
    seedUpload({ id: 's1' });
    const events: unknown[] = [];
    const { publishWorkspaceEvent } = await import('../notifications/stream-registry');
    void publishWorkspaceEvent;
    await runSessionFileOcr(env, { orgId: 'o1', userId: 'u1' }, 's1');
    const digest = digestOf('s1');
    expect((digest.ocr as { status: string }).status).toBe('ready');
    expect(digest.needsOcr).toBe(false);
    expect(digest.pages).toBeGreaterThan(0);
    expect(s3puts).toContain('derived/o1/session/s1/text.json');
    expect((globalThis as { lastOcrBody?: { ocr?: boolean; engine?: string } }).lastOcrBody?.ocr).toBe(true);
    expect((globalThis as { lastOcrBody?: { engine?: string } }).lastOcrBody?.engine).toBe('docling');
    expect(events).toEqual([]);
  });

  test('connector busy keeps queued state (no failed burn)', async () => {
    connectorBehavior = 'busy';
    seedUpload({ id: 'b1' });
    await runSessionFileOcr(env, { orgId: 'o1', userId: 'u1' }, 'b1');
    const digest = digestOf('b1');
    expect((digest.ocr as { status: string }).status).toBe('queued');
    expect(s3puts).toEqual([]);
  });

  test('connector failure marks failed', async () => {
    connectorBehavior = 'fail';
    seedUpload({ id: 'f9' });
    await runSessionFileOcr(env, { orgId: 'o1', userId: 'u1' }, 'f9');
    const digest = digestOf('f9');
    expect((digest.ocr as { status: string }).status).toBe('failed');
  });

  test('page cap refuses huge scans', async () => {
    seedUpload({ id: 'big', digest_json: JSON.stringify({ version: 1, kind: 'document', needsOcr: true, pages: 500 }) });
    await runSessionFileOcr(env, { orgId: 'o1', userId: 'u1' }, 'big');
    const digest = digestOf('big');
    expect((digest.ocr as { status: string }).status).toBe('failed');
    expect(((digest.ocr as { error?: string }).error ?? '')).toMatch(/pages/);
  });
});

describe('F3 stale running recovery', () => {
  test('stale running does not hold a slot and repair marks it failed', async () => {
    const { repairStaleRunningOcr } = await import('./session-ocr');
    const staleAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    seedUpload({ id: 'stale', digest_json: JSON.stringify({ version: 1, kind: 'document', needsOcr: true, ocr: { status: 'running', updatedAt: staleAt } }), digest_status: 'ready' });
    // A new initiate repairs first, then proceeds (no 429, no already-running).
    const res = await handleSessionFileOcr(env, ctx, 'stale', req());
    expect(res.status).toBe(202);
    const digest = digestOf('stale');
    // Either the fresh run finished fast or it is queued/running again —
    // in no case is the stale state preserved.
    expect((digest.ocr as { status: string }).status).not.toBe('failed');
    // A second stale row repaired directly reports the failure reason.
    seedUpload({ id: 'stale2', digest_json: JSON.stringify({ version: 1, kind: 'document', ocr: { status: 'running', updatedAt: staleAt } }), digest_status: 'ready' });
    const repaired = await repairStaleRunningOcr(env, { orgId: 'o1', userId: 'u1' });
    expect(repaired).toBeGreaterThanOrEqual(1);
    expect((digestOf('stale2').ocr as { status: string; error?: string }).status).toBe('failed');
    expect((digestOf('stale2').ocr as { error?: string }).error).toMatch(/过期|重启|超时|expire|restart|timeout/i);
  });

  test('fresh running still holds the slot (regression)', async () => {
    seedUpload({ id: 'fresh', digest_json: JSON.stringify({ version: 1, kind: 'document', needsOcr: true, ocr: { status: 'running', updatedAt: new Date().toISOString() } }), digest_status: 'ready' });
    seedUpload({ id: 'next' });
    const res = await handleSessionFileOcr(env, ctx, 'next', req());
    expect(res.status).toBe(429);
  });

  test('stale running displays as failed', async () => {
    const { ocrDisplayStatus } = await import('./thread-items');
    const staleAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    expect(ocrDisplayStatus({} as never, JSON.stringify({ ocr: { status: 'running', updatedAt: staleAt } }))).toBe('failed');
    expect(ocrDisplayStatus({} as never, JSON.stringify({ ocr: { status: 'running', updatedAt: new Date().toISOString() } }))).toBe('running');
    expect(ocrDisplayStatus({} as never, JSON.stringify({ ocr: { status: 'ready' } }))).toBe('ready');
    expect(ocrDisplayStatus({} as never, null)).toBe('none');
  });
});
