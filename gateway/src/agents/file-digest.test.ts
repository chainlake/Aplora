// P2 file digest: pagination, outline, lexical scoring, async digest
// generation (never blocks upload), scanned-only flag, lazy LLM summary.

import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import {
  __setDigestS3ClientForTests,
  detectLanguage,
  digestTextKey,
  ensureDigestSummary,
  ensureFileDigest,
  extractOutline,
  FILE_DIGEST_JSON_CAP,
  paginateText,
  parseDigest,
  readDigestText,
  scoreLexicalPages
} from './file-digest';
import { __setAgentS3ClientForTests } from './attachment-docs';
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

// In-memory S3 stand-in keyed by Key.
let s3store: Map<string, Uint8Array>;
let s3puts: string[];
// Mock connector /files/parse payload; null = unreachable.
let connectorParse: { text: string; engine: string; likely_scanned?: boolean; likely_garbled?: boolean } | 'unreachable' | null = null;
let llmCalls = 0;
let llmText = '这是一份测试文档的摘要。';

const realFetch = globalThis.fetch;

function installS3() {
  s3store = new Map();
  s3puts = [];
  __setDigestS3ClientForTests({
    async send(command: unknown): Promise<unknown> {
      const name = (command as { constructor: { name: string } }).constructor.name;
      const input = (command as { input?: Record<string, unknown> }).input ?? {};
      if (name === 'PutObjectCommand') {
        s3puts.push(String(input.Key));
        const body = input.Body as Uint8Array | { transformToByteArray?: () => Promise<Uint8Array> };
        s3store.set(String(input.Key), body instanceof Uint8Array ? body : new TextEncoder().encode(JSON.stringify(body)));
        return {};
      }
      if (name === 'GetObjectCommand') {
        const bytes = s3store.get(String(input.Key));
        if (!bytes) return {};
        return { Body: new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }) };
      }
      throw new Error(`unexpected S3 command ${name}`);
    }
  });
  __setAgentS3ClientForTests({
    async send(): Promise<unknown> {
      throw new Error('no bytes in digest tests');
    }
  });
}

function installFetch() {
  (globalThis as { fetch: unknown }).fetch = async (url: unknown, init?: { method?: string; body?: string }) => {
    const target = String(url);
    if (target.includes('/files/parse')) {
      if (connectorParse === 'unreachable' || connectorParse === null) throw new Error('connection refused');
      return new Response(JSON.stringify(connectorParse), { status: 200 });
    }
    if (target.includes('/chat/completions')) {
      llmCalls += 1;
      return new Response(JSON.stringify({ choices: [{ message: { content: llmText } }] }), { status: 200 });
    }
    return realFetch(url as string, init as never);
  };
}

beforeEach(() => {
  sqlite = new Database(':memory:');
  sqlite.exec(DDL);
  env = { DB: buildD1(sqlite) } as unknown as Env;
  (env as Record<string, unknown>).MINIO_ENDPOINT = 'http://localhost:9000';
  (env as Record<string, unknown>).MINIO_BUCKET = 'test-bucket';
  (env as Record<string, unknown>).CONNECTOR_ORIGIN = 'http://connector:9999';
  (env as Record<string, unknown>).LITELLM_PROXY_URL = 'http://litellm:4000/v1';
  (env as Record<string, unknown>).LITELLM_MASTER_KEY = 'sk-test';
  (env as Record<string, unknown>).DIGEST_SUMMARY_MODEL = 'cheap-model';
  installS3();
  installFetch();
  connectorParse = null;
  llmCalls = 0;
});

afterEach(() => {
  (globalThis as { fetch: unknown }).fetch = realFetch;
  __setDigestS3ClientForTests(undefined);
  __setAgentS3ClientForTests(undefined);
  sqlite.close();
});

function seedUpload(overrides: Record<string, unknown> = {}) {
  const row = {
    id: 'f1',
    org_id: 'o1',
    user_id: 'u1',
    name: 'report.pdf',
    mime: 'application/pdf',
    size_bytes: 100,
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
  return row.id;
}

describe('paginateText / extractOutline / detectLanguage', () => {
  test('form-feed pages stay paged', () => {
    const { pages, paged } = paginateText('a\f b \f c', 'page');
    expect(paged).toBe(true);
    expect(pages.map((p) => p.page)).toEqual([1, 2, 3]);
  });

  test('long text without breaks chunks with paged=false', () => {
    const { pages, paged } = paginateText('x'.repeat(20000), 'section');
    expect(paged).toBe(false);
    expect(pages.length).toBeGreaterThan(1);
  });

  test('outline caps entries', () => {
    const text = Array.from({ length: 30 }, (_, i) => `# Heading ${i}`).join('\n');
    expect(extractOutline(text).length).toBeLessThanOrEqual(12);
  });

  test('language detects zh vs en', () => {
    expect(detectLanguage('这是中文文档内容测试')).toBe('zh');
    expect(detectLanguage('This is an English document test')).toBe('en');
  });
});

describe('scoreLexicalPages', () => {
  test('ranks the matching page first', () => {
    const pages = [
      { page: 1, kind: 'page', text: '今天天气很好适合出门散步' },
      { page: 2, kind: 'page', text: '退款政策：三十天内无理由退款' },
      { page: 3, kind: 'page', text: '公司组织架构介绍' }
    ];
    const hits = scoreLexicalPages('退款政策几天', pages, 5);
    expect(hits[0]!.page).toBe(2);
  });

  test('empty query returns nothing', () => {
    expect(scoreLexicalPages('', [{ page: 1, kind: 'page', text: 'abc' }], 5)).toEqual([]);
  });
});

describe('ensureFileDigest', () => {
  test('table digest reuses schema_json without connector or S3', async () => {
    seedUpload({
      id: 't1',
      name: 'sales.xlsx',
      mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      kind: 'table',
      schema_json: JSON.stringify({
        sheets: [{ name: 'Orders', columns: ['id', 'amount'], rowCount: 42, previewRows: [{ id: 1, amount: 9.9 }] }]
      })
    });
    const digest = await ensureFileDigest(env, { orgId: 'o1', userId: 'u1' }, 't1');
    expect(digest?.sheets?.[0]?.rows).toBe(42);
    expect(s3puts).toEqual([]);
    const row = sqlite.prepare('SELECT digest_status FROM agent_uploads WHERE id = ?').get('t1') as { digest_status: string };
    expect(row.digest_status).toBe('ready');
  });

  test('document digest uses fast parse and stores paged text, never docling', async () => {
    seedUpload({ id: 'd1' });
    connectorParse = { text: '# 年度工作报告\n\n第一章 经营概况全文内容详见此处说明文字。\n\n\f第二章 财务数据全文内容详见此处说明文字。', engine: 'pypdf-fast' };
    const digest = await ensureFileDigest(env, { orgId: 'o1', userId: 'u1' }, 'd1');
    expect(digest?.pages).toBe(2);
    expect(digest?.outline).toContain('年度工作报告');
    const stored = await readDigestText(env, 'o1', 'd1');
    expect(stored?.pages.length).toBe(2);
    expect(s3store.has(digestTextKey('o1', 'd1'))).toBe(true);
  });

  test('scanned pdf only records needs_ocr without triggering full indexing', async () => {
    seedUpload({ id: 's1' });
    connectorParse = { text: '', engine: 'fast', likely_scanned: true };
    const digest = await ensureFileDigest(env, { orgId: 'o1', userId: 'u1' }, 's1');
    expect(digest?.needsOcr).toBe(true);
    expect(s3puts).toEqual([]);
  });

  test('digest failure marks failed but keeps the file usable', async () => {
    seedUpload({ id: 'bad1', mime: 'application/pdf', kind: 'document' });
    connectorParse = 'unreachable';
    // bytes path also fails (agent S3 mock throws) -> failed status.
    const digest = await ensureFileDigest(env, { orgId: 'o1', userId: 'u1' }, 'bad1');
    expect(digest).toBeNull();
    const row = sqlite.prepare('SELECT digest_status FROM agent_uploads WHERE id = ?').get('bad1') as { digest_status: string };
    expect(row.digest_status).toBe('failed');
  });

  test('digest JSON respects the total cap', () => {
    const big = JSON.stringify({ version: 1, kind: 'document', outline: Array.from({ length: 200 }, (_, i) => `entry ${i} ${'x'.repeat(100)}`) });
    expect(big.length).toBeGreaterThan(FILE_DIGEST_JSON_CAP);
    expect(parseDigest({ digest_json: big })).not.toBeNull();
  });

  test('ready digests are not recomputed', async () => {
    seedUpload({ id: 't2', kind: 'table', schema_json: JSON.stringify({ sheets: [] }) });
    await ensureFileDigest(env, { orgId: 'o1', userId: 'u1' }, 't2');
    connectorParse = { text: 'should not be used', engine: 'x' };
    const again = await ensureFileDigest(env, { orgId: 'o1', userId: 'u1' }, 't2');
    expect(again).not.toBeNull();
  });
});

describe('ensureDigestSummary (lazy LLM)', () => {
  test('generates at most once per file (second call makes no LLM request)', async () => {
    seedUpload({ id: 'd2' });
    const first = await ensureDigestSummary(env, { orgId: 'o1', userId: 'u1' }, 'd2', '全文内容'.repeat(100));
    expect(first).toBe(llmText);
    expect(llmCalls).toBe(1);
    const second = await ensureDigestSummary(env, { orgId: 'o1', userId: 'u1' }, 'd2', '全文内容'.repeat(100));
    expect(second).toBe(llmText);
    expect(llmCalls).toBe(1);
  });

  test('summary prompt is English with a same-as-document language constraint', async () => {
    let sentBody = '';
    const prevFetch = globalThis.fetch;
    (globalThis as { fetch: unknown }).fetch = async (url: unknown, init?: { body?: string }) => {
      sentBody = String(init?.body ?? '');
      return new Response(JSON.stringify({ choices: [{ message: { content: 'summary' } }] }), { status: 200 });
    };
    try {
      seedUpload({ id: 'd9' });
      await ensureDigestSummary(env, { orgId: 'o1', userId: 'u1' }, 'd9', 'plain english body text');
      expect(sentBody).toContain('same language as the document');
      expect(sentBody).toContain('File name:');
      expect(/[\u4e00-\u9fff]/.test(sentBody)).toBe(false);
    } finally {
      (globalThis as { fetch: unknown }).fetch = prevFetch;
    }
  });

  test('missing model config skips without throwing', async () => {
    seedUpload({ id: 'd3' });
    delete (env as Record<string, unknown>).DIGEST_SUMMARY_MODEL;
    const out = await ensureDigestSummary(env, { orgId: 'o1', userId: 'u1' }, 'd3', 'text');
    expect(out).toBeNull();
  });
});

describe('F4 digest backoff', () => {
  test('digestRetryDelayMs doubles from 5min to a 4h cap', async () => {
    const { digestRetryDelayMs, DIGEST_RETRY_BASE_MS, DIGEST_RETRY_MAX_MS } = await import('./file-digest');
    expect(digestRetryDelayMs(1)).toBe(DIGEST_RETRY_BASE_MS);
    expect(digestRetryDelayMs(2)).toBe(DIGEST_RETRY_BASE_MS * 2);
    expect(digestRetryDelayMs(100)).toBe(DIGEST_RETRY_MAX_MS);
  });

  test('failure increments attempts + next_retry; success resets', async () => {
    seedUpload({ id: 'flaky', mime: 'application/pdf', kind: 'document' });
    connectorParse = 'unreachable';
    await ensureFileDigest(env, { orgId: 'o1', userId: 'u1' }, 'flaky');
    const afterFail = sqlite.prepare('SELECT digest_status AS s, digest_attempts AS a, digest_next_retry_at AS n FROM agent_uploads WHERE id = ?').get('flaky') as { s: string; a: number; n: string };
    expect(afterFail.s).toBe('failed');
    expect(afterFail.a).toBe(1);
    expect(Date.parse(afterFail.n)).toBeGreaterThan(Date.now());
    // A working parse now succeeds and clears the streak.
    connectorParse = { text: '足够长的正文内容用于通过垃圾检测并生成摘要。'.repeat(20), engine: 'fast' };
    const digest = await ensureFileDigest(env, { orgId: 'o1', userId: 'u1' }, 'flaky', { force: true });
    expect(digest).not.toBeNull();
    const afterOk = sqlite.prepare('SELECT digest_attempts AS a, digest_next_retry_at AS n FROM agent_uploads WHERE id = ?').get('flaky') as { a: number; n: null };
    expect(afterOk.a).toBe(0);
    expect(afterOk.n).toBeNull();
  });
});

describe('F3 OCR sub-state survives digest rebuilds', () => {
  test('ensureFileDigest merges a live ocr state into the fresh digest', async () => {
    seedUpload({ id: 'ocr1' });
    sqlite.prepare('UPDATE agent_uploads SET digest_json = ?, digest_status = ? WHERE id = ?').run(
      JSON.stringify({ version: 1, kind: 'document', ocr: { status: 'running', updatedAt: new Date().toISOString() } }),
      'ready',
      'ocr1'
    );
    connectorParse = { text: '# 标题\n\n正文内容足够长可以通过检测。'.repeat(10), engine: 'fast' };
    const digest = await ensureFileDigest(env, { orgId: 'o1', userId: 'u1' }, 'ocr1', { force: true });
    expect((digest?.ocr as { status?: string } | undefined)?.status).toBe('running');
    const stored = JSON.parse((sqlite.prepare('SELECT digest_json AS d FROM agent_uploads WHERE id = ?').get('ocr1') as { d: string }).d) as { ocr?: { status?: string } };
    expect(stored.ocr?.status).toBe('running');
  });

  test('isOcrRunningFresh honors the timeout', async () => {
    const { isOcrRunningFresh } = await import('./file-digest');
    const now = Date.now();
    expect(isOcrRunningFresh({ status: 'running', updatedAt: new Date(now - 1000).toISOString() }, now, 60000)).toBe(true);
    expect(isOcrRunningFresh({ status: 'running', updatedAt: new Date(now - 61000).toISOString() }, now, 60000)).toBe(false);
    expect(isOcrRunningFresh({ status: 'queued' }, now, 60000)).toBe(false);
    expect(isOcrRunningFresh(null, now, 60000)).toBe(false);
  });
});
