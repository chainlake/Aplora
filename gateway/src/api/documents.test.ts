// Integration tests for the knowledge-base documents API (P0): registry,
// manual indexing (connector parse -> MinIO artifacts -> heading chunks),
// preview detail. Uses bun:sqlite as a D1 stand-in; S3 + connector fetch
// are stubbed. `agent_uploads` is ensured explicitly (it lives in
// migrations-pg, not the legacy sqlite `migrations/` dir).

import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { __setS3ClientForTests } from './agent-files';
import { __setDocumentEnhanceForTests, chunkMarkdown, cleanMarkdownText, handleDocuments, handleInternalProcessPending, processDocumentIndex, processImageIndex, runDocumentEnhance } from './documents';
import type { Env, Identity } from '../types';

const MIGRATIONS_DIR = join(import.meta.dir, '..', '..', 'migrations');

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
  UNIQUE (org_id, storage_key)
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

function applyMigrations(sqlite: Database): void {
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith('.sql'))
    .sort();
  for (const file of files) {
    sqlite.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf-8'));
  }
  sqlite.exec(AGENT_UPLOADS_DDL);
}

let sqlite: Database;
let env: Env;
let putKeys: string[];

function makeIdentity(overrides: Partial<Identity> = {}): Identity {
  return {
    sub: overrides.sub ?? 'u-owner',
    orgId: overrides.orgId ?? 'org-1',
    organizationId: overrides.organizationId ?? 'org-1',
    organizationRole: overrides.organizationRole ?? 'org:member',
    platformRole: overrides.platformRole ?? 'user',
    exp: overrides.exp ?? Math.floor(Date.now() / 1000) + 60
  };
}

function stubFetch(parsePayload: Record<string, unknown>) {
  const realFetch = globalThis.fetch;
  (globalThis as unknown as { fetch: unknown }).fetch = (async () =>
    new Response(JSON.stringify(parsePayload), { status: 200 })) as unknown as typeof fetch;
  return () => {
    globalThis.fetch = realFetch;
  };
}

/** Routes connector parse vs Workers AI embedding calls to separate payloads. */
function stubFetchRoutes(routes: { parse: Record<string, unknown>; embed: Record<string, unknown> }) {
  const realFetch = globalThis.fetch;
  (globalThis as unknown as { fetch: unknown }).fetch = (async (url: unknown) => {
    const target = String(url);
    const payload = target.includes('/files/parse') ? routes.parse : routes.embed;
    return new Response(JSON.stringify(payload), { status: 200 });
  }) as unknown as typeof fetch;
  return () => {
    globalThis.fetch = realFetch;
  };
}

function embeddingPayload(count: number): Record<string, unknown> {
  const vector = Array.from({ length: 1024 }, (_, i) => (i === 0 ? 1 : 0));
  return { success: true, result: { shape: [count, 1024], data: Array.from({ length: count }, () => [...vector]) } };
}

function stubS3() {
  putKeys = [];
  __setS3ClientForTests({
    async send(command: any): Promise<any> {
      const name = command.constructor.name as string;
      if (name === 'PutObjectCommand') {
        putKeys.push(`${command.input.Bucket}/${command.input.Key}`);
        return {};
      }
      if (name === 'GetObjectCommand') {
        const body = '# Doc\n\nhello';
        return {
          Body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(body));
              controller.close();
            }
          })
        };
      }
      throw new Error(`unexpected S3 command: ${name}`);
    }
  });
}

async function seedUpload(opts: { id?: string; name?: string; userId?: string; mime?: string } = {}): Promise<string> {
  const id = opts.id ?? crypto.randomUUID();
  const now = new Date().toISOString();
  const mime = opts.mime ?? 'application/pdf';
  const name = opts.name ?? (mime === 'text/markdown' ? 'page.md' : mime === 'text/plain' ? 'notes.txt' : mime === 'text/html' ? 'page.html' : 'cert.pdf');
  await env.DB.prepare(
    'INSERT INTO agent_uploads (id, org_id, user_id, name, mime, size_bytes, storage_key, kind, status, schema_json, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  )
    .bind(
      id,
      'org-1',
      opts.userId ?? 'u-owner',
      name,
      mime,
      100,
      `agent-uploads/org-1/u-owner/${id}/${name}`,
      'document',
      'ready',
      null,
      new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      now
    )
    .run();
  return id;
}

beforeEach(() => {
  sqlite = new Database(':memory:');
  applyMigrations(sqlite);
  // Deterministic suites: the detached Stage-2 enhance never fires here.
  // Enhance-specific tests enable it explicitly and await runDocumentEnhance.
  __setDocumentEnhanceForTests(false);
  env = {
    DB: buildD1(sqlite),
    MINIO_ENDPOINT: 'http://minio.test:9000',
    MINIO_BUCKET: 'chainlake-agent-files',
    MINIO_ACCESS_KEY: 'test-key',
    MINIO_SECRET_KEY: 'test-secret',
    AI_GATEWAY_ACCOUNT_ID: 'acct-123',
    WORKERS_AI_TOKEN: 'workers-token'
  } as Env;
  stubS3();
});

afterEach(() => {
  __setS3ClientForTests(undefined);
  sqlite.close();
});

describe('chunkMarkdown', () => {
  test('strips image comments and unescapes entities before chunking', () => {
    expect(cleanMarkdownText('a &amp; b')).toBe('a & b');
    expect(cleanMarkdownText('x &lt;tag&gt;')).toBe('x <tag>');
    expect(cleanMarkdownText('<!-- image -->\n\ntext')).toBe('text');
    expect(cleanMarkdownText('a\n<!-- multi\nline -->\nb')).toBe('a\n\nb');
    expect(cleanMarkdownText('it&#39;s &#x4E2D;')).toBe("it's 中");
    expect(cleanMarkdownText('a\n\n\n\nb')).toBe('a\n\nb');
  });

  test('chunks carry cleaned text', () => {
    const chunks = chunkMarkdown('# T\n\n<!-- image -->\n\nsolutions &amp; insights\n');
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.content).toBe('solutions & insights');
    expect(chunks[0]!.content).not.toContain('<!--');
  });

  test('splits on headings and tracks the heading path', () => {
    const chunks = chunkMarkdown('# A\n\ntext a\n\n## B\n\ntext b\n');
    expect(chunks.map((c) => c.headingPath)).toEqual(['A', 'A > B']);
    expect(chunks[1]!.content).toBe('text b');
  });

  test('keeps pipe tables whole', () => {
    const md = '# T\n\n| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n';
    const chunks = chunkMarkdown(md);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.content).toContain('| 3 | 4 |');
  });

  test('oversized tables split by row with the header repeated', () => {
    const rows = Array.from({ length: 30 }, (_, i) => `| r${i} | ${i} |`).join('\n');
    const md = `# Big\n\n| h1 | h2 |\n|---|---|\n${rows}\n`;
    const chunks = chunkMarkdown(md, 300);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.headingPath).toBe('Big');
    }
    expect(chunks.every((c) => c.content.includes('| h1 | h2 |'))).toBe(true);
    for (const chunk of chunks) {
      expect(chunk.content.length).toBeLessThanOrEqual(600);
    }
  });
});

describe('POST /api/documents/:fileId/index', () => {
  const MD = '# 社保参保证明\n\n姓名：张三\n\n## 缴费明细\n\n| 月份 | 基数 |\n|---|---|\n| 01 | 100 |\n';

  test('POST enqueues (202 parsing); the worker marks ready', async () => {
    const fileId = await seedUpload();
    const enqueue = await handleDocuments(
      env,
      makeIdentity(),
      new Request('https://gateway/api/test', { method: 'POST' }),
      new URL(`https://gateway/api/documents/${fileId}/index`)
    );
    expect(enqueue.status).toBe(202);
    const queued = (await enqueue.json()).data as { id: string; status: string; alreadyRunning: boolean };
    expect(queued.status).toBe('parsing');
    expect(queued.alreadyRunning).toBe(false);

    // A fresh in-progress row is not duplicated.
    const again = await handleDocuments(
      env,
      makeIdentity(),
      new Request('https://gateway/api/test', { method: 'POST' }),
      new URL(`https://gateway/api/documents/${fileId}/index`)
    );
    expect(again.status).toBe(202);
    expect(((await again.json()).data as { alreadyRunning: boolean }).alreadyRunning).toBe(true);

    const restore = stubFetchRoutes({
      parse: { text: MD, engine: 'docling', docling_json: '{"doc": true}' },
      embed: embeddingPayload(2)
    });
    try {
      await processDocumentIndex(env, { orgId: 'org-1', sub: 'u-owner' }, queued.id);
      const detail = await handleDocuments(
        env,
        makeIdentity(),
        new Request('https://gateway/api/test'),
        new URL(`https://gateway/api/documents/${queued.id}`)
      );
      expect(detail.status).toBe(200);
      const data = (await detail.json()).data as {
        status: string;
        chunkCount: number;
        parserVersion: string;
      };
      expect(data.status).toBe('ready');
      expect(data.chunkCount).toBe(2);
      expect(data.parserVersion).toBe('docling');
      // Both artifacts landed under the derived prefix.
      expect(putKeys.filter((k) => k.endsWith('/parsed.md'))).toHaveLength(1);
      expect(putKeys.filter((k) => k.endsWith('/parsed.json'))).toHaveLength(1);
      // Chunks persisted with heading paths AND embeddings (P1 fills them;
      // note: bun:sqlite's NUMERIC affinity mangles the vector text, so
      // non-null is the meaningful assertion — vector shape is covered by
      // lib/embeddings.test.ts).
      const chunks = await env.DB.prepare(
        'SELECT heading_path AS headingPath, embedding FROM document_chunks ORDER BY chunk_index'
      ).all<{ headingPath: string | null; embedding: string | null }>();
      expect(chunks.results.map((c) => c.headingPath)).toEqual(['社保参保证明', '社保参保证明 > 缴费明细']);
      expect(chunks.results.every((c) => c.embedding !== null)).toBe(true);
      // Re-running the worker overwrites instead of duplicating.
      await processDocumentIndex(env, { orgId: 'org-1', sub: 'u-owner' }, queued.id);
      const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM document_chunks').first<{ n: number }>();
      expect(count?.n).toBe(2);
    } finally {
      restore();
    }
  });

  test("another user's file is not found", async () => {    const fileId = await seedUpload({ userId: 'u-other' });
    const res = await handleDocuments(
      env,
      makeIdentity(),
      new Request('https://gateway/api/test', { method: 'POST' }),
      new URL(`https://gateway/api/documents/${fileId}/index`)
    );
    expect(res.status).toBe(404);
  });

  test('transient embedding failure retries in parsing, exhausts to failed', async () => {
    const fileId = await seedUpload();
    const realFetch = globalThis.fetch;
    (globalThis as unknown as { fetch: unknown }).fetch = (async (url: unknown) => {
      if (String(url).includes('/files/parse')) {
        return new Response(JSON.stringify({ text: MD, engine: 'docling' }), { status: 200 });
      }
      return new Response('overloaded', { status: 503 });
    }) as unknown as typeof fetch;
    try {
      const enqueue = await handleDocuments(
        env,
        makeIdentity(),
        new Request('https://gateway/api/test', { method: 'POST' }),
        new URL(`https://gateway/api/documents/${fileId}/index`)
      );
      const { id } = (await enqueue.json()).data as { id: string };
      const rowOf = () =>
        env.DB.prepare('SELECT status, attempts, error FROM documents WHERE id = ?')
          .bind(id)
          .first<{ status: string; attempts: number; error: string }>();
      // The POST fires a detached worker run — wait for it to record
      // attempt 1 before driving explicit runs, otherwise the two
      // concurrent runs interleave attempts non-deterministically.
      let row = await rowOf();
      for (let i = 0; i < 100 && (row?.attempts ?? 0) < 1; i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        row = await rowOf();
      }
      expect(row?.status).toBe('parsing');
      expect(row?.attempts).toBe(1);
      expect(row?.error).toContain('503');
      // Attempt 2: still retryable, back to parsing for a sweeper retry.
      await processDocumentIndex(env, { orgId: 'org-1', sub: 'u-owner' }, id);
      row = await rowOf();
      expect(row?.status).toBe('parsing');
      expect(row?.attempts).toBe(2);
      // Attempt 3 exhausts the budget: terminally failed, never half-ready.
      await processDocumentIndex(env, { orgId: 'org-1', sub: 'u-owner' }, id);
      row = await rowOf();
      expect(row?.status).toBe('failed');
      expect(row?.attempts).toBe(3);
      expect(row?.error).toContain('503');
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test('permanent embedding failure fails fast without consuming retries', async () => {    const fileId = await seedUpload();
    const realFetch = globalThis.fetch;
    (globalThis as unknown as { fetch: unknown }).fetch = (async (url: unknown) => {
      if (String(url).includes('/files/parse')) {
        return new Response(JSON.stringify({ text: MD, engine: 'docling' }), { status: 200 });
      }
      return new Response('unauthorized', { status: 401 });
    }) as unknown as typeof fetch;
    try {
      const enqueue = await handleDocuments(
        env,
        makeIdentity(),
        new Request('https://gateway/api/test', { method: 'POST' }),
        new URL(`https://gateway/api/documents/${fileId}/index`)
      );
      const { id } = (await enqueue.json()).data as { id: string };
      await processDocumentIndex(env, { orgId: 'org-1', sub: 'u-owner' }, id);
      const row = await env.DB.prepare('SELECT status, attempts, error FROM documents WHERE id = ?')
        .bind(id)
        .first<{ status: string; attempts: number; error: string }>();
      expect(row?.status).toBe('failed');
      expect(row?.attempts).toBe(0);
      expect(row?.error).toContain('401');
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe('direct-text indexing (markdown / plain text)', () => {
  async function indexTextUpload(mime: string): Promise<{ id: string; parseCalls: () => number }> {
    const fileId = await seedUpload({ mime });
    // Two-chunk body so embeddingPayload(2) matches the chunk count.
    const { __setS3ClientForTests: setHook } = await import('./agent-files');
    setHook({
      async send(command: any): Promise<any> {
        const name = command.constructor.name as string;
        if (name === 'GetObjectCommand') {
          return { Body: [new TextEncoder().encode('# A\n\ntext a\n\n## B\n\ntext b\n')] };
        }
        return {};
      }
    } as any);
    let parseCalls = 0;
    const realFetch = globalThis.fetch;
    (globalThis as unknown as { fetch: unknown }).fetch = (async (url: unknown) => {
      if (String(url).includes('/files/parse')) {
        parseCalls += 1;
        return new Response('must not be called', { status: 500 });
      }
      return new Response(JSON.stringify(embeddingPayload(2)), { status: 200 });
    }) as unknown as typeof fetch;
    try {
      const enqueue = await handleDocuments(
        env,
        makeIdentity(),
        new Request('https://gateway/api/test', { method: 'POST' }),
        new URL(`https://gateway/api/documents/${fileId}/index`)
      );
      expect(enqueue.status).toBe(202);
      const { id } = (await enqueue.json()).data as { id: string };
      // The POST fires a detached worker run — wait for it to settle so the
      // explicit run below does not interleave with it.
      let row = await env.DB.prepare('SELECT status FROM documents WHERE id = ?')
        .bind(id)
        .first<{ status: string }>();
      for (let i = 0; i < 200 && row?.status !== 'ready' && row?.status !== 'failed'; i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        row = await env.DB.prepare('SELECT status FROM documents WHERE id = ?')
          .bind(id)
          .first<{ status: string }>();
      }
      await processDocumentIndex(env, { orgId: 'org-1', sub: 'u-owner' }, id);
      return { id, parseCalls: () => parseCalls };
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  test('markdown indexes without connector parse and lands chunks', async () => {
    const { id, parseCalls } = await indexTextUpload('text/markdown');
    const row = await env.DB.prepare('SELECT status, attempts, error, chunk_count AS chunkCount, parser_version AS parserVersion FROM documents WHERE id = ?')
      .bind(id)
      .first<{ status: string; attempts: number; error: string | null; chunkCount: number; parserVersion: string }>();
    expect(row?.status).toBe('ready');
    expect(row?.chunkCount).toBeGreaterThan(0);
    expect(row?.parserVersion).toBe('direct-text');
    expect(parseCalls()).toBe(0);
    const chunks = await env.DB.prepare('SELECT COUNT(*) AS n FROM document_chunks WHERE document_id = ?')
      .bind(id)
      .first<{ n: number }>();
    expect(chunks?.n).toBe(row?.chunkCount);
  });

  test('plain text indexes without connector parse', async () => {
    const { id, parseCalls } = await indexTextUpload('text/plain');
    const row = await env.DB.prepare('SELECT status, chunk_count AS chunkCount FROM documents WHERE id = ?')
      .bind(id)
      .first<{ status: string; chunkCount: number }>();
    expect(row?.status).toBe('ready');
    expect(row?.chunkCount).toBeGreaterThan(0);
    expect(parseCalls()).toBe(0);
  });

  test('HTML still routes through the connector parser', async () => {
    const fileId = await seedUpload({ mime: 'text/html' });
    let parseMimes: unknown[] = [];
    const realFetch = globalThis.fetch;
    (globalThis as unknown as { fetch: unknown }).fetch = (async (url: unknown, init?: unknown) => {
      if (String(url).includes('/files/parse')) {
        parseMimes.push(JSON.parse(String((init as { body?: unknown })?.body ?? '{}')).mime);
        return new Response(JSON.stringify({ text: '# Doc\n\nhello', engine: 'fast' }), { status: 200 });
      }
      return new Response(JSON.stringify(embeddingPayload(1)), { status: 200 });
    }) as unknown as typeof fetch;
    try {
      const enqueue = await handleDocuments(
        env,
        makeIdentity(),
        new Request('https://gateway/api/test', { method: 'POST' }),
        new URL(`https://gateway/api/documents/${fileId}/index`)
      );
      const { id } = (await enqueue.json()).data as { id: string };
      await processDocumentIndex(env, { orgId: 'org-1', sub: 'u-owner' }, id);
      expect(parseMimes.length).toBeGreaterThanOrEqual(1);
      expect(new Set(parseMimes)).toEqual(new Set(['text/html']));
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test('embedding failure on direct text is reported, not swallowed', async () => {
    const fileId = await seedUpload({ mime: 'text/markdown' });
    const realFetch = globalThis.fetch;
    (globalThis as unknown as { fetch: unknown }).fetch = (async (url: unknown) => {
      if (String(url).includes('/files/parse')) {
        return new Response('must not be called', { status: 500 });
      }
      return new Response('provider down', { status: 500 });
    }) as unknown as typeof fetch;
    try {
      const enqueue = await handleDocuments(
        env,
        makeIdentity(),
        new Request('https://gateway/api/test', { method: 'POST' }),
        new URL(`https://gateway/api/documents/${fileId}/index`)
      );
      const { id } = (await enqueue.json()).data as { id: string };
      await processDocumentIndex(env, { orgId: 'org-1', sub: 'u-owner' }, id);
      const row = await env.DB.prepare('SELECT status, error FROM documents WHERE id = ?')
        .bind(id)
        .first<{ status: string; error: string }>();
      expect(row?.status).toBe('parsing');
      expect(row?.error).toContain('500');
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test('invalid UTF-8 fails fast with a useful error', async () => {
    const fileId = await seedUpload({ mime: 'text/markdown' });
    const { __setS3ClientForTests: setHook } = await import('./agent-files');
    setHook({
      async send(command: any): Promise<any> {
        if (command.constructor.name === 'GetObjectCommand') {
          return { Body: [new Uint8Array([0xff, 0xfe, 0x00])] };
        }
        return {};
      }
    });
    try {
      const enqueue = await handleDocuments(
        env,
        makeIdentity(),
        new Request('https://gateway/api/test', { method: 'POST' }),
        new URL(`https://gateway/api/documents/${fileId}/index`)
      );
      const { id } = (await enqueue.json()).data as { id: string };
      await processDocumentIndex(env, { orgId: 'org-1', sub: 'u-owner' }, id);
      const row = await env.DB.prepare('SELECT status, attempts, error FROM documents WHERE id = ?')
        .bind(id)
        .first<{ status: string; attempts: number; error: string }>();
      expect(row?.status).toBe('failed');
      expect(row?.attempts).toBe(0);
      expect(row?.error).toContain('UTF-8');
    } finally {
      setHook(undefined as never);
      stubS3();
    }
  });
});

describe('image indexing (caption RAG)', () => {
  async function seedImageUpload(): Promise<string> {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    await env.DB.prepare(
      'INSERT INTO agent_uploads (id, org_id, user_id, name, mime, size_bytes, storage_key, kind, status, schema_json, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
      .bind(
        id,
        'org-1',
        'u-owner',
        'invoice.png',
        'image/png',
        100,
        `agent-uploads/org-1/u-owner/${id}/invoice.png`,
        'image',
        'ready',
        null,
        new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
        now
      )
      .run();
    return id;
  }

  function stubVisionFetch(caption: string) {
    const realFetch = globalThis.fetch;
    (globalThis as unknown as { fetch: unknown }).fetch = (async (url: unknown, init: unknown) => {
      const target = String(url);
      if (target.includes('llama-3.2')) {
        return new Response(JSON.stringify({ success: true, result: { response: caption } }), { status: 200 });
      }
      // Embedding batches must answer exactly as many vectors as requested.
      let count = 1;
      try {
        const body = JSON.parse(String((init as { body?: unknown })?.body)) as { text?: unknown };
        if (Array.isArray(body?.text)) count = body.text.length;
      } catch {
        count = 1;
      }
      return new Response(JSON.stringify(embeddingPayload(count)), { status: 200 });
    }) as unknown as typeof fetch;
    return () => {
      globalThis.fetch = realFetch;
    };
  }

  test('unindexed image reads as a pending shell with an image preview', async () => {
    const fileId = await seedImageUpload();
    const res = await handleDocuments(
      env,
      makeIdentity(),
      new Request('https://gateway/api/test'),
      new URL(`https://gateway/api/documents/${fileId}`)
    );
    expect(res.status).toBe(200);
    const data = (await res.json()).data as { status: string; fileId: string; previewMime: string | null };
    expect(data.status).toBe('pending');
    expect(data.fileId).toBe(fileId);
    expect(data.previewMime).toBe('image/png');
  });

  test('caption -> chunk -> embed -> ready, caption artifact persisted', async () => {
    const fileId = await seedImageUpload();
    const now = new Date().toISOString();
    const documentId = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO documents (id, org_id, user_id, file_id, title, mime, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(documentId, 'org-1', 'u-owner', fileId, 'invoice.png', 'image/png', 'parsing', now, now)
      .run();
    const restore = stubVisionFetch('A scanned invoice. Visible text: Total 100');
    try {
      await processImageIndex(env, { orgId: 'org-1', sub: 'u-owner' }, documentId);
      const row = await env.DB.prepare('SELECT status, parser_version AS parserVersion, parsed_md_uri AS parsedMdUri, preview_uri AS previewUri, chunk_count AS chunkCount, caption_status AS captionStatus, caption_error AS captionError FROM documents WHERE id = ?')
        .bind(documentId)
        .first<{ status: string; parserVersion: string; parsedMdUri: string; previewUri: string; chunkCount: number; captionStatus: string; captionError: string | null }>();
      expect(row?.status).toBe('ready');
      expect(row?.parserVersion).toBe(`vision-caption-v1:workers-ai:${'@cf/meta/llama-3.2-11b-vision-instruct'}`);
      expect(row?.captionStatus).toBe('ok');
      expect(row?.captionError).toBeNull();
      expect(row?.parsedMdUri).toContain('caption.md');
      expect(row?.previewUri).toContain(fileId);
      expect(row?.chunkCount).toBeGreaterThan(0);
      expect(putKeys.filter((k) => k.endsWith('/caption.md'))).toHaveLength(1);
      const chunks = await env.DB.prepare('SELECT content, embedding FROM document_chunks WHERE document_id = ?')
        .bind(documentId)
        .all<{ content: string; embedding: string | null }>();
      expect(chunks.results.length).toBeGreaterThan(0);
      expect(chunks.results.every((c) => c.embedding !== null)).toBe(true);
      expect(chunks.results[0]!.content).toContain('Total 100');
    } finally {
      restore();
    }
  });

  test('vision 503 retries in parsing like document parse timeouts', async () => {
    const fileId = await seedImageUpload();
    const now = new Date().toISOString();
    const documentId = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO documents (id, org_id, user_id, file_id, title, mime, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(documentId, 'org-1', 'u-owner', fileId, 'invoice.png', 'image/png', 'parsing', now, now)
      .run();
    const realFetch = globalThis.fetch;
    (globalThis as unknown as { fetch: unknown }).fetch = (async (url: unknown) => {
      const target = String(url);
      if (target.includes('llama-3.2')) return new Response('overloaded', { status: 503 });
      return new Response(JSON.stringify(embeddingPayload(1)), { status: 200 });
    }) as unknown as typeof fetch;
    try {
      await processImageIndex(env, { orgId: 'org-1', sub: 'u-owner' }, documentId);
      const row = await env.DB.prepare('SELECT status, attempts, error FROM documents WHERE id = ?')
        .bind(documentId)
        .first<{ status: string; attempts: number; error: string }>();
      expect(row?.status).toBe('parsing');
      expect(row?.attempts).toBe(1);
      expect(row?.error).toContain('503');
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe('GET /api/documents', () => {
  test('lists uploads with pending status before indexing', async () => {    await seedUpload({ name: 'a.pdf' });
    const res = await handleDocuments(
      env,
      makeIdentity(),
      new Request('https://gateway/api/test'),
      new URL('https://gateway/api/documents')
    );
    expect(res.status).toBe(200);
    const data = (await res.json()).data as Array<{ title: string; status: string; id: null }>;
    expect(data).toHaveLength(1);
    expect(data[0]!.title).toBe('a.pdf');
    expect(data[0]!.status).toBe('pending');
    expect(data[0]!.id).toBeNull();
  });
});

describe('POST /api/internal/documents/process-pending', () => {
  function internalRequest(): Request {
    return new Request('https://gateway/api/internal/documents/process-pending', {
      method: 'POST',
      headers: { Authorization: 'Bearer test-internal-token' }
    });
  }

  beforeEach(() => {
    (env as unknown as Record<string, string>).INTERNAL_PURGE_TOKEN = 'test-internal-token';
  });

  test('rejects a bad token', async () => {
    const res = await handleInternalProcessPending(
      env,
      new Request('https://gateway/api/test', { method: 'POST' })
    );
    expect(res.status).toBe(401);
  });

  test('heals an orphaned parsing row and skips fresh ones', async () => {
    const { __setS3ClientForTests: setHook } = await import('./agent-files');
    const fileId = 'file-orphan';
    const now = new Date().toISOString();
    await env.DB.prepare(
      'INSERT INTO agent_uploads (id, org_id, user_id, name, mime, size_bytes, storage_key, kind, status, schema_json, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
      .bind(fileId, 'org-1', 'u-owner', 'old.pdf', 'application/pdf', 10, 'k/old.pdf', 'document', 'ready', null, new Date(Date.now() + 86400000).toISOString(), now)
      .run();
    // Orphaned: parsing, untouched for an hour.
    await env.DB.prepare(
      `INSERT INTO documents (id, org_id, user_id, file_id, title, mime, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind('doc-orphan', 'org-1', 'u-owner', fileId, 'old.pdf', 'application/pdf', 'parsing', now, new Date(Date.now() - 3600000).toISOString())
      .run();
    // Fresh: parsing 1 minute ago — a live worker may own it.
    await env.DB.prepare(
      `INSERT INTO documents (id, org_id, user_id, file_id, title, mime, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind('doc-fresh', 'org-1', 'u-owner', fileId, 'old.pdf', 'application/pdf', 'parsing', now, new Date(Date.now() - 60000).toISOString())
      .run();

    setHook({
      async send(command: any): Promise<any> {
        if (command.constructor.name === 'PutObjectCommand') return {};
        throw new Error(`unexpected S3 command: ${command.constructor.name}`);
      }
    });
    const realFetch = globalThis.fetch;
    (globalThis as unknown as { fetch: unknown }).fetch = (async (url: unknown) => {
      if (String(url).includes('/files/parse')) {
        return new Response(JSON.stringify({ text: '# Old\n\nbody', engine: 'pypdf' }), { status: 200 });
      }
      return new Response(JSON.stringify(embeddingPayload(1)), { status: 200 });
    }) as unknown as typeof fetch;
    try {
      const res = await handleInternalProcessPending(env, internalRequest());
      expect(res.status).toBe(200);
      const data = (await res.json()).data as { claimed: number; succeeded: number; failed: number };
      expect(data.claimed).toBe(1);
      expect(data.succeeded).toBe(1);
      expect(data.failed).toBe(0);
      const orphan = await env.DB.prepare('SELECT status FROM documents WHERE id = ?').bind('doc-orphan').first<{ status: string }>();
      expect(orphan?.status).toBe('ready');
      const fresh = await env.DB.prepare('SELECT status FROM documents WHERE id = ?').bind('doc-fresh').first<{ status: string }>();
      expect(fresh?.status).toBe('parsing');
    } finally {
      globalThis.fetch = realFetch;
      setHook(undefined);
    }
  });

  test('sweeper never claims ephemeral uploads', async () => {
    const now = new Date().toISOString();
    const stale = new Date(Date.now() - 3600000).toISOString();
    await env.DB.prepare(
      'INSERT INTO agent_uploads (id, org_id, user_id, name, mime, size_bytes, storage_key, kind, status, schema_json, expires_at, created_at, is_ephemeral) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
      .bind('file-eph', 'org-1', 'u-owner', 'tmp.pdf', 'application/pdf', 10, 'k/tmp.pdf', 'document', 'ready', null, new Date(Date.now() + 86400000).toISOString(), now, 1)
      .run();
    await env.DB.prepare(
      `INSERT INTO documents (id, org_id, user_id, file_id, title, mime, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind('doc-eph', 'org-1', 'u-owner', 'file-eph', 'tmp.pdf', 'application/pdf', 'parsing', now, stale)
      .run();
    const res = await handleInternalProcessPending(env, internalRequest());
    expect(res.status).toBe(200);
    const data = (await res.json()).data as { claimed: number };
    expect(data.claimed).toBe(0);
    const row = await env.DB.prepare('SELECT status FROM documents WHERE id = ?').bind('doc-eph').first<{ status: string }>();
    expect(row?.status).toBe('parsing');
  });

  test('backfills embeddings for legacy ready rows without re-parsing', async () => {
    const fileId = await seedUpload({ name: 'legacy.pdf' });
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO documents (id, org_id, user_id, file_id, title, mime, status, chunk_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind('doc-legacy', 'org-1', 'u-owner', fileId, 'legacy.pdf', 'application/pdf', 'ready', 1, now, now)
      .run();
    await env.DB.prepare(
      'INSERT INTO document_chunks (id, document_id, org_id, chunk_index, content, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
      .bind('chunk-legacy', 'doc-legacy', 'org-1', 0, 'legacy content', now)
      .run();
    let parseCalls = 0;
    const realFetch = globalThis.fetch;
    (globalThis as unknown as { fetch: unknown }).fetch = (async (url: unknown) => {
      if (String(url).includes('/files/parse')) {
        parseCalls += 1;
        return new Response(JSON.stringify({ text: 'x', engine: 'pypdf' }), { status: 200 });
      }
      return new Response(JSON.stringify(embeddingPayload(1)), { status: 200 });
    }) as unknown as typeof fetch;
    try {
      (env as unknown as Record<string, string>).INTERNAL_PURGE_TOKEN = 'test-internal-token';
      const res = await handleInternalProcessPending(env, internalRequest());
      expect(res.status).toBe(200);
      const data = (await res.json()).data as { claimed: number; succeeded: number; embedded: number };
      expect(data.claimed).toBe(1);
      expect(data.embedded).toBe(1);
      expect(parseCalls).toBe(0);
      const chunk = await env.DB.prepare('SELECT embedding FROM document_chunks WHERE id = ?')
        .bind('chunk-legacy')
        .first<{ embedding: string | null }>();
      expect(chunk?.embedding).not.toBeNull();
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe('GET /api/documents/:id/preview', () => {
  async function seedUploadRow(name = 'doc.pdf'): Promise<string> {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    await env.DB.prepare(
      'INSERT INTO agent_uploads (id, org_id, user_id, name, mime, size_bytes, storage_key, kind, status, schema_json, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
      .bind(id, 'org-1', 'u-owner', name, 'application/pdf', 100, `k/${id}.pdf`, 'document', 'ready', null, new Date(Date.now() + 86400000).toISOString(), now)
      .run();
    return id;
  }

  test('unindexed PDF previews straight from the original', async () => {
    const fileId = await seedUploadRow();
    const res = await handleDocuments(
      env,
      makeIdentity(),
      new Request('https://gateway/api/test'),
      new URL(`https://gateway/api/documents/${fileId}/preview`)
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/pdf');
  });

  test('streams converted preview bytes inline', async () => {
    const fileId = await seedUploadRow('slides.pptx');
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO documents (id, org_id, user_id, file_id, title, mime, status, preview_uri, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind('doc-1', 'org-1', 'u-owner', fileId, 'slides.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation', 'ready', 's3://chainlake-agent-files/derived/org-1/x/preview.pdf', now, now)
      .run();
    const res = await handleDocuments(
      env,
      makeIdentity(),
      new Request('https://gateway/api/test'),
      new URL('https://gateway/api/documents/doc-1/preview')
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/pdf');
    expect(res.headers.get('Content-Disposition')).toContain('inline');
    // S3 stub serves '# Doc\n\nhello' for any GetObject.
    expect(await res.text()).toContain('# Doc');
  });
});

describe('two-stage indexing (fast basic -> docling enhance)', () => {
  const BASIC_MD = '# Basic Title\n\nFast extracted paragraph one.\n\n## Section\n\nMore fast text here.\n';
  const ENH_MD = '# Enhanced Title\n\nDocling layout-aware paragraph with tables.\n\n## Tables\n\n| a | b |\n|---|---|\n| 1 | 2 |\n';

  function dynamicEmbedPayload() {
    return (texts: string[]) => {
      const vector = (hot: number) => Array.from({ length: 1024 }, (_, i) => (i === hot ? 1 : 0));
      return {
        success: true,
        result: { shape: [texts.length, 1024], data: texts.map((_, i) => [...vector(i % 1024)]) }
      };
    };
  }

  /** Route connector parses by requested engine, embeddings by input size. */
  function stubTwoStage(opts: {
    fast: Record<string, unknown> | { status: number; body: string };
    docling: Record<string, unknown> | { status: number; body: string };
  }) {
    const realFetch = globalThis.fetch;
    const calls: Array<{ url: string; engine: string | null }> = [];
    const embed = dynamicEmbedPayload();
    (globalThis as unknown as { fetch: unknown }).fetch = (async (url: unknown, init: unknown) => {
      const target = String(url);
      if (target.includes('/ai/run/')) {
        const body = JSON.parse(String((init as { body: string }).body)) as { text: string[] };
        return new Response(JSON.stringify(embed(body.text)), { status: 200 });
      }
      const body = JSON.parse(String((init as { body: string }).body)) as { engine?: string };
      calls.push({ url: target, engine: body.engine ?? null });
      // 'fast' -> fast payload; anything else (auto/docling) -> docling payload.
      const route = body.engine === 'fast' ? opts.fast : opts.docling;
      if ('status' in route) {
        return new Response(route.body, { status: route.status });
      }
      return new Response(JSON.stringify(route), { status: 200 });
    }) as unknown as typeof fetch;
    return {
      calls,
      restore: () => {
        globalThis.fetch = realFetch;
      }
    };
  }

  async function seedPdfUpload(sha256: string | null = null): Promise<string> {
    const fileId = await seedUpload({ name: 'big.pdf' });
    if (sha256) {
      await env.DB.prepare('UPDATE agent_uploads SET sha256 = ? WHERE id = ?')
        .bind(sha256, fileId)
        .run();
    }
    return fileId;
  }

  async function seedParsingDoc(fileId: string): Promise<string> {
    const docId = crypto.randomUUID();
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO documents (id, org_id, user_id, file_id, title, mime, status, attempts, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
    )
      .bind(docId, 'org-1', 'u-owner', fileId, 'big.pdf', 'application/pdf', 'parsing', now, now)
      .run();
    return docId;
  }

  async function docRow(id: string) {
    return env.DB.prepare(
      'SELECT status, quality, enhance_status AS enhanceStatus, enhance_error AS enhanceError, parser_version AS parserVersion, chunk_count AS chunkCount FROM documents WHERE id = ?'
    )
      .bind(id)
      .first<{
        status: string;
        quality: string | null;
        enhanceStatus: string | null;
        enhanceError: string | null;
        parserVersion: string | null;
        chunkCount: number;
      }>();
  }

  async function chunkTexts(id: string): Promise<string[]> {
    const rows = await env.DB.prepare(
      'SELECT content FROM document_chunks WHERE document_id = ? ORDER BY chunk_index'
    )
      .bind(id)
      .all<{ content: string }>();
    return rows.results.map((row) => row.content);
  }

  test('PDF goes ready+basic in stage 1, pending enhance', async () => {
    const fileId = await seedPdfUpload();
    const docId = await seedParsingDoc(fileId);
    const stub = stubTwoStage({
      fast: { text: BASIC_MD, engine: 'pypdf', page_count: 3, char_count: BASIC_MD.length },
      docling: { text: ENH_MD, engine: 'docling', docling_json: '{"doc": true}' }
    });
    try {
      await processDocumentIndex(env, { orgId: 'org-1', sub: 'u-owner' }, docId);
      const row = await docRow(docId);
      expect(row?.status).toBe('ready');
      expect(row?.quality).toBe('basic');
      expect(row?.enhanceStatus).toBe('pending');
      expect(row?.parserVersion).toBe('pypdf');
      const texts = await chunkTexts(docId);
      expect(texts.length).toBeGreaterThan(0);
      expect(texts.join('\n')).toContain('Fast extracted paragraph one');
      // Only the fast parse ran; docling was never requested.
      expect(stub.calls.filter((c) => c.url.includes('/files/parse'))).toHaveLength(1);
      expect(stub.calls[0]!.engine).toBe('fast');
    } finally {
      stub.restore();
    }
  });

  test('enhance swaps chunks atomically and marks done', async () => {
    const fileId = await seedPdfUpload();
    const docId = await seedParsingDoc(fileId);
    const stub = stubTwoStage({
      fast: { text: BASIC_MD, engine: 'pypdf', page_count: 3, char_count: BASIC_MD.length },
      docling: { text: ENH_MD, engine: 'docling', docling_json: '{"doc": true}' }
    });
    try {
      await processDocumentIndex(env, { orgId: 'org-1', sub: 'u-owner' }, docId);
      __setDocumentEnhanceForTests(true);
      await runDocumentEnhance(env, { orgId: 'org-1', sub: 'u-owner' }, docId);
      __setDocumentEnhanceForTests(false);
      const row = await docRow(docId);
      expect(row?.status).toBe('ready');
      expect(row?.quality).toBe('enhanced');
      expect(row?.enhanceStatus).toBe('done');
      expect(row?.parserVersion).toBe('docling');
      const texts = await chunkTexts(docId);
      expect(texts.join('\n')).toContain('Docling layout-aware paragraph');
      expect(texts.join('\n')).not.toContain('Fast extracted paragraph one');
      // Both stages ran exactly once each.
      const engines = stub.calls.filter((c) => c.url.includes('/files/parse')).map((c) => c.engine);
      expect(engines).toEqual(['fast', 'docling']);
    } finally {
      stub.restore();
    }
  });

  test('enhance failure keeps basic chunks, stays ready, records enhance_error', async () => {
    const fileId = await seedPdfUpload();
    const docId = await seedParsingDoc(fileId);
    const stub = stubTwoStage({
      fast: { text: BASIC_MD, engine: 'pypdf', page_count: 3, char_count: BASIC_MD.length },
      docling: { status: 500, body: 'connector exploded' }
    });
    try {
      await processDocumentIndex(env, { orgId: 'org-1', sub: 'u-owner' }, docId);
      __setDocumentEnhanceForTests(true);
      // 500s are retryable: attempts 1-2 stay pending, the 3rd exhausts.
      await runDocumentEnhance(env, { orgId: 'org-1', sub: 'u-owner' }, docId);
      let row = await docRow(docId);
      expect(row?.enhanceStatus).toBe('pending');
      await runDocumentEnhance(env, { orgId: 'org-1', sub: 'u-owner' }, docId);
      await runDocumentEnhance(env, { orgId: 'org-1', sub: 'u-owner' }, docId);
      __setDocumentEnhanceForTests(false);
      row = await docRow(docId);
      expect(row?.status).toBe('ready');
      expect(row?.quality).toBe('basic');
      expect(row?.enhanceStatus).toBe('failed');
      expect(row?.enhanceError).toContain('500');
      const texts = await chunkTexts(docId);
      expect(texts.join('\n')).toContain('Fast extracted paragraph one');
    } finally {
      stub.restore();
    }
  });

  test('scanned PDFs take the legacy docling path, never ready+basic', async () => {
    const fileId = await seedPdfUpload();
    const docId = await seedParsingDoc(fileId);
    const stub = stubTwoStage({
      fast: { text: 'x', engine: 'pypdf', page_count: 10, char_count: 10, likely_scanned: true },
      docling: { text: ENH_MD, engine: 'docling', docling_json: '{"doc": true}' }
    });
    try {
      await processDocumentIndex(env, { orgId: 'org-1', sub: 'u-owner' }, docId);
      const row = await docRow(docId);
      expect(row?.status).toBe('ready');
      expect(row?.quality).toBe('enhanced');
      expect(row?.enhanceStatus).toBe('done');
      expect(row?.parserVersion).toBe('docling');
    } finally {
      stub.restore();
    }
  });

  test('empty fast output falls back to docling', async () => {
    const fileId = await seedPdfUpload();
    const docId = await seedParsingDoc(fileId);
    const stub = stubTwoStage({
      fast: { text: '', engine: 'pypdf', page_count: 2, char_count: 0 },
      docling: { text: ENH_MD, engine: 'docling' }
    });
    try {
      await processDocumentIndex(env, { orgId: 'org-1', sub: 'u-owner' }, docId);
      const row = await docRow(docId);
      expect(row?.status).toBe('ready');
      expect(row?.quality).toBe('enhanced');
    } finally {
      stub.restore();
    }
  });

  test('identical bytes reuse a ready sibling without parsing', async () => {
    const sha = 'ab'.repeat(32);
    const fileA = await seedPdfUpload(sha);
    const docA = await seedParsingDoc(fileA);
    const stub = stubTwoStage({
      fast: { text: BASIC_MD, engine: 'pypdf', page_count: 3, char_count: BASIC_MD.length },
      docling: { text: ENH_MD, engine: 'docling' }
    });
    try {
      await processDocumentIndex(env, { orgId: 'org-1', sub: 'u-owner' }, docA);
      const callsBefore = stub.calls.length;
      // Second upload, same bytes, same user.
      const fileB = await seedPdfUpload(sha);
      const docB = await seedParsingDoc(fileB);
      await processDocumentIndex(env, { orgId: 'org-1', sub: 'u-owner' }, docB);
      const rowB = await docRow(docB);
      expect(rowB?.status).toBe('ready');
      expect(rowB?.quality).toBe('basic');
      // No new connector parse for the duplicate.
      expect(stub.calls.length).toBe(callsBefore);
      const textsB = await chunkTexts(docB);
      expect(textsB.join('\n')).toContain('Fast extracted paragraph one');
    } finally {
      stub.restore();
    }
  });

  test('reuse never crosses users', async () => {
    const sha = 'cd'.repeat(32);
    const fileA = await seedPdfUpload(sha);
    const docA = await seedParsingDoc(fileA);
    const stub = stubTwoStage({
      fast: { text: BASIC_MD, engine: 'pypdf', page_count: 3, char_count: BASIC_MD.length },
      docling: { text: ENH_MD, engine: 'docling' }
    });
    try {
      await processDocumentIndex(env, { orgId: 'org-1', sub: 'u-owner' }, docA);
      const callsBefore = stub.calls.length;
      // Same bytes, different user: must parse, not reuse.
      const otherFile = crypto.randomUUID();
      const now = new Date().toISOString();
      await env.DB.prepare(
        'INSERT INTO agent_uploads (id, org_id, user_id, name, mime, size_bytes, storage_key, kind, status, schema_json, sha256, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
        .bind(otherFile, 'org-1', 'u-other', 'big.pdf', 'application/pdf', 100, `k/${otherFile}.pdf`, 'document', 'ready', null, sha, new Date(Date.now() + 86400000).toISOString(), now)
        .run();
      const otherDoc = crypto.randomUUID();
      await env.DB.prepare(
        `INSERT INTO documents (id, org_id, user_id, file_id, title, mime, status, attempts, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
      )
        .bind(otherDoc, 'org-1', 'u-other', otherFile, 'big.pdf', 'application/pdf', 'parsing', now, now)
        .run();
      await processDocumentIndex(env, { orgId: 'org-1', sub: 'u-other' }, otherDoc);
      expect(stub.calls.length).toBeGreaterThan(callsBefore);
      const row = await env.DB.prepare('SELECT status, quality FROM documents WHERE id = ?')
        .bind(otherDoc)
        .first<{ status: string; quality: string }>();
      expect(row?.status).toBe('ready');
      expect(row?.quality).toBe('basic');
    } finally {
      stub.restore();
    }
  });
});

describe('enhance sweeper', () => {
  const BASIC_MD = '# Basic Title\n\nFast extracted paragraph one.\n\n## Section\n\nMore fast text here.\n';

  beforeEach(() => {
    (env as unknown as Record<string, string>).INTERNAL_PURGE_TOKEN = 'test-internal-token';
  });

  function stubBasic() {
    const realFetch = globalThis.fetch;
    const embed = (texts: string[]) => ({
      success: true,
      result: {
        shape: [texts.length, 1024],
        data: texts.map((_, i) => Array.from({ length: 1024 }, (__, j) => (j === i % 1024 ? 1 : 0)))
      }
    });
    (globalThis as unknown as { fetch: unknown }).fetch = (async (url: unknown, init: unknown) => {
      const target = String(url);
      if (target.includes('/ai/run/')) {
        const body = JSON.parse(String((init as { body: string }).body)) as { text: string[] };
        return new Response(JSON.stringify(embed(body.text)), { status: 200 });
      }
      const body = JSON.parse(String((init as { body: string }).body)) as { engine?: string };
      if (body.engine === 'docling') {
        return new Response(JSON.stringify({ text: '# Enhanced\n\ndocling text', engine: 'docling' }), {
          status: 200
        });
      }
      return new Response(
        JSON.stringify({ text: BASIC_MD, engine: 'pypdf', page_count: 3, char_count: BASIC_MD.length }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;
    return () => {
      globalThis.fetch = realFetch;
    };
  }

  async function readyBasicDoc(): Promise<string> {
    const fileId = crypto.randomUUID();
    const now = new Date().toISOString();
    await env.DB.prepare(
      'INSERT INTO agent_uploads (id, org_id, user_id, name, mime, size_bytes, storage_key, kind, status, schema_json, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
      .bind(fileId, 'org-1', 'u-owner', 'big.pdf', 'application/pdf', 100, `k/${fileId}.pdf`, 'document', 'ready', null, new Date(Date.now() + 86400000).toISOString(), now)
      .run();
    const docId = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO documents (id, org_id, user_id, file_id, title, mime, status, attempts, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
    )
      .bind(docId, 'org-1', 'u-owner', fileId, 'big.pdf', 'application/pdf', 'parsing', now, now)
      .run();
    await processDocumentIndex(env, { orgId: 'org-1', sub: 'u-owner' }, docId);
    return docId;
  }

  test('sweeper runs pending enhances without demoting ready rows', async () => {
    const restore = stubBasic();
    try {
      const docId = await readyBasicDoc();
      let row = await env.DB.prepare(
        'SELECT status, quality, enhance_status AS enhanceStatus FROM documents WHERE id = ?'
      )
        .bind(docId)
        .first<{ status: string; quality: string; enhanceStatus: string }>();
      expect(row?.status).toBe('ready');
      expect(row?.quality).toBe('basic');
      expect(row?.enhanceStatus).toBe('pending');
      // Age past the orphan cutoff so the sweeper may claim it.
      await env.DB.prepare('UPDATE documents SET updated_at = ? WHERE id = ?')
        .bind(new Date(Date.now() - 10 * 60 * 1000).toISOString(), docId)
        .run();
      const res = await handleInternalProcessPending(
        env,
        new Request('https://gw/api/internal/documents/process-pending', {
          method: 'POST',
          headers: { authorization: 'Bearer test-internal-token' }
        })
      );
      expect(res.status).toBe(200);
      row = await env.DB.prepare(
        'SELECT status, quality, enhance_status AS enhanceStatus FROM documents WHERE id = ?'
      )
        .bind(docId)
        .first<{ status: string; quality: string; enhanceStatus: string }>();
      expect(row?.status).toBe('ready');
      expect(row?.quality).toBe('enhanced');
      expect(row?.enhanceStatus).toBe('done');
    } finally {
      restore();
    }
  });

  test('sweeper ignores fresh pending rows but restarts stale running ones', async () => {
    const restore = stubBasic();
    try {
      const docId = await readyBasicDoc();
      // Fresh pending: too young for the orphan cutoff, left alone.
      let res = await handleInternalProcessPending(
        env,
        new Request('https://gw/api/internal/documents/process-pending', {
          method: 'POST',
          headers: { authorization: 'Bearer test-internal-token' }
        })
      );
      expect(res.status).toBe(200);
      let row = await env.DB.prepare('SELECT enhance_status AS enhanceStatus FROM documents WHERE id = ?')
        .bind(docId)
        .first<{ enhanceStatus: string }>();
      // The first sweep claimed+ran it (pending with old updated_at? no —
      // updated_at is fresh, so it stays pending).
      expect(row?.enhanceStatus).toBe('pending');
      // Age it past the enhance-stale cutoff while running: reclaimed.
      const { ENHANCE_STALE_MS } = await import('./documents');
      const old = new Date(Date.now() - ENHANCE_STALE_MS - 60_000).toISOString();
      await env.DB.prepare("UPDATE documents SET enhance_status = ?, updated_at = ? WHERE id = ?")
        .bind('running', old, docId)
        .run();
      res = await handleInternalProcessPending(
        env,
        new Request('https://gw/api/internal/documents/process-pending', {
          method: 'POST',
          headers: { authorization: 'Bearer test-internal-token' }
        })
      );
      expect(res.status).toBe(200);
      row = await env.DB.prepare(
        'SELECT status, quality, enhance_status AS enhanceStatus FROM documents WHERE id = ?'
      )
        .bind(docId)
        .first<{ status: string; quality: string; enhanceStatus: string }>();
      expect(row?.status).toBe('ready');
      expect(row?.enhanceStatus).toBe('done');
    } finally {
      restore();
    }
  });
});

describe('image caption downgrade (ready + caption_failed, never failed)', () => {
  async function seedImageUpload(name = 'photo.png'): Promise<string> {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    await env.DB.prepare(
      'INSERT INTO agent_uploads (id, org_id, user_id, name, mime, size_bytes, storage_key, kind, status, schema_json, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
      .bind(id, 'org-1', 'u-owner', name, 'image/png', 100, `k/${id}.png`, 'image', 'ready', null, new Date(Date.now() + 86400000).toISOString(), now)
      .run();
    return id;
  }

  async function seedParsingImage(fileId: string): Promise<string> {
    const docId = crypto.randomUUID();
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO documents (id, org_id, user_id, file_id, title, mime, status, attempts, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
    )
      .bind(docId, 'org-1', 'u-owner', fileId, 'photo.png', 'image/png', 'parsing', now, now)
      .run();
    return docId;
  }

  /** Route caption calls to a scripted response, embeddings to-sized vectors. */
  function stubCaptionFetch(caption: { status: number; body: string }) {
    const realFetch = globalThis.fetch;
    (globalThis as unknown as { fetch: unknown }).fetch = (async (url: unknown, init: unknown) => {
      const target = String(url);
      if (target.includes('/ai/run/') && !target.includes('llama-3.2')) {
        let count = 1;
        try {
          const body = JSON.parse(String((init as { body?: unknown })?.body)) as { text?: unknown };
          if (Array.isArray(body?.text)) count = body.text.length;
        } catch {
          count = 1;
        }
        return new Response(JSON.stringify(embeddingPayload(count)), { status: 200 });
      }
      return new Response(caption.body, { status: caption.status });
    }) as unknown as typeof fetch;
    return () => {
      globalThis.fetch = realFetch;
    };
  }

  async function imageRow(id: string) {
    return env.DB.prepare(
      'SELECT status, quality, enhance_status AS enhanceStatus, caption_status AS captionStatus, caption_error AS captionError, chunk_count AS chunkCount, attempts FROM documents WHERE id = ?'
    )
      .bind(id)
      .first<{
        status: string;
        quality: string;
        enhanceStatus: string;
        captionStatus: string;
        captionError: string | null;
        chunkCount: number;
        attempts: number;
      }>();
  }

  test('5016 license error degrades immediately without consuming retries', async () => {
    const fileId = await seedImageUpload();
    const docId = await seedParsingImage(fileId);
    const restore = stubCaptionFetch({
      status: 403,
      body: JSON.stringify({
        success: false,
        errors: [{ code: 5016, message: 'Thank you for agreeing to this model\u2019s terms.' }]
      })
    });
    try {
      await processImageIndex(env, { orgId: 'org-1', sub: 'u-owner' }, docId);
      const row = await imageRow(docId);
      expect(row?.status).toBe('ready');
      expect(row?.quality).toBe('enhanced');
      expect(row?.captionStatus).toBe('failed');
      expect(row?.captionError).toContain('5016');
      expect(row?.captionError).toContain('agree');
      expect(row?.chunkCount).toBe(0);
      expect(row?.attempts).toBe(0);
      // The sweeper must not touch it: still ready+failed, no parsing.
      (env as unknown as Record<string, string>).INTERNAL_PURGE_TOKEN = 'test-internal-token';
      const res = await handleInternalProcessPending(
        env,
        new Request('https://gw/api/internal/documents/process-pending', {
          method: 'POST',
          headers: { Authorization: 'Bearer test-internal-token' }
        })
      );
      expect(res.status).toBe(200);
      const after = await imageRow(docId);
      expect(after?.status).toBe('ready');
      expect(after?.captionStatus).toBe('failed');
      expect(after?.attempts).toBe(0);
    } finally {
      restore();
    }
  });

  test('transient caption failures retry, then degrade instead of failing', async () => {
    const fileId = await seedImageUpload();
    const docId = await seedParsingImage(fileId);
    const restore = stubCaptionFetch({ status: 500, body: 'overloaded' });
    try {
      await processImageIndex(env, { orgId: 'org-1', sub: 'u-owner' }, docId);
      let row = await imageRow(docId);
      expect(row?.status).toBe('parsing');
      expect(row?.attempts).toBe(1);
      await processImageIndex(env, { orgId: 'org-1', sub: 'u-owner' }, docId);
      await processImageIndex(env, { orgId: 'org-1', sub: 'u-owner' }, docId);
      row = await imageRow(docId);
      expect(row?.status).toBe('ready');
      expect(row?.captionStatus).toBe('failed');
      expect(row?.captionError).toContain('500');
      expect(row?.chunkCount).toBe(0);
    } finally {
      restore();
    }
  });

  test('reindex after a caption failure recovers to ok with chunks', async () => {
    const fileId = await seedImageUpload();
    const docId = await seedParsingImage(fileId);
    const failing = stubCaptionFetch({ status: 500, body: 'overloaded' });
    try {
      await processImageIndex(env, { orgId: 'org-1', sub: 'u-owner' }, docId);
      await processImageIndex(env, { orgId: 'org-1', sub: 'u-owner' }, docId);
      await processImageIndex(env, { orgId: 'org-1', sub: 'u-owner' }, docId);
      let row = await imageRow(docId);
      expect(row?.captionStatus).toBe('failed');
    } finally {
      failing();
    }
    // Manual re-index with a working caption backend.
    const working = stubCaptionFetch({
      status: 200,
      body: JSON.stringify({ success: true, result: { response: 'A sunset over hills. Visible text: none' } })
    });
    try {
      const res = await handleDocuments(
        env,
        makeIdentity(),
        new Request('https://gateway/api/test', { method: 'POST' }),
        new URL(`https://gateway/api/documents/${fileId}/index`)
      );
      expect(res.status).toBe(202);
      await processImageIndex(env, { orgId: 'org-1', sub: 'u-owner' }, docId);
      const row = await imageRow(docId);
      expect(row?.status).toBe('ready');
      expect(row?.captionStatus).toBe('ok');
      expect(row?.captionError).toBeNull();
      expect(row?.chunkCount).toBeGreaterThan(0);
      const chunks = await env.DB.prepare('SELECT content FROM document_chunks WHERE document_id = ?')
        .bind(docId)
        .all<{ content: string }>();
      expect(chunks.results.map((c) => c.content).join('\n')).toContain('sunset over hills');
    } finally {
      working();
    }
  });
});

describe('docling busy backoff (no attempt budget consumed)', () => {
  const BASIC_MD = '# Basic Title\n\nFast extracted paragraph one.\n\n## Section\n\nMore fast text here.\n';
  const ENH_MD = '# Enhanced Title\n\nDocling layout-aware paragraph.\n';

  beforeEach(() => {
    (env as unknown as Record<string, string>).INTERNAL_PURGE_TOKEN = 'test-internal-token';
  });

  function stubBusyThenSuccess() {
    const realFetch = globalThis.fetch;
    let calls = 0;
    (globalThis as unknown as { fetch: unknown }).fetch = (async (url: unknown, init: unknown) => {
      const target = String(url);
      if (target.includes('/ai/run/')) {
        const body = JSON.parse(String((init as { body?: unknown })?.body)) as { text?: unknown };
        const n = Array.isArray(body?.text) ? body.text.length : 1;
        return new Response(
          JSON.stringify({
            success: true,
            result: {
              shape: [n, 1024],
              data: Array.from({ length: n }, (_, i) =>
                Array.from({ length: 1024 }, (__, j) => (j === i % 1024 ? 1 : 0))
              )
            }
          }),
          { status: 200 }
        );
      }
      const body = JSON.parse(String((init as { body?: unknown })?.body)) as { engine?: string };
      if (body.engine === 'fast' || !body.engine) {
        calls += 1;
        if (calls === 1) {
          return new Response(
            JSON.stringify({ text: BASIC_MD, engine: 'pypdf', page_count: 3, char_count: BASIC_MD.length }),
            { status: 200 }
          );
        }
      }
      return new Response(
        JSON.stringify({ text: ENH_MD, engine: 'docling', docling_json: '{"doc": true}' }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;
    return {
      restore: () => {
        globalThis.fetch = realFetch;
      }
    };
  }

  function stubBusyAlways() {
    const realFetch = globalThis.fetch;
    let parseCalls = 0;
    (globalThis as unknown as { fetch: unknown }).fetch = (async (url: unknown, init: unknown) => {
      const target = String(url);
      if (target.includes('/ai/run/')) {
        return new Response(JSON.stringify({ success: true, result: { shape: [1, 1024], data: [[]] } }), {
          status: 200
        });
      }
      parseCalls += 1;
      const body = JSON.parse(String((init as { body?: unknown })?.body)) as { engine?: string };
      if (body.engine === 'fast') {
        // Empty fast text falls through to the legacy docling path.
        return new Response(JSON.stringify({ text: '', engine: 'pypdf' }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ detail: 'Docling overloaded: too many concurrent conversions, retry shortly.' }),
        { status: 503, headers: { 'Retry-After': '120' } }
      );
    }) as unknown as typeof fetch;
    return {
      get parseCalls() {
        return parseCalls;
      },
      restore: () => {
        globalThis.fetch = realFetch;
      }
    };
  }

  async function seedPdfDoc(sha: string | null = null): Promise<{ fileId: string; docId: string }> {
    const fileId = crypto.randomUUID();
    const now = new Date().toISOString();
    await env.DB.prepare(
      'INSERT INTO agent_uploads (id, org_id, user_id, name, mime, size_bytes, storage_key, kind, status, schema_json, sha256, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
      .bind(fileId, 'org-1', 'u-owner', 'big.pdf', 'application/pdf', 100, `k/${fileId}.pdf`, 'document', 'ready', null, sha, new Date(Date.now() + 86400000).toISOString(), now)
      .run();
    const docId = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO documents (id, org_id, user_id, file_id, title, mime, status, attempts, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
    )
      .bind(docId, 'org-1', 'u-owner', fileId, 'big.pdf', 'application/pdf', 'parsing', now, now)
      .run();
    return { fileId, docId };
  }

  async function docRow(id: string) {
    return env.DB.prepare(
      'SELECT status, attempts, not_before_at AS notBeforeAt, busy_strikes AS busyStrikes, enhance_status AS enhanceStatus, enhance_attempts AS enhanceAttempts, error FROM documents WHERE id = ?'
    )
      .bind(id)
      .first<{
        status: string;
        attempts: number;
        notBeforeAt: string | null;
        busyStrikes: number;
        enhanceStatus: string;
        enhanceAttempts: number;
        error: string | null;
      }>();
  }

  async function sweep() {
    return handleInternalProcessPending(
      env,
      new Request('https://gw/api/internal/documents/process-pending', {
        method: 'POST',
        headers: { Authorization: 'Bearer test-internal-token' }
      })
    );
  }

  test('main path busy keeps parsing, skips attempts, and backs off the sweeper', async () => {
    const { docId } = await seedPdfDoc();
    const stub = stubBusyAlways();
    try {
      // Scanned-looking PDF so the legacy docling path runs (fast would succeed).
      await processDocumentIndex(env, { orgId: 'org-1', sub: 'u-owner' }, docId);
      let row = await docRow(docId);
      expect(row?.status).toBe('parsing');
      expect(row?.attempts).toBe(0);
      expect(row?.busyStrikes).toBe(1);
      expect(row?.notBeforeAt).not.toBeNull();
      expect(row?.error).toContain('overloaded');
      // Sweeper must not touch it while the backoff window holds.
      const before = stub.parseCalls;
      const res = await sweep();
      expect(res.status).toBe(200);
      row = await docRow(docId);
      expect(row?.status).toBe('parsing');
      expect(row?.attempts).toBe(0);
      expect(stub.parseCalls).toBe(before);
    } finally {
      stub.restore();
    }
  });

  test('busy strikes exhaust to failed without consuming attempts', async () => {
    const { docId } = await seedPdfDoc();
    const old = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    await env.DB.prepare('UPDATE documents SET busy_strikes = ?, not_before_at = ?, updated_at = ? WHERE id = ?')
      .bind(35, old, old, docId)
      .run();
    const stub = stubBusyAlways();
    try {
      await processDocumentIndex(env, { orgId: 'org-1', sub: 'u-owner' }, docId);
      const row = await docRow(docId);
      expect(row?.status).toBe('failed');
      expect(row?.attempts).toBe(0);
      expect(row?.busyStrikes).toBe(36);
    } finally {
      stub.restore();
    }
  });

  test('enhance busy keeps pending, records backoff, spends no enhance attempts', async () => {
    const { docId } = await seedPdfDoc();
    // Get to ready+basic first.
    const ok = stubBusyThenSuccess();
    try {
      await processDocumentIndex(env, { orgId: 'org-1', sub: 'u-owner' }, docId);
    } finally {
      ok.restore();
    }
    let row = await docRow(docId);
    expect(row?.status).toBe('ready');
    expect(row?.enhanceStatus).toBe('pending');
    // Now the enhance path hits a busy connector.
    const busy = stubBusyAlways();
    try {
      await runDocumentEnhance(env, { orgId: 'org-1', sub: 'u-owner' }, docId);
      row = await docRow(docId);
      expect(row?.status).toBe('ready');
      expect(row?.enhanceStatus).toBe('pending');
      expect(row?.enhanceAttempts).toBe(0);
      expect(row?.notBeforeAt).not.toBeNull();
      // Sweeper respects the backoff: no new enhance run.
      const res = await sweep();
      expect(res.status).toBe(200);
      row = await docRow(docId);
      expect(row?.enhanceStatus).toBe('pending');
    } finally {
      busy.restore();
    }
  });

  test('enhance rejects non-docling engines instead of stamping enhanced', async () => {
    const { docId } = await seedPdfDoc();
    const ok = stubBusyThenSuccess();
    try {
      await processDocumentIndex(env, { orgId: 'org-1', sub: 'u-owner' }, docId);
    } finally {
      ok.restore();
    }
    // Docling endpoint answers with a legacy payload (misconfigured path).
    const realFetch = globalThis.fetch;
    (globalThis as unknown as { fetch: unknown }).fetch = (async (url: unknown, init: unknown) => {
      const target = String(url);
      if (target.includes('/ai/run/')) {
        return new Response(JSON.stringify({ success: true, result: { shape: [1, 1024], data: [[]] } }), {
          status: 200
        });
      }
      return new Response(JSON.stringify({ text: 'pypdf text', engine: 'pypdf' }), { status: 200 });
    }) as unknown as typeof fetch;
    try {
      await runDocumentEnhance(env, { orgId: 'org-1', sub: 'u-owner' }, docId);
      const row = await env.DB.prepare(
        'SELECT status, quality, enhance_status AS enhanceStatus, enhance_error AS enhanceError, parser_version AS parserVersion FROM documents WHERE id = ?'
      )
        .bind(docId)
        .first<{ status: string; quality: string; enhanceStatus: string; enhanceError: string | null; parserVersion: string | null }>();
      expect(row?.status).toBe('ready');
      expect(row?.quality).toBe('basic');
      expect(row?.enhanceStatus).toBe('failed');
      expect(row?.enhanceError).toContain('non-docling engine');
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test('enhance copies a same-hash sibling that finished later, without re-running docling', async () => {
    const sha = 'ef'.repeat(32);
    const a = await seedPdfDoc(sha);
    const ok = stubBusyThenSuccess();
    let parseCalls = 0;
    const realFetch = globalThis.fetch;
    try {
      // A indexes basic only (no enhance yet) ...
      await processDocumentIndex(env, { orgId: 'org-1', sub: 'u-owner' }, a.docId);
      // ... then B reuses the basic chunks and stays pending ...
      const b = await seedPdfDoc(sha);
      await processDocumentIndex(env, { orgId: 'org-1', sub: 'u-owner' }, b.docId);
      let rowB = await env.DB.prepare('SELECT enhance_status AS enhanceStatus, quality FROM documents WHERE id = ?')
        .bind(b.docId)
        .first<{ enhanceStatus: string; quality: string }>();
      expect(rowB?.enhanceStatus).toBe('pending');
      expect(rowB?.quality).toBe('basic');
      // ... then A enhances to done ...
      await runDocumentEnhance(env, { orgId: 'org-1', sub: 'u-owner' }, a.docId);
      const rowA = await env.DB.prepare('SELECT enhance_status AS enhanceStatus FROM documents WHERE id = ?')
        .bind(a.docId)
        .first<{ enhanceStatus: string }>();
      expect(rowA?.enhanceStatus).toBe('done');
      // ... then B enhances by copying A instead of parsing again.
      (globalThis as unknown as { fetch: unknown }).fetch = (async (url: unknown, init: unknown) => {
        const target = String(url);
        if (target.includes('/files/parse')) parseCalls += 1;
        return realFetch(url, init);
      }) as unknown as typeof fetch;
      await runDocumentEnhance(env, { orgId: 'org-1', sub: 'u-owner' }, b.docId);
      rowB = await env.DB.prepare(
        'SELECT enhance_status AS enhanceStatus, quality, parser_version AS parserVersion, chunk_count AS chunkCount FROM documents WHERE id = ?'
      )
        .bind(b.docId)
        .first<{ enhanceStatus: string; quality: string; parserVersion: string; chunkCount: number }>();
      expect(rowB?.enhanceStatus).toBe('done');
      expect(rowB?.quality).toBe('enhanced');
      expect(rowB?.chunkCount).toBeGreaterThan(0);
      expect(parseCalls).toBe(0);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test('concurrent same-hash enhances do not duplicate docling work', async () => {
    const sha = 'ab'.repeat(32);
    const a = await seedPdfDoc(sha);
    const ok = stubBusyThenSuccess();
    let parseCalls = 0;
    const realFetch = globalThis.fetch;
    try {
      await processDocumentIndex(env, { orgId: 'org-1', sub: 'u-owner' }, a.docId);
      const b = await seedPdfDoc(sha);
      await processDocumentIndex(env, { orgId: 'org-1', sub: 'u-owner' }, b.docId);
      // A starts enhancing (holds the slot for this sha) ...
      const now = new Date().toISOString();
      await env.DB.prepare("UPDATE documents SET enhance_status = ?, updated_at = ? WHERE id = ?")
        .bind('running', now, a.docId)
        .run();
      // ... B must not start a second docling run for the same bytes.
      (globalThis as unknown as { fetch: unknown }).fetch = (async (url: unknown, init: unknown) => {
        if (String(url).includes('/files/parse')) parseCalls += 1;
        return realFetch(url, init);
      }) as unknown as typeof fetch;
      await runDocumentEnhance(env, { orgId: 'org-1', sub: 'u-owner' }, b.docId);
      const rowB = await env.DB.prepare('SELECT enhance_status AS enhanceStatus FROM documents WHERE id = ?')
        .bind(b.docId)
        .first<{ enhanceStatus: string }>();
      expect(rowB?.enhanceStatus).toBe('pending');
      expect(parseCalls).toBe(0);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test('busy detection prefers the flag, falls back to the overload message', async () => {
    const { isDoclingBusyError } = await import('./documents');
    const flagged = Object.assign(new Error('boom'), { doclingBusy: true });
    expect(isDoclingBusyError(flagged)).toBe(true);
    expect(isDoclingBusyError(new Error('Connector /files/parse failed (503): Docling overloaded: retry later.'))).toBe(true);
    expect(isDoclingBusyError(new Error('Connector /files/parse failed (500): boom'))).toBe(false);
    expect(isDoclingBusyError(new Error('fetch failed'))).toBe(false);
    expect(isDoclingBusyError(null)).toBe(false);
  });

  test('busy backoff and enhance timeout constants are sane', async () => {
    const { busyBackoffMs } = await import('./documents');
    expect(busyBackoffMs(1)).toBe(2 * 60_000);
    expect(busyBackoffMs(5)).toBe(10 * 60_000);
    expect(busyBackoffMs(100)).toBe(10 * 60_000);
    const { ENHANCE_STALE_MS, enhanceParseTimeoutMs } = await import('./documents');
    const envLike = { ENHANCE_PARSE_TIMEOUT_MINUTES: '45' } as never;
    expect(enhanceParseTimeoutMs(envLike)).toBe(45 * 60_000);
    expect(enhanceParseTimeoutMs({} as never)).toBe(45 * 60_000);
    expect(ENHANCE_STALE_MS).toBeGreaterThan(45 * 60_000);
  });
});
