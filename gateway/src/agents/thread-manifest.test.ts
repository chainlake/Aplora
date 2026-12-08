// P2 thread manifest: groups, budget folding, in_context/removed exclusion.

import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';

import { buildThreadFilesManifest } from './thread-manifest';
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
CREATE TABLE IF NOT EXISTS thread_items (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  item_type TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  added_via TEXT NOT NULL,
  in_context INTEGER NOT NULL DEFAULT 1,
  added_in_message_id TEXT,
  meta_json TEXT,
  added_at TEXT NOT NULL,
  removed_at TEXT
);
CREATE TABLE IF NOT EXISTS dashboards (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS dashboard_charts (
  id TEXT PRIMARY KEY,
  dashboard_id TEXT NOT NULL,
  title TEXT NOT NULL,
  chart_spec_json TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS charts (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  chart_type TEXT NOT NULL,
  title TEXT NOT NULL,
  source TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  title TEXT NOT NULL,
  mime TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

function setup() {
  const sqlite = new Database(':memory:');
  sqlite.exec(DDL);
  const prepare = (sql: string) => {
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
    return { bind: (...args: unknown[]) => makeBound(args), first: <T>() => makeBound([]).first<T>(), all: <T>() => makeBound([]).all<T>(), run: () => makeBound([]).run() };
  };
  const env = { DB: { prepare } } as unknown as Env;
  const ctx: Identity = { sub: 'u1', orgId: 'o1', platformRole: 'user', exp: 9999999999 };
  const upload = (id: string, kind: string, name: string, extra: Record<string, unknown> = {}) => {
    sqlite
      .prepare(
        'INSERT INTO agent_uploads (id, org_id, user_id, name, mime, size_bytes, storage_key, kind, status, schema_json, digest_json, digest_status, expires_at, created_at, is_ephemeral) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run(id, 'o1', 'u1', name, kind === 'table' ? 'application/vnd.ms-excel' : 'application/pdf', 10, `k/${id}`, kind, 'ready', (extra.schema as string | null) ?? null, (extra.digest as string | null) ?? null, (extra.digestStatus as string | null) ?? 'pending', new Date(Date.now() + 86400000).toISOString(), new Date().toISOString(), 1);
  };
  const item = (thread: string, type: string, ref: string, inContext = 1, removed: string | null = null) => {
    sqlite
      .prepare(
        'INSERT INTO thread_items (id, org_id, user_id, thread_id, item_type, ref_id, added_via, in_context, added_at, removed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run(`i-${thread}-${ref}`, 'o1', 'u1', thread, type, ref, 'user_upload', inContext, new Date().toISOString(), removed);
  };
  return { sqlite, env, ctx, upload, item };
}

describe('buildThreadFilesManifest', () => {
  test('empty thread renders nothing', async () => {
    const { env, ctx } = setup();
    expect(await buildThreadFilesManifest(env, ctx, 't-empty', [])).toBe('');
  });

  test('groups current, earlier, generated; excludes out-of-context and removed', async () => {
    const { env, ctx, upload, item } = setup();
    upload('cur', 'table', 'cur.xlsx', { schema: JSON.stringify({ sheets: [] }) });
    upload('old', 'document', 'old.pdf', { digest: JSON.stringify({ version: 1, kind: 'document', pages: 2, summary: 'OLD-DOC-SUMMARY' }), digestStatus: 'ready' });
    upload('off', 'document', 'off.pdf');
    upload('gone', 'document', 'gone.pdf');
    item('t1', 'upload', 'old');
    item('t1', 'upload', 'off', 0);
    item('t1', 'upload', 'gone', 1, new Date().toISOString());
    const current = [{ fileId: 'cur', name: 'cur.xlsx', mime: 'application/vnd.ms-excel', kind: 'table', sizeBytes: 10, storageKey: 'k/cur', schemaJson: null, pages: null }];
    const out = await buildThreadFilesManifest(env, ctx, 't1', current as never);
    expect(out).toContain('## Thread files');
    expect(out).toContain('cur.xlsx');
    expect(out).toContain('old.pdf');
    expect(out).toContain('OLD-DOC-SUMMARY');
    expect(out).not.toContain('off.pdf');
    expect(out).not.toContain('gone.pdf');
    expect(out).toContain('list_session_files');
  });

  test('over-budget folds earlier files behind list_session_files', async () => {
    const { env, ctx, upload, item } = setup();
    for (let i = 0; i < 10; i += 1) {
      upload(`f${i}`, 'document', `file-${i}.pdf`, { digest: JSON.stringify({ version: 1, kind: 'document', pages: 1, summary: `SUMMARY${i}` }), digestStatus: 'ready' });
      item('t1', 'upload', `f${i}`);
    }
    (env as Record<string, unknown>).AGENT_MANIFEST_MAX_CHARS = '400';
    const out = await buildThreadFilesManifest(env, ctx, 't1', []);
    expect(out).toContain('list_session_files');
    expect(out.length).toBeLessThanOrEqual(600);
  });
});

describe('single mention per file', () => {
  test('a current-turn file appears exactly once (pointer, no duplicate section)', async () => {
    const { env, ctx, upload, item } = setup();
    upload('cur', 'document', 'cur.pdf');
    upload('old', 'document', 'old.pdf');
    item('t1', 'upload', 'cur');
    item('t1', 'upload', 'old');
    const current = [{ fileId: 'cur', name: 'cur.pdf', mime: 'application/pdf', kind: 'document', sizeBytes: 10, storageKey: 'k/cur', schemaJson: null, pages: null }];
    const out = await buildThreadFilesManifest(env, ctx, 't1', current as never);
    expect(out.match(/cur\.pdf/g)?.length).toBe(1);
    expect(out.match(/old\.pdf/g)?.length).toBe(1);
  });
});

describe('P3 pinned items', () => {
  test('pinned knowledge doc renders with summary; revoked renders unavailable without content', async () => {
    const { env, ctx, upload, item, sqlite } = setup();
    upload('kdoc', 'document', 'guide.pdf', {
      digest: JSON.stringify({ version: 1, kind: 'document', pages: 4, summary: 'OLD-DOC-SUMMARY' }),
      digestStatus: 'ready'
    });
    sqlite.prepare("INSERT INTO documents (id, org_id, user_id, file_id, title, mime, status, created_at, updated_at) VALUES ('d1','o1','u1','kdoc','guide.pdf','application/pdf','ready',?,?)")
      .run(new Date().toISOString(), new Date().toISOString());
    item('t1', 'knowledge_doc', 'kdoc');
    upload('gone-doc', 'document', 'gone.pdf');
    // revoked = upload row deleted
    sqlite.prepare('DELETE FROM agent_uploads WHERE id = ?').run('gone-doc');
    sqlite.prepare("INSERT INTO thread_items (id, org_id, user_id, thread_id, item_type, ref_id, added_via, in_context, meta_json, added_at, removed_at) VALUES ('ig','o1','u1','t1','knowledge_doc','gone-doc','user_pin',1,'{\"name\":\"gone.pdf\"}',?,NULL)")
      .run(new Date().toISOString());
    const out = await buildThreadFilesManifest(env, ctx, 't1', []);
    expect(out).toContain('User-pinned context');
    expect(out).toContain('guide.pdf');
    expect(out).toContain('OLD-DOC-SUMMARY');
    expect(out).toContain('unavailable (access revoked or deleted)');
    // unavailable pin names the file but leaks no content
    expect(out).not.toContain('guide.pdf content');
  });

  test('pinned table shows snapshot columns; invisible connection renders unavailable', async () => {
    const { env, ctx } = setup();
    const db = (env.DB as unknown as { prepare: (s: string) => { bind: (...a: unknown[]) => { run: () => Promise<unknown> } } });
    await db.prepare("INSERT INTO thread_items (id, org_id, user_id, thread_id, item_type, ref_id, added_via, in_context, meta_json, added_at, removed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
      .bind('it', 'o1', 'u1', 't1', 'db_table', 'conn:c1/db//orders', 'user_pin', 1, JSON.stringify({ connectionId: 'c1', connectionName: 'main', database: 'db', schema: null, table: 'orders', columns: [{ name: 'id', type: 'int' }] }), new Date().toISOString(), null)
      .run();
    const out = await buildThreadFilesManifest(env, ctx, 't1', []);
    // c1 is not visible in this harness → unavailable line, no leaked schema
    expect(out).toContain('orders');
    expect(out).toContain('unavailable (access revoked or deleted)');
    expect(out).not.toContain('id (int)');
  });

  test('@ mention temporarily includes an out-of-context file', async () => {
    const { env, ctx, upload, item, sqlite } = setup();
    upload('off', 'document', 'off.pdf');
    sqlite.prepare("INSERT INTO thread_items (id, org_id, user_id, thread_id, item_type, ref_id, added_via, in_context, added_at, removed_at) VALUES ('io','o1','u1','t1','upload','off','user_upload',0,?,NULL)")
      .run(new Date().toISOString());
    const hidden = await buildThreadFilesManifest(env, ctx, 't1', []);
    expect(hidden).not.toContain('off.pdf');
    const shown = await buildThreadFilesManifest(env, ctx, 't1', [], [], ['off']);
    expect(shown).toContain('off.pdf');
    expect(shown).toContain('temporarily in context');
  });
});
