// P2 session file tools: auth (no existence leak), describe without
// connector, read pages/query/truncation/needsOcr, view_image pixels,
// read_upload_document alias preserved.

import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { __setDigestS3ClientForTests } from './file-digest';
import { __setAgentS3ClientForTests } from './attachment-docs';
import { runDescribeFile, runListSessionFiles, runReadFile, runViewImage } from './file-tools';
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
CREATE TABLE IF NOT EXISTS agent_messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL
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

let s3store: Map<string, Uint8Array>;
let imageBytes: Uint8Array | null = null;

function seedUpload(overrides: Record<string, unknown> = {}) {
  const row = {
    id: 'f1',
    org_id: 'o1',
    user_id: 'u1',
    name: 'doc.pdf',
    mime: 'application/pdf',
    size_bytes: 10,
    storage_key: 'k/f1',
    table_slug: null,
    kind: 'document',
    status: 'ready',
    schema_json: null,
    digest_json: null,
    digest_status: 'pending',
    digest_updated_at: null,
    expires_at: new Date(Date.now() + 86400000).toISOString(),
    created_at: new Date().toISOString(),
    source: 'api',
    is_ephemeral: 1,
    sha256: 'x',
    ...overrides
  };
  const keys = Object.keys(row);
  sqlite.prepare(`INSERT INTO agent_uploads (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).run(...Object.values(row));
}

function seedItem(threadId: string, refId: string, type = 'upload', inContext = 1, removed: string | null = null) {
  sqlite
    .prepare(
      'INSERT INTO thread_items (id, org_id, user_id, thread_id, item_type, ref_id, added_via, in_context, added_at, removed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
    .run(`i-${threadId}-${refId}`, 'o1', 'u1', threadId, type, refId, 'user_upload', inContext, new Date().toISOString(), removed);
}

beforeEach(() => {
  sqlite = new Database(':memory:');
  sqlite.exec(DDL);
  env = { DB: buildD1(sqlite) } as unknown as Env;
  (env as Record<string, unknown>).MINIO_BUCKET = 'test-bucket';
  s3store = new Map();
  imageBytes = null;
  __setDigestS3ClientForTests({
    async send(command: unknown): Promise<unknown> {
      const name = (command as { constructor: { name: string } }).constructor.name;
      const input = (command as { input?: Record<string, unknown> }).input ?? {};
      if (name === 'PutObjectCommand') {
        const body = input.Body as Uint8Array;
        s3store.set(String(input.Key), body instanceof Uint8Array ? body : new TextEncoder().encode('x'));
        return {};
      }
      if (name === 'GetObjectCommand') {
        const bytes = s3store.get(String(input.Key));
        if (!bytes) return {};
        return { Body: new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }) };
      }
      throw new Error(`unexpected ${name}`);
    }
  });
  __setAgentS3ClientForTests({
    async send(command: unknown): Promise<unknown> {
      const name = (command as { constructor: { name: string } }).constructor.name;
      if (name === 'GetObjectCommand') {
        if (!imageBytes) throw new Error('no such key');
        const bytes = imageBytes;
        return { Body: new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }) };
      }
      throw new Error(`unexpected ${name}`);
    }
  });
});

afterEach(() => {
  __setDigestS3ClientForTests(undefined);
  __setAgentS3ClientForTests(undefined);
  sqlite.close();
});

function seedTextDoc() {
  const pages = [
    { page: 1, kind: 'page', text: '第一章 退款政策说明内容详见本页正文描述。' },
    { page: 2, kind: 'page', text: '第二章 发货流程说明内容详见本页正文描述。' },
    { page: 3, kind: 'page', text: '第三章 售后保障说明内容详见本页正文描述。' }
  ];
  s3store.set(
    'derived/o1/session/f1/text.json',
    new TextEncoder().encode(JSON.stringify({ version: 1, paged: true, totalChars: 120, pages }))
  );
}

describe('authorization (no existence leak)', () => {
  test("another user's file is not found", async () => {
    seedUpload({ id: 'priv' });
    seedItem('t1', 'priv');
    const res = await runDescribeFile(env, otherCtx, 't1', { fileId: 'priv' });
    expect(res.error).toMatch(/not found/i);
  });

  test('ephemeral file from another thread is not found', async () => {
    seedUpload({ id: 'ep', is_ephemeral: 1 });
    seedItem('t-other', 'ep');
    const res = await runDescribeFile(env, ctx, 't1', { fileId: 'ep' });
    expect(res.error).toMatch(/not found/i);
  });

  test('saved (non-ephemeral) file is readable from another thread', async () => {
    seedUpload({
      id: 'saved',
      kind: 'table',
      is_ephemeral: 0,
      schema_json: JSON.stringify({ sheets: [{ name: 'S', columns: ['a'], rowCount: 2, previewRows: [{ a: 1 }] }] })
    });
    const res = await runDescribeFile(env, ctx, 't-fresh', { fileId: 'saved' });
    expect(res.error).toBeUndefined();
    expect((res.sheets as { name: string }[])[0]!.name).toBe('S');
  });
});

describe('describe_file', () => {
  test('table schema works with the connector down (no fetch)', async () => {
    seedUpload({
      id: 'tbl',
      name: 's.xlsx',
      kind: 'table',
      is_ephemeral: 0,
      schema_json: JSON.stringify({
        sheets: [{ name: 'Orders', columns: ['id', 'amt'], rowCount: 5, previewRows: [{ id: 1, amt: 2 }] }]
      })
    });
    seedItem('t1', 'tbl');
    let fetched = false;
    const realFetch = globalThis.fetch;
    (globalThis as { fetch: unknown }).fetch = async (...a: unknown[]) => {
      fetched = true;
      return realFetch(...(a as [string]));
    };
    try {
      const res = await runDescribeFile(env, ctx, 't1', { fileId: 'tbl' });
      expect(res.error).toBeUndefined();
      expect((res.sheets as { rowCount: number }[])[0]!.rowCount).toBe(5);
      expect(fetched).toBe(false);
    } finally {
      (globalThis as { fetch: unknown }).fetch = realFetch;
    }
  });

  test('document returns pages/outline/summary/needs_ocr from digest', async () => {
    seedUpload({
      id: 'doc',
      digest_status: 'ready',
      digest_json: JSON.stringify({ version: 1, kind: 'document', pages: 3, chars: 900, outline: ['第一章'], summary: '摘要文本' })
    });
    seedItem('t1', 'doc');
    const res = await runDescribeFile(env, ctx, 't1', { fileId: 'doc' });
    expect(res.pages).toBe(3);
    expect(res.summary).toBe('摘要文本');
    expect(res.needsOcr).toBe(false);
  });
});

describe('read_file', () => {
  test('page range slice with truncation flag', async () => {
    seedUpload({ id: 'f1' });
    seedItem('t1', 'f1');
    seedTextDoc();
    const res = await runReadFile(env, ctx, 't1', { fileId: 'f1', pages: { from: 2, to: 3 }, maxChars: 5000 });
    expect(res.error).toBeUndefined();
    expect(res.text).toContain('[p.2]');
    expect(res.text).not.toContain('[p.1]');
    expect(res.truncated).toBe(false);
  });

  test('keyword query returns ranked passages', async () => {
    seedUpload({ id: 'f1' });
    seedItem('t1', 'f1');
    seedTextDoc();
    const res = await runReadFile(env, ctx, 't1', { fileId: 'f1', query: '退款政策' });
    expect(res.error).toBeUndefined();
    expect(res.text).toContain('退款');
    expect(res.query).toBe('退款政策');
  });

  test('long output is capped and marked truncated', async () => {
    seedUpload({ id: 'f1' });
    seedItem('t1', 'f1');
    const longPages = Array.from({ length: 5 }, (_, i) => ({ page: i + 1, kind: 'page', text: `第${i + 1}页正文内容`.repeat(40) }));
    s3store.set(
      'derived/o1/session/f1/text.json',
      new TextEncoder().encode(JSON.stringify({ version: 1, paged: true, totalChars: 4000, pages: longPages }))
    );
    const res = await runReadFile(env, ctx, 't1', { fileId: 'f1', maxChars: 500 });
    expect(res.truncated).toBe(true);
  });

  test('tables are redirected to describe/query, images to view', async () => {
    seedUpload({ id: 'tbl', kind: 'table' });
    seedItem('t1', 'tbl');
    const t = await runReadFile(env, ctx, 't1', { fileId: 'tbl' });
    expect(t.error).toMatch(/describe_file/);
    seedUpload({ id: 'img', kind: 'image' });
    seedItem('t1', 'img');
    const i = await runReadFile(env, ctx, 't1', { fileId: 'img' });
    expect(i.error).toMatch(/view_image/);
  });

  test('scanned file returns needsOcr structure', async () => {
    seedUpload({ id: 'scan', digest_status: 'ready', digest_json: JSON.stringify({ version: 1, kind: 'document', needsOcr: true }) });
    seedItem('t1', 'scan');
    const res = await runReadFile(env, ctx, 't1', { fileId: 'scan' });
    expect(res.needsOcr).toBe(true);
    expect(res.message).toBeTruthy();
  });
});

describe('view_image', () => {
  test('returns pixel payload with caption fallback', async () => {
    seedUpload({
      id: 'pic',
      name: 'cat.png',
      mime: 'image/png',
      kind: 'image',
      digest_status: 'ready',
      digest_json: JSON.stringify({ version: 1, kind: 'image', caption: '一只猫' })
    });
    seedItem('t1', 'pic');
    imageBytes = new TextEncoder().encode('fake-png-bytes');
    const res = await runViewImage(env, ctx, 't1', { fileId: 'pic' });
    expect(res.viewed).toBe(true);
    const payload = res.__viewImage as { dataUrl: string; name: string };
    expect(payload.dataUrl.startsWith('data:image/png;base64,')).toBe(true);
    expect(res.caption).toBe('一只猫');
  });

  test('missing bytes degrade to caption with an explicit note', async () => {
    seedUpload({
      id: 'gone',
      name: 'gone.png',
      mime: 'image/png',
      kind: 'image',
      digest_json: JSON.stringify({ version: 1, kind: 'image', caption: '旧图' })
    });
    seedItem('t1', 'gone');
    imageBytes = null;
    const res = await runViewImage(env, ctx, 't1', { fileId: 'gone' });
    expect(res.viewed).toBe(false);
    expect(res.note).toBeTruthy();
  });
});

describe('read_upload_document alias', () => {
  test('fileId calls share the read_file implementation', async () => {
    seedUpload({ id: 'f1' });
    seedItem('t1', 'f1');
    seedTextDoc();
    const { runAgentTool } = await import('./tools');
    const res = await runAgentTool(env, ctx, undefined, 'read_upload_document', { fileId: 'f1' }, 't1');
    expect(res.text).toContain('[p.1]');
  });
});

describe('in_context toggle gate', () => {
  function seedDocWithText(id: string) {
    seedUpload({ id, digest_json: null, digest_status: 'pending' });
    s3store.set(
      `derived/o1/session/${id}/text.json`,
      new TextEncoder().encode(JSON.stringify({ version: 1, paged: false, totalChars: 40, pages: [{ page: 1, kind: 'page', text: '可读正文内容详见此处说明。' }] }))
    );
  }
  test('out-of-context files are refused', async () => {
    seedDocWithText('off');
    seedItem('t1', 'off', 'upload', 0);
    const res = await runReadFile(env, ctx, 't1', { fileId: 'off' });
    expect(res.error).toMatch(/not found/i);
  });
  test('@ mention this turn temporarily re-allows', async () => {
    seedDocWithText('off2');
    sqlite.prepare(
      "INSERT INTO thread_items (id, org_id, user_id, thread_id, item_type, ref_id, added_via, in_context, added_in_message_id, added_at, removed_at) VALUES ('im','o1','u1','t1','upload','off2','user_pin',0,'msg-now',?,NULL)"
    ).run(new Date().toISOString());
    sqlite.prepare("INSERT INTO agent_messages (id, thread_id, role, content, created_at) VALUES ('msg-now','t1','user','@off2 看看',?)")
      .run(new Date().toISOString());
    const res = await runReadFile(env, ctx, 't1', { fileId: 'off2' });
    expect(res.error).toBeUndefined();
    expect(res.text).toContain('可读正文');
  });
});
