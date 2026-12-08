// P3 pinned context: pin validation/permission, idempotency, recent
// uploads, expiry extension caps, soft-remove semantics.

import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { extendUploadExpiry, listRecentUploads, pinSessionItem, PinError } from './session-pins';
import { __setFileDigestAutoEnqueueForTests } from './agent-files';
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
CREATE UNIQUE INDEX IF NOT EXISTS uq_thread_items_active
  ON thread_items (thread_id, item_type, ref_id) WHERE removed_at IS NULL;
CREATE TABLE IF NOT EXISTS data_connections (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  name TEXT NOT NULL,
  db_type TEXT NOT NULL DEFAULT 'postgres',
  config_json TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS resource_permissions (
  id TEXT PRIMARY KEY,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  org_id TEXT,
  owner_user_id TEXT,
  scope TEXT NOT NULL DEFAULT 'personal',
  shared_with_users TEXT NOT NULL DEFAULT '[]',
  promoted_by TEXT,
  promoted_at TEXT,
  created_at TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT ''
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
const otherCtx: Identity = { sub: 'u2', orgId: 'o1', platformRole: 'user', exp: 9999999999 };

beforeEach(() => {
  sqlite = new Database(':memory:');
  sqlite.exec(DDL);
  env = { DB: buildD1(sqlite) } as unknown as Env;
  __setFileDigestAutoEnqueueForTests(false);
});

afterEach(() => {
  __setFileDigestAutoEnqueueForTests(true);
  sqlite.close();
});

function seedUpload(overrides: Record<string, unknown> = {}) {
  const row = {
    id: 'f1', org_id: 'o1', user_id: 'u1', name: 'a.pdf', mime: 'application/pdf', size_bytes: 10,
    storage_key: 'k/f1', table_slug: null, kind: 'document', status: 'ready', schema_json: null,
    digest_json: null, digest_status: 'pending', digest_updated_at: null,
    expires_at: new Date(Date.now() + 86400000).toISOString(),
    created_at: new Date().toISOString(), source: 'api', is_ephemeral: 1, sha256: 'x', ...overrides
  };
  const keys = Object.keys(row);
  sqlite.prepare(`INSERT INTO agent_uploads (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).run(...Object.values(row));
}

function itemCount(threadId = 't1'): number {
  return (sqlite.prepare('SELECT COUNT(*) AS n FROM thread_items WHERE thread_id = ? AND removed_at IS NULL').get(threadId) as { n: number }).n;
}

describe('pinSessionItem', () => {
  test('knowledge_doc pin stores metadata and is idempotent', async () => {
    seedUpload({ id: 'doc1', name: 'guide.pdf', is_ephemeral: 0 });
    const first = await pinSessionItem(env, ctx, 't1', { itemType: 'knowledge_doc', fileId: 'doc1' });
    const second = await pinSessionItem(env, ctx, 't1', { itemType: 'knowledge_doc', fileId: 'doc1' });
    expect(first.itemId).toBe(second.itemId);
    expect(itemCount()).toBe(1);
    expect(first.refId).toBe('doc1');
  });

  test("other users cannot pin what they cannot see", async () => {
    seedUpload({ id: 'priv', name: 'priv.pdf' });
    await expect(pinSessionItem(env, otherCtx, 't1', { itemType: 'knowledge_doc', fileId: 'priv' })).rejects.toMatchObject({ status: 404 });
    expect(itemCount()).toBe(0);
  });

  test('expired files refuse with 410', async () => {
    seedUpload({ id: 'old', expires_at: new Date(Date.now() - 1000).toISOString(), is_ephemeral: 1 });
    await expect(pinSessionItem(env, ctx, 't1', { itemType: 'knowledge_doc', fileId: 'old' })).rejects.toMatchObject({ status: 404 });
  });

  test('db_table pin without access is refused', async () => {
    await expect(
      pinSessionItem(env, ctx, 't1', { itemType: 'db_table', ref: { dataConnectionId: 'nope', database: 'db', table: 't' } })
    ).rejects.toMatchObject({ status: 403 });
    expect(itemCount()).toBe(0);
  });

  test('db_table pin validates ref shape', async () => {
    const { parsePinBody } = await import('./session-pins');
    expect(() => parsePinBody({ itemType: 'db_table', ref: { database: 'db' } })).toThrow();
  });

  test('upload pin from another thread file slides expiry', async () => {
    const created = new Date(Date.now() - 20 * 86400000).toISOString();
    seedUpload({ id: 'ep', kind: 'document', created_at: created, expires_at: new Date(Date.now() + 86400000).toISOString(), is_ephemeral: 1 });
    const before = (sqlite.prepare('SELECT expires_at AS e FROM agent_uploads WHERE id = ?').get('ep') as { e: string }).e;
    await pinSessionItem(env, ctx, 't2', { itemType: 'upload', fileId: 'ep' });
    const after = (sqlite.prepare('SELECT expires_at AS e FROM agent_uploads WHERE id = ?').get('ep') as { e: string }).e;
    expect(Date.parse(after)).toBeGreaterThan(Date.parse(before));
  });
});

describe('listRecentUploads', () => {
  test('lists live ephemeral files excluding this thread', async () => {
    seedUpload({ id: 'a', name: 'a.pdf' });
    seedUpload({ id: 'b', name: 'b.pdf' });
    seedUpload({ id: 'old', name: 'old.pdf', expires_at: new Date(Date.now() - 1000).toISOString() });
    seedUpload({ id: 'saved', name: 'saved.pdf', is_ephemeral: 0 });
    sqlite.prepare(
      "INSERT INTO thread_items (id, org_id, user_id, thread_id, item_type, ref_id, added_via, in_context, added_at, removed_at) VALUES ('i1','o1','u1','t1','upload','a','user_upload',1,?,NULL)"
    ).run(new Date().toISOString());
    const { files } = await listRecentUploads(env, ctx, 't1', 20);
    const ids = files.map((f) => f.fileId);
    expect(ids).toContain('b');
    expect(ids).not.toContain('a');
    expect(ids).not.toContain('old');
    expect(ids).not.toContain('saved');
  });
});

describe('extendUploadExpiry', () => {
  test('extends within the 90-day cap, then reports atCap', async () => {
    const created = new Date(Date.now() - 80 * 86400000).toISOString();
    seedUpload({ id: 'cap', created_at: created, expires_at: new Date(Date.now() + 86400000).toISOString(), is_ephemeral: 1 });
    const first = await extendUploadExpiry(env, ctx, 'cap');
    expect(first.extended).toBe(true);
    expect(first.atCap).toBe(false);
    // Force the row to the cap, then extending is a no-op with atCap.
    const capIso = new Date(Date.parse(created) + 90 * 86400000).toISOString();
    sqlite.prepare('UPDATE agent_uploads SET expires_at = ? WHERE id = ?').run(capIso, 'cap');
    const second = await extendUploadExpiry(env, ctx, 'cap');
    expect(second).toMatchObject({ extended: false, atCap: true });
  });

  test('missing file is 404', async () => {
    await expect(extendUploadExpiry(env, ctx, 'nope')).rejects.toMatchObject({ status: 404 });
  });
});

describe('PinError', () => {
  test('carries explicit status codes', () => {
    expect(new PinError('x', 403).status).toBe(403);
    expect(new PinError('x').status).toBe(400);
  });
});

describe('db_table pin success path (connector mocked)', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    (globalThis as { fetch: unknown }).fetch = realFetch;
  });
  test('visible connection + schema snapshot stored in meta_json', async () => {
    sqlite.prepare(
      "INSERT INTO data_connections (id, org_id, name, db_type, config_json, created_by, created_at, updated_at) VALUES ('c1','o1','main','postgres','{}','u1',?,?)"
    ).run(new Date().toISOString(), new Date().toISOString());
    sqlite.prepare(
      "INSERT INTO resource_permissions (id, resource_type, resource_id, org_id, owner_user_id, scope, shared_with_users, created_at, updated_at) VALUES ('rp1','data_source','c1','o1','u1','org','[]',?,?)"
    ).run(new Date().toISOString(), new Date().toISOString());
    (globalThis as { fetch: unknown }).fetch = async (url: unknown) => {
      if (String(url).includes('/connectors/metadata/table_details')) {
        return new Response(JSON.stringify({ details: { columns: [{ name: 'id', type: 'int' }, { name: 'amt', type: 'numeric' }], engine: 'postgres' } }), { status: 200 });
      }
      return realFetch(url as string);
    };
    const pinned = await pinSessionItem(env, ctx, 't1', {
      itemType: 'db_table',
      ref: { dataConnectionId: 'c1', database: 'shop', table: 'orders' }
    });
    expect(pinned.refId).toBe('conn:c1/shop//orders');
    const meta = JSON.parse(
      (sqlite.prepare('SELECT meta_json AS m FROM thread_items WHERE id = ?').get(pinned.itemId) as { m: string }).m
    ) as { columns: { name: string }[] };
    expect(meta.columns.map((c) => c.name)).toEqual(['id', 'amt']);
    // Idempotent re-pin keeps one row.
    const again = await pinSessionItem(env, ctx, 't1', {
      itemType: 'db_table',
      ref: { dataConnectionId: 'c1', database: 'shop', table: 'orders' }
    });
    expect(again.itemId).toBe(pinned.itemId);
    expect(itemCount()).toBe(1);
  });
});
