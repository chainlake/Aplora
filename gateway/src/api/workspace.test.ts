// Session workspace endpoints: GET/PATCH/DELETE/attach + file preview.
// Uses bun:sqlite as a D1 stand-in (same harness shape as the other
// api tests). runQueryFile's connector fetch is mocked per test.

import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import {
  handleFilePreview,
  handleWorkspaceAttach,
  handleWorkspaceDeleteItem,
  handleWorkspaceGet,
  handleWorkspacePatchItem
} from './workspace';
import { recordAgentToolItems, upsertThreadItem } from './thread-items';
import { loadHistoryImages } from './agent';
import type { Env, Identity } from '../types';

const DDL = `
CREATE TABLE IF NOT EXISTS agent_threads (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT 't',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  chart_specs_json TEXT,
  tool_calls_json TEXT,
  attachments_json TEXT,
  thinking_json TEXT,
  commentary_json TEXT,
  tool_digest TEXT,
  duration_ms INTEGER,
  created_at TEXT NOT NULL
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
  digest_next_retry_at TEXT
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
CREATE TABLE IF NOT EXISTS document_chunks (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL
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
CREATE TABLE IF NOT EXISTS apps (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  thread_id TEXT,
  title TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'custom',
  status TEXT NOT NULL DEFAULT 'draft',
  spec_json TEXT NOT NULL DEFAULT '{}',
  published_version_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS app_versions (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  version_no INTEGER NOT NULL,
  spec_json TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'draft',
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  note TEXT,
  UNIQUE (app_id, version_no)
);
CREATE TABLE IF NOT EXISTS resource_permissions (
  id TEXT PRIMARY KEY,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'personal',
  shared_with_users TEXT NOT NULL DEFAULT '[]',
  promoted_by TEXT,
  promoted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS resource_permissions_resource_idx
  ON resource_permissions(resource_type, resource_id);
`;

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

let sqlite: Database;
let env: Env;
let realFetch: typeof fetch;

function makeIdentity(overrides: Partial<Identity> = {}): Identity {
  return {
    sub: overrides.sub ?? 'u-owner',
    orgId: overrides.orgId ?? 'org-1',
    organizationId: overrides.organizationId,
    organizationRole: 'org:member',
    platformRole: 'user',
    exp: Math.floor(Date.now() / 1000) + 60
  } as unknown as Identity;
}

const future = () => new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

async function seedThread(id = 'thread-1'): Promise<string> {
  const now = new Date().toISOString();
  await env.DB.prepare(
    'INSERT INTO agent_threads (id, org_id, user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
  )
    .bind(id, 'org-1', 'u-owner', 't', now, now)
    .run();
  return id;
}

async function seedUpload(opts: {
  id?: string;
  name?: string;
  mime?: string;
  kind?: string;
  sizeBytes?: number;
  storageKey?: string;
  schemaJson?: string | null;
  ephemeral?: boolean;
  expiresAt?: string;
}): Promise<string> {
  const id = opts.id ?? crypto.randomUUID();
  await env.DB.prepare(
    'INSERT INTO agent_uploads (id, org_id, user_id, name, mime, size_bytes, storage_key, table_slug, kind, status, schema_json, expires_at, created_at, source, is_ephemeral) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  )
    .bind(
      id,
      'org-1',
      'u-owner',
      opts.name ?? 'f.bin',
      opts.mime ?? 'application/octet-stream',
      opts.sizeBytes ?? 100,
      opts.storageKey ?? `k/${id}`,
      null,
      opts.kind ?? 'document',
      'ready',
      opts.schemaJson ?? null,
      opts.expiresAt ?? future(),
      new Date().toISOString(),
      'agent_conversation',
      opts.ephemeral ? 1 : 0
    )
    .run();
  return id;
}

beforeEach(() => {
  sqlite = new Database(':memory:');
  sqlite.exec(DDL);
  env = {
    DB: buildD1(sqlite),
    MINIO_ENDPOINT: 'http://minio:9000',
    MINIO_BUCKET: 'chainlake-agent-files',
    MINIO_ACCESS_KEY: 'k',
    MINIO_SECRET_KEY: 's',
    CONNECTOR_ORIGIN: 'http://connector:8000'
  } as unknown as Env;
  realFetch = globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  sqlite.close();
});

async function getWorkspace(threadId = 'thread-1') {
  return handleWorkspaceGet(
    env,
    makeIdentity(),
    threadId,
    new Request('https://gateway/api/test'),
    new URL('https://gateway/api/test')
  );
}

describe('GET /api/agent/threads/:id/workspace', () => {
  test('empty thread returns no items', async () => {
    await seedThread();
    const res = await getWorkspace();
    expect(res.status).toBe(200);
    expect(((await res.json()) as { data: { items: unknown[] } }).data.items).toEqual([]);
  });

  test('unknown or foreign thread 404s', async () => {
    const missing = await getWorkspace('nope');
    expect(missing.status).toBe(404);
    await seedThread('other');
    const foreign = await handleWorkspaceGet(
      env,
      makeIdentity({ sub: 'u-other' }),
      'other',
      new Request('https://gateway/api/test'),
      new URL('https://gateway/api/test')
    );
    expect(foreign.status).toBe(404);
  });

  test('upload items resolve with index status and sheets', async () => {
    await seedThread();
    const id = await seedUpload({
      name: 'sales.csv',
      mime: 'text/csv',
      kind: 'table',
      schemaJson: JSON.stringify({
        sheets: [
          {
            name: 'S1',
            columns: ['a', 'b'],
            rowCount: 10,
            previewRows: [],
            derivedKey: 'd/S1.parquet'
          }
        ]
      })
    });
    await env.DB.prepare(
      "INSERT INTO thread_items (id, org_id, user_id, thread_id, item_type, ref_id, added_via, in_context, added_at, removed_at) VALUES ('i1', 'org-1', 'u-owner', 'thread-1', 'upload', ?, 'user_upload', 1, ?, NULL)"
    )
      .bind(id, new Date().toISOString())
      .run();
    const res = await getWorkspace();
    const items = ((await res.json()) as { data: { items: Array<Record<string, unknown>> } }).data
      .items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      refId: id,
      itemType: 'upload',
      name: 'sales.csv',
      inContext: true
    });
    expect(items[0]).toHaveProperty('indexStatus', 'none');
    expect(items[0]).toHaveProperty('expiresInDays', null);
  });

  test('dashboard tool refs resolve from message history', async () => {
    await seedThread();
    const callId = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO agent_messages (id, thread_id, role, content, tool_calls_json, created_at) VALUES (?, 'thread-1', 'assistant', 'done', ?, ?)"
    )
      .bind(
        crypto.randomUUID(),
        JSON.stringify([
          {
            id: callId,
            name: 'render_dashboard',
            status: 'complete',
            result: { title: 'Board', charts: 3 },
            args: {}
          }
        ]),
        new Date().toISOString()
      )
      .run();
    await env.DB.prepare(
      "INSERT INTO thread_items (id, org_id, user_id, thread_id, item_type, ref_id, added_via, in_context, added_at, removed_at) VALUES ('i2', 'org-1', 'u-owner', 'thread-1', 'dashboard', ?, 'agent_generated', 1, ?, NULL)"
    )
      .bind(`tool:${callId}`, new Date().toISOString())
      .run();
    const res = await getWorkspace();
    const items = ((await res.json()) as { data: { items: Array<Record<string, unknown>> } }).data
      .items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ title: 'Board', chartCount: 3, dashboardId: null });
  });

  test('dangling refs are skipped', async () => {
    await seedThread();
    await env.DB.prepare(
      "INSERT INTO thread_items (id, org_id, user_id, thread_id, item_type, ref_id, added_via, in_context, added_at, removed_at) VALUES ('i9', 'org-1', 'u-owner', 'thread-1', 'upload', 'missing-file', 'user_upload', 1, ?, NULL)"
    )
      .bind(new Date().toISOString())
      .run();
    const res = await getWorkspace();
    expect(((await res.json()) as { data: { items: unknown[] } }).data.items).toEqual([]);
  });
});

describe('PATCH + DELETE item', () => {
  test('in_context toggle round-trips and unknown ids 404', async () => {
    await seedThread();
    const fileId = await seedUpload({ name: 'a.png', kind: 'image' });
    await env.DB.prepare(
      "INSERT INTO thread_items (id, org_id, user_id, thread_id, item_type, ref_id, added_via, in_context, added_at, removed_at) VALUES ('i1', 'org-1', 'u-owner', 'thread-1', 'upload', ?, 'user_upload', 1, ?, NULL)"
    )
      .bind(fileId, new Date().toISOString())
      .run();
    const off = await handleWorkspacePatchItem(
      env,
      makeIdentity(),
      'thread-1',
      'i1',
      new Request('https://gateway/api/test', {
        method: 'PATCH',
        body: JSON.stringify({ inContext: false })
      })
    );
    expect(off.status).toBe(200);
    expect(((await off.json()) as { data: { inContext: boolean } }).data.inContext).toBe(false);
    const missing = await handleWorkspacePatchItem(
      env,
      makeIdentity(),
      'thread-1',
      'nope',
      new Request('https://gateway/api/test', {
        method: 'PATCH',
        body: JSON.stringify({ inContext: true })
      })
    );
    expect(missing.status).toBe(404);
  });

  test('delete soft-removes and keeps the file', async () => {
    await seedThread();
    const fileId = await seedUpload({ name: 'a.png', kind: 'image' });
    await env.DB.prepare(
      "INSERT INTO thread_items (id, org_id, user_id, thread_id, item_type, ref_id, added_via, in_context, added_at, removed_at) VALUES ('i1', 'org-1', 'u-owner', 'thread-1', 'upload', ?, 'user_upload', 1, ?, NULL)"
    )
      .bind(fileId, new Date().toISOString())
      .run();
    const res = await handleWorkspaceDeleteItem(
      env,
      makeIdentity(),
      'thread-1',
      'i1',
      new Request('https://gateway/api/test', { method: 'DELETE' })
    );
    expect(res.status).toBe(200);
    const row = await env.DB.prepare('SELECT removed_at FROM thread_items WHERE id = ?')
      .bind('i1')
      .first<{ removed_at: string | null }>();
    expect(row?.removed_at).not.toBeNull();
    const file = await env.DB.prepare('SELECT id FROM agent_uploads WHERE id = ?')
      .bind(fileId)
      .first();
    expect(file).not.toBeNull();
    const again = await getWorkspace();
    expect(((await again.json()) as { data: { items: unknown[] } }).data.items).toEqual([]);
  });
});

describe('recordAgentToolItems', () => {
  test('records dashboard + chart items and emits workspace events', async () => {
    await seedThread();
    const emitted: Record<string, unknown>[] = [];
    await recordAgentToolItems(
      env,
      makeIdentity(),
      'thread-1',
      'msg-1',
      [
        {
          id: 'c1',
          name: 'render_dashboard',
          status: 'complete',
          args: {},
          result: {
            title: 'Board',
            charts: 2,
            saved: { dashboardId: 'd9' },
            sections: [
              { title: 'S', status: 'success', chartId: 'ch-1' },
              { title: 'F', status: 'failed' }
            ]
          }
        },
        { id: 'c2', name: 'run_select_query', status: 'complete', args: {}, result: {} }
      ],
      (data) => emitted.push(data)
    );
    const rows = (
      await env.DB.prepare(
        'SELECT item_type, ref_id, added_in_message_id FROM thread_items ORDER BY item_type'
      ).all<{ item_type: string; ref_id: string; added_in_message_id: string | null }>()
    ).results;
    expect(rows).toEqual([
      { item_type: 'chart', ref_id: 'chart:ch-1', added_in_message_id: 'msg-1' },
      { item_type: 'dashboard', ref_id: 'tool:c1', added_in_message_id: 'msg-1' }
    ]);
    expect(emitted.filter((e) => e.type === 'workspace_item_added')).toHaveLength(2);
    expect(emitted[0]).toMatchObject({
      itemType: 'dashboard',
      title: 'Board',
      chartCount: 2,
      dashboardId: 'd9'
    });
  });

  test('upsert revives removed items and resets in_context', async () => {
    await seedThread();
    const id = await upsertThreadItem(env, makeIdentity(), 'thread-1', {
      itemType: 'upload',
      refId: 'f1',
      addedVia: 'user_upload'
    });
    await env.DB.prepare('UPDATE thread_items SET in_context = 0 WHERE id = ?').bind(id).run();
    const id2 = await upsertThreadItem(env, makeIdentity(), 'thread-1', {
      itemType: 'upload',
      refId: 'f1',
      addedVia: 'user_upload'
    });
    expect(id2).toBe(id);
    const row = await env.DB.prepare('SELECT in_context, removed_at FROM thread_items WHERE id = ?')
      .bind(id)
      .first<{ in_context: number; removed_at: string | null }>();
    expect(row?.in_context).toBe(1);
    await handleWorkspaceDeleteItem(
      env,
      makeIdentity(),
      'thread-1',
      id,
      new Request('https://gateway/api/test', { method: 'DELETE' })
    );
    const id3 = await upsertThreadItem(env, makeIdentity(), 'thread-1', {
      itemType: 'upload',
      refId: 'f1',
      addedVia: 'user_upload'
    });
    expect(id3).toBe(id);
    const row2 = await env.DB.prepare(
      'SELECT in_context, removed_at FROM thread_items WHERE id = ?'
    )
      .bind(id)
      .first<{ in_context: number; removed_at: string | null }>();
    expect(row2?.removed_at).toBeNull();
  });
});

describe('POST /api/agent/threads/:id/items', () => {
  test('attaches an owned file as a workspace item', async () => {
    await seedThread();
    const fileId = await seedUpload({ name: 'a.png', kind: 'image', ephemeral: true });
    const res = await (
      await import('./workspace')
    ).handleWorkspaceAttach(
      env,
      makeIdentity(),
      'thread-1',
      new Request('https://gateway/api/test', { method: 'POST', body: JSON.stringify({ fileId }) })
    );
    expect(res.status).toBe(201);
    const payload = (await res.json()) as { data: { itemId: string } };
    expect(typeof payload.data.itemId).toBe('string');
  });

  test('unknown file 404s, foreign thread 404s', async () => {
    await seedThread();
    const missing = await (
      await import('./workspace')
    ).handleWorkspaceAttach(
      env,
      makeIdentity(),
      'thread-1',
      new Request('https://gateway/api/test', {
        method: 'POST',
        body: JSON.stringify({ fileId: crypto.randomUUID() })
      })
    );
    expect(missing.status).toBe(404);
  });
});

describe('GET /api/ai-chat/files/:id/preview', () => {
  async function preview(id: string, query = '') {
    const { handleFilePreview } = await import('./workspace');
    const url = new URL(`https://gateway/api/test${query}`);
    return handleFilePreview(env, makeIdentity(), id, new Request(url, { method: 'GET' }), url);
  }

  test('image returns the content url', async () => {
    const id = await seedUpload({
      name: 'a.png',
      kind: 'image',
      mime: 'image/png',
      ephemeral: true
    });
    const res = await preview(id);
    expect(res.status).toBe(200);
    const data = ((await res.json()) as { data: Record<string, unknown> }).data;
    expect(data).toMatchObject({ kind: 'image', url: `/api/ai-chat/files/${id}/content` });
  });

  test('expired ephemeral file is a 410', async () => {
    const id = await seedUpload({ name: 'a.png', kind: 'image', ephemeral: true });
    await env.DB.prepare('UPDATE agent_uploads SET expires_at = ? WHERE id = ?')
      .bind(new Date(Date.now() - 1000).toISOString(), id)
      .run();
    const res = await preview(id);
    expect(res.status).toBe(410);
  });

  test('table returns capped sample rows', async () => {
    (globalThis as unknown as { fetch: typeof fetch }).fetch = (async () => {
      return new Response(
        JSON.stringify({
          columns: ['a', 'b'],
          column_types: ['integer', 'integer'],
          rows: [[1, 2]],
          rowCount: 2
        }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;
    const id = await seedUpload({
      name: 't.csv',
      mime: 'text/csv',
      kind: 'table',
      schemaJson: JSON.stringify({
        sheets: [{ name: 't', columns: ['a', 'b'], rowCount: 2, previewRows: [], derivedKey: null }]
      })
    });
    const res = await preview(id);
    expect(res.status).toBe(200);
    const data = ((await res.json()) as { data: Record<string, unknown> }).data;
    expect(data).toMatchObject({ kind: 'table', totalRows: 2 });
    expect(data).toHaveProperty('columns', ['a', 'b']);
  });
});

describe('P3 pins via POST items', () => {
  test('knowledge_doc pin resolves in workspace with metadata', async () => {
    await seedThread();
    const fileId = await seedUpload({ name: 'guide.pdf', kind: 'document', ephemeral: false });
    const { handleWorkspaceAttach } = await import('./workspace');
    const res = await handleWorkspaceAttach(
      env,
      makeIdentity(),
      'thread-1',
      new Request('https://gateway/api/test', {
        method: 'POST',
        body: JSON.stringify({ itemType: 'knowledge_doc', ref: fileId })
      })
    );
    expect(res.status).toBe(201);
    const { handleWorkspaceGet } = await import('./workspace');
    const got = await handleWorkspaceGet(
      env,
      makeIdentity(),
      'thread-1',
      new Request('https://gateway/api/test'),
      new URL('https://gateway/api/test')
    );
    const payload = (await got.json()) as {
      data: { items: { itemType: string; refId: string }[] };
    };
    const pinned = payload.data.items.find((i) => i.itemType === 'knowledge_doc');
    expect(pinned?.refId).toBe(fileId);
  });

  test("other users' docs cannot be pinned", async () => {
    await seedThread();
    const fileId = await seedUpload({ name: 'priv.pdf', kind: 'document', ephemeral: true });
    const { handleWorkspaceAttach } = await import('./workspace');
    const res = await handleWorkspaceAttach(
      env,
      makeIdentity({ sub: 'u-other' }),
      'thread-1',
      new Request('https://gateway/api/test', {
        method: 'POST',
        body: JSON.stringify({ itemType: 'knowledge_doc', ref: fileId })
      })
    );
    // thread-1 belongs to u-owner, so the thread lookup itself 404s first.
    expect([403, 404]).toContain(res.status);
  });

  test('db_table pin without access is refused', async () => {
    await seedThread();
    const { handleWorkspaceAttach } = await import('./workspace');
    const res = await handleWorkspaceAttach(
      env,
      makeIdentity(),
      'thread-1',
      new Request('https://gateway/api/test', {
        method: 'POST',
        body: JSON.stringify({
          itemType: 'db_table',
          ref: { dataConnectionId: 'nope', database: 'db', table: 't' }
        })
      })
    );
    expect(res.status).toBe(403);
  });

  test('delete removes only the pin, not the file', async () => {
    await seedThread();
    const fileId = await seedUpload({ name: 'k.pdf', kind: 'document', ephemeral: false });
    const { handleWorkspaceAttach, handleWorkspaceDeleteItem } = await import('./workspace');
    const attached = await handleWorkspaceAttach(
      env,
      makeIdentity(),
      'thread-1',
      new Request('https://gateway/api/test', {
        method: 'POST',
        body: JSON.stringify({ itemType: 'knowledge_doc', ref: fileId })
      })
    );
    const { itemId } = ((await attached.json()) as { data: { itemId: string } }).data;
    const del = await handleWorkspaceDeleteItem(
      env,
      makeIdentity(),
      'thread-1',
      itemId,
      new Request('https://gateway/api/test', { method: 'DELETE' })
    );
    expect(del.status).toBe(200);
    const stillThere = await env.DB.prepare('SELECT id FROM agent_uploads WHERE id = ?')
      .bind(fileId)
      .first<{ id: string }>();
    expect(stillThere?.id).toBe(fileId);
  });
});

describe('P3 extend + recent', () => {
  test('extend slides expiry and reports atCap at the 90-day bound', async () => {
    await seedThread();
    const created = new Date(Date.now() - 50 * 86400000).toISOString();
    const fileId = await seedUpload({ name: 'e.pdf', kind: 'document', ephemeral: true });
    await env.DB.prepare('UPDATE agent_uploads SET created_at = ? WHERE id = ?')
      .bind(created, fileId)
      .run();
    const { handleWorkspaceAttach, handleWorkspaceExtendItem } = await import('./workspace');
    const attached = await handleWorkspaceAttach(
      env,
      makeIdentity(),
      'thread-1',
      new Request('https://gateway/api/test', { method: 'POST', body: JSON.stringify({ fileId }) })
    );
    const { itemId } = ((await attached.json()) as { data: { itemId: string } }).data;
    // Attach slides expiry unconditionally to min(now+30d, created+90d), so
    // pin expires_at to now+5d *after* attaching: the first manual extend
    // below must find room to slide (same-millisecond attach/extend would
    // otherwise tie atCap). The 90-day cap assertion afterwards is unaffected.
    await env.DB.prepare('UPDATE agent_uploads SET expires_at = ? WHERE id = ?')
      .bind(new Date(Date.now() + 5 * 86400000).toISOString(), fileId)
      .run();
    const first = await handleWorkspaceExtendItem(
      env,
      makeIdentity(),
      'thread-1',
      itemId,
      new Request('https://gateway/api/test', { method: 'POST' })
    );
    const p1 = (await first.json()) as { data: { extended: boolean; atCap: boolean } };
    expect(p1.data.extended).toBe(true);
    const capIso = new Date(Date.parse(created) + 90 * 86400000).toISOString();
    await env.DB.prepare('UPDATE agent_uploads SET expires_at = ? WHERE id = ?')
      .bind(capIso, fileId)
      .run();
    const second = await handleWorkspaceExtendItem(
      env,
      makeIdentity(),
      'thread-1',
      itemId,
      new Request('https://gateway/api/test', { method: 'POST' })
    );
    const p2 = (await second.json()) as { data: { extended: boolean; atCap: boolean } };
    expect(p2.data).toMatchObject({ extended: false, atCap: true });
  });

  test('recent lists live files excluding this thread', async () => {
    await seedThread();
    const a = await seedUpload({ name: 'a.pdf', kind: 'document', ephemeral: true });
    const b = await seedUpload({ name: 'b.pdf', kind: 'document', ephemeral: true });
    const { handleWorkspaceAttach } = await import('./workspace');
    await handleWorkspaceAttach(
      env,
      makeIdentity(),
      'thread-1',
      new Request('https://gateway/api/test', {
        method: 'POST',
        body: JSON.stringify({ fileId: a })
      })
    );
    const { handleRecentUploads } = await import('./session-pins');
    const res = await handleRecentUploads(
      env,
      makeIdentity(),
      new Request('https://gateway/api/test', { method: 'GET' }),
      new URL('https://gateway/api/test?threadId=thread-1')
    );
    const payload = (await res.json()) as { data: { files: { fileId: string }[] } };
    const ids = payload.data.files.map((f) => f.fileId);
    expect(ids).toContain(b);
    expect(ids).not.toContain(a);
  });
});

describe('F4 selectDigestRetries gating', () => {
  test('pending retries, failed respects cap + next_retry, cap limits per call', async () => {
    const { selectDigestRetries } = await import('./workspace');
    const { DIGEST_GET_ENQUEUE_CAP, DIGEST_MAX_AUTO_ATTEMPTS } =
      await import('../agents/file-digest');
    const now = Date.now();
    const up = (refId: string, extra: Record<string, unknown> = {}) => ({
      itemType: 'upload' as const,
      refId,
      digestJson: null,
      digestStatus: 'pending' as string | null,
      digestAttempts: null,
      digestNextRetryAt: null,
      ...extra
    });
    // pending always eligible
    expect(selectDigestRetries([up('a')], now)).toEqual(['a']);
    // ready/hydrated never
    expect(selectDigestRetries([up('a', { digestStatus: 'ready' })], now)).toEqual([]);
    expect(selectDigestRetries([up('a', { digestJson: '{}' })], now)).toEqual([]);
    // failed over cap skipped
    expect(
      selectDigestRetries(
        [up('a', { digestStatus: 'failed', digestAttempts: DIGEST_MAX_AUTO_ATTEMPTS })],
        now
      )
    ).toEqual([]);
    // failed with future next_retry skipped; past due retried
    expect(
      selectDigestRetries(
        [
          up('a', {
            digestStatus: 'failed',
            digestAttempts: 1,
            digestNextRetryAt: new Date(now + 60000).toISOString()
          })
        ],
        now
      )
    ).toEqual([]);
    expect(
      selectDigestRetries(
        [
          up('a', {
            digestStatus: 'failed',
            digestAttempts: 1,
            digestNextRetryAt: new Date(now - 1000).toISOString()
          })
        ],
        now
      )
    ).toEqual(['a']);
    // single-call cap
    const many = Array.from({ length: DIGEST_GET_ENQUEUE_CAP + 3 }, (_, i) => up(`f${i}`));
    expect(selectDigestRetries(many, now)).toHaveLength(DIGEST_GET_ENQUEUE_CAP);
    // non-upload items ignored
    expect(selectDigestRetries([{ itemType: 'dashboard', refId: 'db:1' } as never], now)).toEqual(
      []
    );
  });
});

describe('F4 POST items/:itemId/retry-digest', () => {
  test('resets the streak and re-runs; cross-user 404s', async () => {
    await seedThread();
    // Table digests need no connector, so the forced rebuild settles fast.
    const fileId = await seedUpload({
      name: 'r.xlsx',
      kind: 'table',
      ephemeral: true,
      schemaJson: JSON.stringify({
        sheets: [{ name: 'S', columns: ['a'], rowCount: 1, previewRows: [{ a: 1 }] }]
      })
    });
    await env.DB.prepare(
      'UPDATE agent_uploads SET digest_status = ?, digest_attempts = ?, digest_next_retry_at = ? WHERE id = ?'
    )
      .bind('failed', 8, new Date(Date.now() + 3600000).toISOString(), fileId)
      .run();
    const { handleWorkspaceAttach, handleWorkspaceRetryDigest } = await import('./workspace');
    const attached = await handleWorkspaceAttach(
      env,
      makeIdentity(),
      'thread-1',
      new Request('https://gateway/api/test', { method: 'POST', body: JSON.stringify({ fileId }) })
    );
    expect(attached.status).toBe(201);
    const { itemId } = ((await attached.json()) as { data: { itemId: string } }).data;
    const res = await handleWorkspaceRetryDigest(
      env,
      makeIdentity(),
      'thread-1',
      itemId,
      new Request('https://gateway/api/test', { method: 'POST' })
    );
    expect(res.status).toBe(200);
    // The forced rebuild runs detached — poll until it settles.
    let row: { s: string; a: number; n: string | null } | null = null;
    for (let i = 0; i < 100; i += 1) {
      row = await env.DB.prepare(
        'SELECT digest_status AS s, digest_attempts AS a, digest_next_retry_at AS n FROM agent_uploads WHERE id = ?'
      )
        .bind(fileId)
        .first<{ s: string; a: number; n: string | null }>();
      if (row?.s === 'ready') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(row?.s).toBe('ready');
    expect(row?.a).toBe(0);
    expect(row?.n).toBeNull();
    const other = await handleWorkspaceRetryDigest(
      env,
      makeIdentity({ sub: 'u-other' }),
      'thread-1',
      itemId,
      new Request('https://gateway/api/test', { method: 'POST' })
    );
    expect(other.status).toBe(404);
  });

  test('missing item or non-upload item 404s', async () => {
    await seedThread();
    const { handleWorkspaceRetryDigest } = await import('./workspace');
    const missing = await handleWorkspaceRetryDigest(
      env,
      makeIdentity(),
      'thread-1',
      'nope',
      new Request('https://gateway/api/test', { method: 'POST' })
    );
    expect(missing.status).toBe(404);
    // dashboard item (pinned below) is not retryable
    await env.DB.prepare(
      "INSERT INTO thread_items (id, org_id, user_id, thread_id, item_type, ref_id, added_via, in_context, added_at, removed_at) VALUES ('db1','org-1','u-owner','thread-1','dashboard','db:x','agent_generated',1,?,NULL)"
    )
      .bind(new Date().toISOString())
      .run();
    const wrong = await handleWorkspaceRetryDigest(
      env,
      makeIdentity(),
      'thread-1',
      'db1',
      new Request('https://gateway/api/test', { method: 'POST' })
    );
    expect(wrong.status).toBe(404);
  });
});

describe('2.0 repro: failed render_dashboard must not create workspace items', () => {
  test('failed + successful calls in one round yield exactly one dashboard item', async () => {
    await seedThread();
    const emitted: Record<string, unknown>[] = [];
    await recordAgentToolItems(
      env,
      makeIdentity(),
      'thread-1',
      'msg-1',
      [
        {
          id: 'call-fail',
          name: 'render_dashboard',
          status: 'complete',
          args: { dsl: { title: 'Bad', sections: [{ type: 'chart' }] } },
          result: { error: 'Invalid dashboard: section 0 …' }
        },
        {
          id: 'call-ok',
          name: 'render_dashboard',
          status: 'complete',
          args: {},
          result: { title: 'Good Board', charts: 2, dsl: { title: 'Good Board', sections: [] } }
        }
      ],
      (data) => emitted.push(data)
    );
    const rows = (
      await env.DB.prepare('SELECT ref_id FROM thread_items ORDER BY ref_id').all<{
        ref_id: string;
      }>()
    ).results;
    expect(rows.map((r) => r.ref_id)).toEqual(['tool:call-ok']);
    expect(emitted.filter((e) => e.type === 'workspace_item_added')).toHaveLength(1);
  });

  test('resolveDashboardItem hides calls whose result is invalid', async () => {
    await seedThread();
    const { upsertThreadItem } = await import('./thread-items');
    await upsertThreadItem(env, makeIdentity(), 'thread-1', {
      itemType: 'dashboard',
      refId: 'tool:call-bad',
      addedVia: 'agent_generated',
      addedInMessageId: 'm1'
    });
    await env.DB.prepare(
      "INSERT INTO agent_messages (id, thread_id, role, content, tool_calls_json, created_at) VALUES (?, 'thread-1', 'assistant', 'done', ?, ?)"
    )
      .bind(
        'm1',
        JSON.stringify([
          {
            id: 'call-bad',
            name: 'render_dashboard',
            status: 'complete',
            args: { dsl: { nope: 1 } },
            result: { error: 'Invalid dashboard' }
          }
        ]),
        new Date().toISOString()
      )
      .run();
    const { resolveWorkspaceItems } = await import('./thread-items');
    const items = await resolveWorkspaceItems(env, makeIdentity(), 'thread-1');
    expect(items.filter((i) => i.itemType === 'dashboard')).toEqual([]);
  });
});

describe('2.2: no duplicate items for the same call', () => {
  test('recording the same toolCalls twice keeps a single row', async () => {
    await seedThread();
    const emitted: Record<string, unknown>[] = [];
    const calls = [
      {
        id: 'c1',
        name: 'render_dashboard',
        status: 'complete',
        args: {},
        result: {
          title: 'B',
          charts: 1,
          dsl: { title: 'B', sections: [] },
          sections: [{ title: 'S', status: 'success', chartId: 'ch-9' }]
        }
      }
    ];
    await recordAgentToolItems(env, makeIdentity(), 'thread-1', 'msg-1', calls, (d) =>
      emitted.push(d)
    );
    await recordAgentToolItems(env, makeIdentity(), 'thread-1', 'msg-1', calls, (d) =>
      emitted.push(d)
    );
    const n = (await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM thread_items WHERE ref_id = 'tool:c1'"
    ).first<{ n: number }>())!;
    expect(n.n).toBe(1);
    expect(emitted.filter((e) => e.type === 'workspace_item_added')).toHaveLength(4);
  });
});

describe('2.2: superseded renders record only the last valid board', () => {
  test('success + fixed re-render yields one dashboard item (charts from both persist)', async () => {
    await seedThread();
    const emitted: Record<string, unknown>[] = [];
    await recordAgentToolItems(
      env,
      makeIdentity(),
      'thread-1',
      'msg-1',
      [
        {
          id: 'call-a',
          name: 'render_dashboard',
          status: 'complete',
          args: {},
          result: {
            title: 'V1',
            charts: 1,
            dsl: { title: 'V1', sections: [] },
            sections: [{ title: 'S1', status: 'success', chartId: 'ch-a' }]
          }
        },
        {
          id: 'call-b',
          name: 'render_dashboard',
          status: 'complete',
          args: {},
          result: {
            title: 'V2',
            charts: 1,
            dsl: { title: 'V2', sections: [] },
            sections: [{ title: 'S2', status: 'success', chartId: 'ch-b' }]
          }
        }
      ],
      (data) => emitted.push(data)
    );
    const rows = (
      await env.DB.prepare(
        'SELECT item_type, ref_id FROM thread_items ORDER BY item_type, ref_id'
      ).all<{ item_type: string; ref_id: string }>()
    ).results;
    expect(rows.filter((r) => r.item_type === 'dashboard').map((r) => r.ref_id)).toEqual([
      'tool:call-b'
    ]);
    expect(
      rows
        .filter((r) => r.item_type === 'chart')
        .map((r) => r.ref_id)
        .sort()
    ).toEqual(['chart:ch-a', 'chart:ch-b']);
    expect(
      emitted.filter(
        (e) =>
          e.type === 'workspace_item_added' && (e as { itemType?: string }).itemType === 'dashboard'
      )
    ).toHaveLength(1);
  });
});

describe('Batch App-3: unified app workspace items', () => {
  test('failed render_app creates nothing; two valid calls yield one app item (last wins)', async () => {
    await seedThread();
    const emitted: Record<string, unknown>[] = [];
    await recordAgentToolItems(
      env,
      makeIdentity(),
      'thread-1',
      'msg-1',
      [
        {
          id: 'call-fail',
          name: 'render_app',
          status: 'complete',
          args: {},
          result: { ok: false, error: 'bad spec' }
        },
        {
          id: 'call-a',
          name: 'render_app',
          status: 'complete',
          args: {},
          result: {
            ok: true,
            appId: 'app-a',
            versionNo: 1,
            title: 'A',
            kind: 'custom',
            spec: { source: '<html>a</html>' }
          }
        },
        {
          id: 'call-b',
          name: 'patch_app',
          status: 'complete',
          args: {},
          result: {
            ok: true,
            appId: 'app-b',
            versionNo: 2,
            title: 'B',
            kind: 'chart',
            spec: { source: '<html>b</html>' }
          }
        }
      ],
      (data) => emitted.push(data)
    );
    const rows = (
      await env.DB.prepare('SELECT ref_id FROM thread_items ORDER BY ref_id').all<{
        ref_id: string;
      }>()
    ).results;
    expect(rows.map((r) => r.ref_id)).toEqual(['app:app-b']);
    expect(emitted.filter((e) => e.type === 'workspace_item_added')).toHaveLength(1);
  });

  test('resolveAppItem reads the persisted row; deleted apps resolve to nothing', async () => {
    await seedThread();
    const now = new Date().toISOString();
    await env.DB.prepare(
      "INSERT INTO apps (id, org_id, user_id, title, kind, status, spec_json, created_at, updated_at) VALUES ('app-1', 'org-1', 'u-owner', 'Board', 'custom', 'draft', '{}', ?, ?)"
    )
      .bind(now, now)
      .run();
    await env.DB.prepare(
      "INSERT INTO app_versions (id, app_id, version_no, spec_json, state, created_by, created_at) VALUES ('v1', 'app-1', 1, '{}', 'draft', 'u-owner', ?)"
    )
      .bind(now)
      .run();
    await env.DB.prepare(
      "INSERT INTO resource_permissions (id, resource_type, resource_id, org_id, owner_user_id, scope, shared_with_users, created_at, updated_at) VALUES ('rp-1', 'app', 'app-1', 'org-1', 'u-owner', 'personal', '[]', ?, ?)"
    )
      .bind(now, now)
      .run();
    const { upsertThreadItem, resolveWorkspaceItems } = await import('./thread-items');
    await upsertThreadItem(env, makeIdentity(), 'thread-1', {
      itemType: 'app',
      refId: 'app:app-1',
      addedVia: 'agent_generated',
      addedInMessageId: 'm1'
    });
    const items = await resolveWorkspaceItems(env, makeIdentity(), 'thread-1');
    const apps = items.filter((i) => i.itemType === 'app');
    expect(apps).toHaveLength(1);
    expect((apps[0] as { appId: string; versionNo: number; kind: string }).appId).toBe('app-1');
    expect((apps[0] as { appId: string; versionNo: number; kind: string }).versionNo).toBe(1);
    await env.DB.prepare('DELETE FROM apps WHERE id = ?').bind('app-1').run();
    const after = await resolveWorkspaceItems(env, makeIdentity(), 'thread-1');
    expect(after.filter((i) => i.itemType === 'app')).toEqual([]);
  });
});
