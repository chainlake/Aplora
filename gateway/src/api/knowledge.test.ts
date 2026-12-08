// Integration tests for the Knowledge endpoints (Phase 1): unified list,
// detail, content, usages, reindex, save, batch, multi-upload. Uses
// bun:sqlite; S3 + connector/vision fetch are stubbed.

import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { __setS3ClientForTests, __setDocumentAutoIndexForTests } from './agent-files';
import { handleKnowledge } from './knowledge';
import type { Env, Identity } from '../types';

const AGENT_UPLOADS_DDL = `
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
  visibility TEXT NOT NULL DEFAULT 'organization',
  dedup_key TEXT,
  superseded_by TEXT,
  folder_id TEXT,
  description TEXT,
  UNIQUE (org_id, storage_key)
);
CREATE TABLE IF NOT EXISTS knowledge_bindings (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'removed')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(org_id, file_id)
);
CREATE TABLE IF NOT EXISTS volume_folders (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  parent_id TEXT,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(org_id, path)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_agent_uploads_dedup ON agent_uploads (dedup_key) WHERE dedup_key IS NOT NULL;`;

const DOCUMENTS_DDL = `
CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  title TEXT NOT NULL,
  mime TEXT NOT NULL DEFAULT 'application/octet-stream',
  parsed_uri TEXT,
  parsed_md_uri TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  parser_version TEXT,
  chunk_count INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  doc_meta TEXT,
  quality TEXT NOT NULL DEFAULT 'enhanced',
  enhance_status TEXT NOT NULL DEFAULT 'none',
  enhance_error TEXT,
  enhance_attempts INTEGER NOT NULL DEFAULT 0,
  caption_status TEXT NOT NULL DEFAULT 'ok',
  caption_error TEXT,
  not_before_at TEXT,
  busy_strikes INTEGER NOT NULL DEFAULT 0,
  ocr_requested INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS document_chunks (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  content TEXT NOT NULL,
  heading_path TEXT,
  page_start INTEGER,
  page_end INTEGER,
  embedding TEXT,
  created_at TEXT NOT NULL
);`;

const USAGES_DDL = `
CREATE TABLE IF NOT EXISTS agent_threads (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tool_calls (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  input_params_json TEXT,
  output_summary TEXT,
  linked_query_id TEXT,
  linked_chart_id TEXT,
  status TEXT NOT NULL,
  duration_ms INTEGER,
  token_cost INTEGER,
  created_at TEXT NOT NULL
);`;

function buildD1(sqlite: Database) {
  function prepare(sql: string) {
    function makeBound(args: unknown[]) {
      return {
        async first<T>(): Promise<T | null> {
          const row = sqlite.prepare(sql).get(...(args as never[]));
          return (row ?? null) as T | null;
        },
        async all<T>(): Promise<{ results: T[] }> {
          const rows = sqlite.prepare(sql).all(...(args as never[]));
          return { results: rows as T[] };
        },
        async run(): Promise<{ meta: { changes: number } }> {
          const result = sqlite.prepare(sql).run(...(args as never[]));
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
    async batch(statements: D1PreparedStatement[]): Promise<unknown[]> {
      const results: unknown[] = [];
      for (const stmt of statements as Array<{ run: () => Promise<unknown> }>) {
        results.push(await stmt.run());
      }
      return results;
    },
    prepare
  } as unknown as D1Database;
}

let sqlite: Database;
let env: Env;

function makeIdentity(): Identity {
  return {
    sub: 'u-owner',
    orgId: 'org-1',
    organizationId: 'org-1',
    organizationRole: 'org:member',
    platformRole: 'user',
    exp: Math.floor(Date.now() / 1000) + 60
  };
}

const future = () => new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

async function seedUpload(opts: {
  id?: string;
  name?: string;
  mime?: string;
  kind?: string;
  ephemeral?: boolean;
  source?: string;
  schemaJson?: string | null;
}): Promise<string> {
  const id = opts.id ?? crypto.randomUUID();
  const now = new Date().toISOString();
  await env.DB.prepare(
    'INSERT INTO agent_uploads (id, org_id, user_id, name, mime, size_bytes, storage_key, kind, status, schema_json, expires_at, created_at, source, is_ephemeral) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  )
    .bind(
      id,
      'org-1',
      'u-owner',
      opts.name ?? 'doc.pdf',
      opts.mime ?? 'application/pdf',
      100,
      `k/${id}`,
      opts.kind ?? 'document',
      'ready',
      opts.schemaJson ?? null,
      future(),
      now,
      opts.source ?? 'api',
      opts.ephemeral ? 1 : 0
    )
    .run();
  return id;
}

async function seedDocument(fileId: string, status = 'ready', error: string | null = null): Promise<string> {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await env.DB.prepare(
    'INSERT INTO documents (id, org_id, user_id, file_id, title, mime, status, chunk_count, error, attempts, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  )
    .bind(id, 'org-1', 'u-owner', fileId, 'doc.pdf', 'application/pdf', status, 2, error, 0, now, now)
    .run();
  return id;
}

function stubS3() {
  __setS3ClientForTests({
    async send(command: any): Promise<any> {
      if (command.constructor.name === 'PutObjectCommand') return {};
      if (command.constructor.name === 'DeleteObjectCommand') return {};
      throw new Error(`unexpected S3 command: ${command.constructor.name}`);
    }
  });
}

beforeEach(() => {
  sqlite = new Database(':memory:');
  sqlite.exec(AGENT_UPLOADS_DDL);
  sqlite.exec(DOCUMENTS_DDL);
  sqlite.exec(USAGES_DDL);
  env = {
    DB: buildD1(sqlite),
    MINIO_ENDPOINT: 'http://minio.test:9000',
    MINIO_BUCKET: 'chainlake-agent-files',
    MINIO_ACCESS_KEY: 'test-key',
    MINIO_SECRET_KEY: 'test-secret',
    AI_GATEWAY_ACCOUNT_ID: 'acct-123',
    WORKERS_AI_TOKEN: 'workers-token'
  } as Env;
  __setDocumentAutoIndexForTests(false);
  stubS3();
});

afterEach(() => {
  __setS3ClientForTests(undefined);
  __setDocumentAutoIndexForTests(true);
  sqlite.close();
});

function get(path: string) {
  return handleKnowledge(env, makeIdentity(), new Request('https://gateway/api/test'), new URL(`https://gateway${path}`));
}

describe('GET /api/knowledge/files', () => {
  test('lists all kinds with derived usage mode, hides ephemeral by default', async () => {
    const doc = await seedUpload({ name: 'a.pdf' });
    await seedDocument(doc);
    await seedUpload({ name: 'b.csv', mime: 'text/csv', kind: 'table' });
    await seedUpload({ name: 'c.png', mime: 'image/png', kind: 'image' });
    await seedUpload({ name: 'tmp.pdf', ephemeral: true });

    const res = await get('/api/knowledge/files');
    expect(res.status).toBe(200);
    const data = (await res.json()).data as {
      files: Array<{ fileId: string; usageMode: string; status: string }>;
      summary: { total: number; processing: number; failed: number; storageBytes: number };
    };
    expect(data.files).toHaveLength(3);
    const byId = new Map(data.files.map((f) => [f.fileId, f]));
    expect(byId.get(doc)?.usageMode).toBe('search');
    expect(byId.get(doc)?.status).toBe('ready');
    expect(data.summary.total).toBe(3);
    expect(data.summary.storageBytes).toBe(300);

    const withEphemeral = await get('/api/knowledge/files?includeEphemeral=1');
    expect(((await withEphemeral.json()).data as { files: unknown[] }).files).toHaveLength(4);
  });

  test('kind/status/q filters compose', async () => {
    const bad = await seedUpload({ name: 'broken.pdf' });
    await seedDocument(bad, 'failed', 'boom');
    await seedUpload({ name: 'sales.csv', mime: 'text/csv', kind: 'table' });

    const failed = (await (await get('/api/knowledge/files?status=failed')).json()).data as { files: Array<{ fileId: string }> };
    expect(failed.files.map((f) => f.fileId)).toEqual([bad]);

    const tables = (await (await get('/api/knowledge/files?kind=table')).json()).data as { files: Array<{ name: string }> };
    expect(tables.files.map((f) => f.name)).toEqual(['sales.csv']);

    const queried = (await (await get('/api/knowledge/files?q=broken')).json()).data as { files: Array<{ name: string }> };
    expect(queried.files.map((f) => f.name)).toEqual(['broken.pdf']);
  });
});

describe('detail/content/usages', () => {
  test('detail carries sheets, source and ephemeral flags', async () => {
    const id = await seedUpload({
      name: 's.csv',
      mime: 'text/csv',
      kind: 'table',
      source: 'knowledge_page',
      schemaJson: JSON.stringify({ sheets: [{ name: 's', columns: ['a'], rowCount: 3, previewRows: [[1]], derivedKey: null }] })
    });
    const data = ((await (await get(`/api/knowledge/files/${id}`)).json()).data ?? {}) as {
      rowCount: number;
      source: string;
      isEphemeral: boolean;
      usageMode: string;
    };
    expect(data.rowCount).toBe(3);
    expect(data.source).toBe('knowledge_page');
    expect(data.isEphemeral).toBe(false);
    expect(data.usageMode).toBe('query');
  });

  test('content serves sheets for tables, pending for unindexed docs', async () => {
    const table = await seedUpload({
      name: 't.csv',
      mime: 'text/csv',
      kind: 'table',
      schemaJson: JSON.stringify({ sheets: [{ name: 't', columns: ['a'], rowCount: 1, previewRows: [[7]], derivedKey: null }] })
    });
    const tdata = (await (await get(`/api/knowledge/files/${table}/content`)).json()).data as {
      kind: string;
      sheets: Array<{ previewRows: unknown[][] }>;
    };
    expect(tdata.kind).toBe('table');
    expect(tdata.sheets[0]!.previewRows).toEqual([[7]]);

    const doc = await seedUpload({ name: 'n.pdf' });
    const ddata = (await (await get(`/api/knowledge/files/${doc}/content`)).json()).data as { state: string; chunks: unknown[] };
    expect(ddata.state).toBe('pending');
    expect(ddata.chunks).toEqual([]);
  });

  test('usages reads tool_calls referencing the file', async () => {
    const file = await seedUpload({ name: 'u.pdf' });
    const now = new Date().toISOString();
    await env.DB.prepare(
      'INSERT INTO agent_threads (id, org_id, user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
      .bind('thread-1', 'org-1', 'u-owner', 'Revenue chat', now, now)
      .run();
    await env.DB.prepare(
      "INSERT INTO tool_calls (id, org_id, session_id, tool_name, input_params_json, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
    )
      .bind('tc-1', 'org-1', 'thread-1', 'search_knowledge', JSON.stringify({ query: 'x', documentId: file }), 'success', now)
      .run();
    const data = (await (await get(`/api/knowledge/files/${file}/usages`)).json()).data as {
      usages: Array<{ threadId: string; threadTitle: string; toolName: string }>;
    };
    expect(data.usages).toHaveLength(1);
    expect(data.usages[0]).toMatchObject({ threadId: 'thread-1', threadTitle: 'Revenue chat', toolName: 'search_knowledge' });
  });
});

describe('by-table lookup', () => {  test('resolves single- and multi-sheet table names to files', async () => {
    const single = await seedUpload({
      name: 'sales.csv',
      mime: 'text/csv',
      kind: 'table',
      schemaJson: JSON.stringify({ sheets: [{ name: 'sales', columns: ['a'], rowCount: 1, previewRows: [[1]], derivedKey: null }] })
    });
    // table_slug is normally minted at upload; set it directly here.
    await env.DB.prepare('UPDATE agent_uploads SET table_slug = ? WHERE id = ?').bind('sales', single).run();
    const multi = await seedUpload({
      name: 'wb.xlsx',
      mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      kind: 'table',
      schemaJson: JSON.stringify({
        sheets: [
          { name: 'Sheet1', columns: ['a'], rowCount: 1, previewRows: [[1]], derivedKey: 'derived/org-1/wb/sheet1.parquet' },
          { name: 'Sheet2', columns: ['b'], rowCount: 2, previewRows: [[2]], derivedKey: null }
        ]
      })
    });
    await env.DB.prepare('UPDATE agent_uploads SET table_slug = ? WHERE id = ?').bind('wb', multi).run();

    const one = await handleKnowledge(
      env,
      makeIdentity(),
      new Request('https://gateway/api/test'),
      new URL('https://gateway/api/knowledge/files/by-table/sales')
    );
    expect(((await one.json()).data as { fileId: string }).fileId).toBe(single);

    const two = await handleKnowledge(
      env,
      makeIdentity(),
      new Request('https://gateway/api/test'),
      new URL('https://gateway/api/knowledge/files/by-table/wb__sheet1')
    );
    expect(((await two.json()).data as { fileId: string }).fileId).toBe(multi);

    // Second sheet falls back to the sanitized sheet name.
    const three = await handleKnowledge(
      env,
      makeIdentity(),
      new Request('https://gateway/api/test'),
      new URL('https://gateway/api/knowledge/files/by-table/wb__Sheet2')
    );
    expect(((await three.json()).data as { fileId: string }).fileId).toBe(multi);

    const missing = await handleKnowledge(
      env,
      makeIdentity(),
      new Request('https://gateway/api/test'),
      new URL('https://gateway/api/knowledge/files/by-table/nope')
    );
    expect(missing.status).toBe(404);
  });
});

describe('save/reindex/delete/batch', () => {  test('save promotes an ephemeral file', async () => {
    const id = await seedUpload({ name: 'e.pdf', ephemeral: true });
    const res = await handleKnowledge(
      env,
      makeIdentity(),
      new Request('https://gateway/api/test', { method: 'POST' }),
      new URL(`https://gateway/api/knowledge/files/${id}/save`)
    );
    expect(res.status).toBe(200);
    const row = await env.DB.prepare('SELECT is_ephemeral FROM agent_uploads WHERE id = ?').bind(id).first<{ is_ephemeral: number }>();
    expect(row?.is_ephemeral).toBe(0);
    const listed = (await (await get('/api/knowledge/files')).json()).data as { files: Array<{ fileId: string }> };
    expect(listed.files.map((f) => f.fileId)).toContain(id);
  });

  async function saveFile(id: string) {
    const res = await handleKnowledge(
      env,
      makeIdentity(),
      new Request('https://gateway/api/test', { method: 'POST' }),
      new URL(`https://gateway/api/knowledge/files/${id}/save`)
    );
    expect(res.status).toBe(200);
    return (await res.json()).data as { fileId: string; isEphemeral: boolean; indexStatus: string };
  }

  test('save indexes an unindexed ephemeral document once, then stays put', async () => {
    const id = await seedUpload({ name: 'e2.pdf', ephemeral: true });
    const first = await saveFile(id);
    expect(first.isEphemeral).toBe(false);
    expect(first.indexStatus).toBe('indexing');
    const row = await env.DB.prepare('SELECT status, attempts, updated_at AS updatedAt FROM documents WHERE file_id = ?')
      .bind(id)
      .first<{ status: string; attempts: number; updatedAt: string }>();
    expect(row?.status).toBe('parsing');
    // Second save while the run is in flight: no reset, no duplicate.
    const second = await saveFile(id);
    expect(second.indexStatus).toBe('indexing');
    const again = await env.DB.prepare('SELECT status, attempts, updated_at AS updatedAt FROM documents WHERE file_id = ?')
      .bind(id)
      .first<{ status: string; attempts: number; updatedAt: string }>();
    expect(again?.status).toBe('parsing');
    expect(again?.attempts).toBe(0);
    expect(again?.updatedAt).toBe(row?.updatedAt);
  });

  test('save on a ready document does not re-index', async () => {
    const id = await seedUpload({ name: 'e3.pdf', ephemeral: true });
    await seedDocument(id, 'ready');
    const before = await env.DB.prepare('SELECT updated_at AS updatedAt FROM documents WHERE file_id = ?')
      .bind(id)
      .first<{ updatedAt: string }>();
    const saved = await saveFile(id);
    expect(saved.indexStatus).toBe('ready');
    const after = await env.DB.prepare('SELECT status, updated_at AS updatedAt FROM documents WHERE file_id = ?')
      .bind(id)
      .first<{ status: string; updatedAt: string }>();
    expect(after?.status).toBe('ready');
    expect(after?.updatedAt).toBe(before?.updatedAt);
  });

  test('save on a table flips the flag without indexing', async () => {
    const id = await seedUpload({ name: 't.csv', kind: 'table', mime: 'text/csv', ephemeral: true });
    const saved = await saveFile(id);
    expect(saved.isEphemeral).toBe(false);
    expect(saved.indexStatus).toBe('none');
    const row = await env.DB.prepare('SELECT id FROM documents WHERE file_id = ?').bind(id).first();
    expect(row).toBeNull();
  });

  test('reindex refuses ephemeral uploads until they are saved', async () => {
    const id = await seedUpload({ name: 'eph.pdf', ephemeral: true });
    const res = await handleKnowledge(
      env,
      makeIdentity(),
      new Request('https://gateway/api/test', { method: 'POST' }),
      new URL(`https://gateway/api/knowledge/files/${id}/reindex`)
    );
    expect(res.status).toBe(400);
    const row = await env.DB.prepare('SELECT id FROM documents WHERE file_id = ?').bind(id).first();
    expect(row).toBeNull();
  });

  test('reindex on a document delegates to the text pipeline', async () => {
    const id = await seedUpload({ name: 'r.pdf' });
    const res = await handleKnowledge(
      env,
      makeIdentity(),
      new Request('https://gateway/api/test', { method: 'POST' }),
      new URL(`https://gateway/api/knowledge/files/${id}/reindex`)
    );
    expect(res.status).toBe(202);
    const row = await env.DB.prepare('SELECT status FROM documents WHERE file_id = ?').bind(id).first<{ status: string }>();
    expect(row?.status).toBe('parsing');
  });

  test('delete and batch delete remove rows', async () => {
    const a = await seedUpload({ name: 'da.pdf' });
    const b = await seedUpload({ name: 'db.pdf' });
    const del = await handleKnowledge(
      env,
      makeIdentity(),
      new Request('https://gateway/api/test', { method: 'DELETE' }),
      new URL(`https://gateway/api/knowledge/files/${a}`)
    );
    expect(del.status).toBe(200);
    const batch = await handleKnowledge(
      env,
      makeIdentity(),
      new Request('https://gateway/api/test', { method: 'POST', body: JSON.stringify({ action: 'delete', ids: [b, 'missing'] }) }),
      new URL('https://gateway/api/knowledge/files/batch')
    );
    const data = (await batch.json()).data as { results: Array<{ id: string; ok: boolean }> };
    expect(data.results).toHaveLength(2);
    expect(data.results.find((r) => r.id === b)?.ok).toBe(true);
    expect(data.results.find((r) => r.id === 'missing')?.ok).toBe(false);
  });
});

describe('dedup check', () => {
  const SHA = 'a'.repeat(64);

  async function seedWithSha(name: string, sha256: string): Promise<string> {
    const id = await seedUpload({ name });
    await env.DB.prepare('UPDATE agent_uploads SET sha256 = ? WHERE id = ?').bind(sha256, id).run();
    return id;
  }

  async function check(body: unknown) {
    return handleKnowledge(
      env,
      makeIdentity(),
      new Request('https://gateway/api/test', { method: 'POST', body: JSON.stringify(body) }),
      new URL('https://gateway/api/knowledge/files/check')
    );
  }

  test('identical checksum wins over same-name', async () => {
    const first = await seedWithSha('report.pdf', SHA);
    await seedUpload({ name: 'report.pdf' });
    const res = await check({ name: 'other.pdf', sizeBytes: 10, sha256: SHA });
    const data = (await res.json()).data as { match: string; file: { fileId: string } };
    expect(data.match).toBe('identical');
    expect(data.file.fileId).toBe(first);
  });

  test('same name with different bytes reports same-name', async () => {
    const existing = await seedWithSha('notes.pdf', SHA);
    const res = await check({ name: 'notes.pdf', sizeBytes: 10, sha256: 'b'.repeat(64) });
    const data = (await res.json()).data as { match: string; file: { fileId: string } };
    expect(data.match).toBe('same-name');
    expect(data.file.fileId).toBe(existing);
  });

  test('no match and bad input', async () => {
    const res = await check({ name: 'fresh.pdf', sizeBytes: 10, sha256: 'c'.repeat(64) });
    expect(((await res.json()).data as { match: string }).match).toBe('none');
    const bad = await check({ name: 'x.pdf', sha256: 'nope' });
    expect(bad.status).toBe(400);
  });
});

describe('PATCH metadata', () => {
  test('rename, tags and visibility persist; slug stays stable', async () => {
    const id = await seedUpload({ name: 'old.csv', mime: 'text/csv', kind: 'table' });
    await env.DB.prepare('UPDATE agent_uploads SET table_slug = ? WHERE id = ?').bind('old', id).run();
    const res = await handleKnowledge(
      env,
      makeIdentity(),
      new Request('https://gateway/api/test', {
        method: 'PATCH',
        body: JSON.stringify({ name: 'new.csv', tags: ['q3', '  finance  ', 7], visibility: 'organization' })
      }),
      new URL(`https://gateway/api/knowledge/files/${id}`)
    );
    expect(res.status).toBe(200);
    const data = (await res.json()).data as { name: string; tags: string[]; visibility: string };
    expect(data.name).toBe('new.csv');
    expect(data.tags).toEqual(['q3', 'finance']);
    expect(data.visibility).toBe('organization');
    const row = await env.DB.prepare('SELECT table_slug FROM agent_uploads WHERE id = ?').bind(id).first<{ table_slug: string }>();
    expect(row?.table_slug).toBe('old');
  });

  test('column descriptions merge into the sheet entry', async () => {
    const id = await seedUpload({
      name: 's.csv',
      mime: 'text/csv',
      kind: 'table',
      schemaJson: JSON.stringify({ sheets: [{ name: 's', columns: ['a', 'b'], rowCount: 2, previewRows: [[1, 2]], derivedKey: null }] })
    });
    const res = await handleKnowledge(
      env,
      makeIdentity(),
      new Request('https://gateway/api/test', {
        method: 'PATCH',
        body: JSON.stringify({ columns: { sheet: 's', descriptions: { a: 'Order id' } } })
      }),
      new URL(`https://gateway/api/knowledge/files/${id}`)
    );
    expect(res.status).toBe(200);
    const stored = await env.DB.prepare('SELECT schema_json FROM agent_uploads WHERE id = ?').bind(id).first<{ schema_json: string }>();
    const sheets = (JSON.parse(stored!.schema_json) as { sheets: Array<{ descriptions: Record<string, string> }> }).sheets;
    expect(sheets[0]!.descriptions).toEqual({ a: 'Order id' });
  });

  test('validation rejects bad input', async () => {
    const id = await seedUpload({ name: 'v.pdf' });
    const patch = (body: unknown) =>
      handleKnowledge(
        env,
        makeIdentity(),
        new Request('https://gateway/api/test', { method: 'PATCH', body: JSON.stringify(body) }),
        new URL(`https://gateway/api/knowledge/files/${id}`)
      );
    expect((await patch({})).status).toBe(400);
    expect((await patch({ visibility: 'everyone' })).status).toBe(400);
    expect((await patch({ columns: { sheet: 'missing', descriptions: { a: 'x' } } })).status).toBe(404);
  });
});

describe('doc_meta', () => {
  test('detail surfaces built-in author properties', async () => {
    const id = await seedUpload({ name: 'm.pdf' });
    const now = new Date().toISOString();
    await env.DB.prepare(
      'INSERT INTO documents (id, org_id, user_id, file_id, title, mime, status, chunk_count, error, attempts, doc_meta, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
      .bind(crypto.randomUUID(), 'org-1', 'u-owner', id, 'm.pdf', 'application/pdf', 'ready', 1, null, 0, JSON.stringify({ author: 'Jane' }), now, now)
      .run();
    const res = await handleKnowledge(
      env,
      makeIdentity(),
      new Request('https://gateway/api/test'),
      new URL(`https://gateway/api/knowledge/files/${id}`)
    );
    const data = (await res.json()).data as { docMeta: Record<string, string> | null };
    expect(data.docMeta).toEqual({ author: 'Jane' });
  });
});

describe('P3: saving a scanned doc requests OCR indexing', () => {
  async function saveVia(id: string) {
    const res = await handleKnowledge(
      env,
      makeIdentity(),
      new Request('https://gateway/api/test', { method: 'POST' }),
      new URL(`https://gateway/api/knowledge/files/${id}/save`)
    );
    if (res.status !== 200) throw new Error(`save failed: ${res.status}`);
    return (await res.json()).data as { fileId: string; isEphemeral: boolean; indexStatus: string };
  }
  test('needsOcr digest flips the documents row to ocr_requested', async () => {
    const id = await seedUpload({ name: 'scan.pdf', ephemeral: true });
    await env.DB.prepare('UPDATE agent_uploads SET digest_json = ?, digest_status = ? WHERE id = ?')
      .bind(JSON.stringify({ version: 1, kind: 'document', needsOcr: true }), 'ready', id)
      .run();
    const saved = await saveVia(id);
    expect(saved.isEphemeral).toBe(false);
    const row = await env.DB.prepare('SELECT ocr_requested AS ocr FROM documents WHERE file_id = ?')
      .bind(id)
      .first<{ ocr: number }>();
    expect(row?.ocr).toBe(1);
  });

  test('non-scanned docs do not request OCR', async () => {
    const id = await seedUpload({ name: 'plain.pdf', ephemeral: true });
    await saveVia(id);
    const row = await env.DB.prepare('SELECT ocr_requested AS ocr FROM documents WHERE file_id = ?')
      .bind(id)
      .first<{ ocr: number }>();
    expect(row?.ocr).toBe(0);
  });
});
