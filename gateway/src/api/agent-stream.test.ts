// Tests for agent attachment consumption (plan 008 P2): stream verification
// (404/410/400s), vision parts, doc inlining + truncation, query_file
// guards, non-vision fallback, and thread-history attachment mapping.
// Uses bun:sqlite as a D1 stand-in (same harness shape as
// agent-files.test.ts) with minimal plan-008 tables. The `attachments_json`
// column is created explicitly here because the legacy sqlite
// `migrations/` dir predates it (same reason agent-files.test.ts ensures
// `agent_uploads` explicitly).

import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { handleAgentStream, handleAgentThread, loadHistoryImages, loadThreadHistory, shouldAutoIncludeHistoryImages, type VerifiedAttachment } from './agent';
import {
  __setAgentS3ClientForTests,
  buildHistoryMessages,
  persistAssistantReply,
  referencesOnlyAllowed,
  resolveAttachmentContext,
  runQueryFile,
  withAttachmentPrefix
} from '../agents/service';
import type { Env, Identity } from '../types';

const DDL = `
CREATE TABLE IF NOT EXISTS agent_threads (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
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
  thinking_json TEXT,
  commentary_json TEXT,
  tool_digest TEXT,
  duration_ms INTEGER,
  attachments_json TEXT,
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
CREATE TABLE IF NOT EXISTS agent_uploads (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  mime TEXT NOT NULL DEFAULT 'application/octet-stream',
  size_bytes INTEGER NOT NULL DEFAULT 0,
  storage_key TEXT NOT NULL,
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

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    }
  });
}

function makeS3Stub() {
  const objects = new Map<string, { body: Uint8Array; contentType: string }>();
  return {
    objects,
    async send(command: any): Promise<any> {
      const name = command.constructor.name as string;
      if (name === 'GetObjectCommand') {
        const hit = objects.get(`${command.input.Bucket}/${command.input.Key}`);
        if (!hit) {
          const error = new Error('NoSuchKey');
          error.name = 'NoSuchKey';
          throw error;
        }
        return { Body: streamOf(hit.body), ContentType: hit.contentType };
      }
      throw new Error(`unexpected S3 command: ${name}`);
    }
  };
}

type S3Stub = ReturnType<typeof makeS3Stub>;

let sqlite: Database;
let env: Env;
let s3: S3Stub;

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

function streamRequest(body: unknown): Request {
  return new Request('https://gateway/api/ai-chat/stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

async function seedThread(id = 'thread-1'): Promise<string> {
  const now = new Date().toISOString();
  await env.DB.prepare(
    'INSERT INTO agent_threads (id, org_id, user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).bind(id, 'org-1', 'u-owner', 't', now, now).run();
  return id;
}

async function seedUpload(opts: {
  id?: string;
  orgId?: string;
  userId?: string;
  name?: string;
  mime?: string;
  sizeBytes?: number;
  storageKey?: string;
  kind?: string;
  schemaJson?: string | null;
  expiresAt?: string;
}): Promise<string> {
  const id = opts.id ?? crypto.randomUUID();
  const now = new Date().toISOString();
  await env.DB.prepare(
    'INSERT INTO agent_uploads (id, org_id, user_id, name, mime, size_bytes, storage_key, kind, status, schema_json, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  )
    .bind(
      id,
      opts.orgId ?? 'org-1',
      opts.userId ?? 'u-owner',
      opts.name ?? 'file.bin',
      opts.mime ?? 'application/octet-stream',
      opts.sizeBytes ?? 10,
      opts.storageKey ?? `agent-uploads/org-1/u-owner/${id}/file.bin`,
      opts.kind ?? 'document',
      'ready',
      opts.schemaJson ?? null,
      opts.expiresAt ?? new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString(),
      now
    )
    .run();
  return id;
}

function verifiedOf(opts: {
  fileId: string;
  name?: string;
  mime?: string;
  kind?: string;
  storageKey?: string;
  schemaJson?: string | null;
}): VerifiedAttachment {
  return {
    fileId: opts.fileId,
    name: opts.name ?? 'file.bin',
    mime: opts.mime ?? 'application/octet-stream',
    kind: opts.kind ?? 'document',
    storageKey: opts.storageKey ?? `k/${opts.fileId}`,
    schemaJson: opts.schemaJson ?? null
  };
}

beforeEach(() => {
  sqlite = new Database(':memory:');
  sqlite.exec(DDL);
  env = {
    DB: buildD1(sqlite),
    MINIO_ENDPOINT: 'http://minio.local:9000',
    MINIO_BUCKET: 'test-bucket',
    MINIO_ACCESS_KEY: 'test-key',
    MINIO_SECRET_KEY: 'test-secret'
  } as Env;
  s3 = makeS3Stub();
  __setAgentS3ClientForTests(s3);
});

afterEach(() => {
  __setAgentS3ClientForTests(undefined);
  sqlite.close();
});

describe('POST /api/ai-chat/stream attachment verification', () => {
  test('unknown fileId → 404', async () => {
    await seedThread();
    const response = await handleAgentStream(
      env,
      makeIdentity(),
      streamRequest({ threadId: 'thread-1', message: 'hello', attachments: [{ fileId: crypto.randomUUID(), kind: 'document' }] })
    );
    expect(response.status).toBe(404);
    const payload = (await response.json()) as { success: boolean };
    expect(payload.success).toBe(false);
  });

  test("other user's fileId → 404 (never 403)", async () => {
    await seedThread();
    const foreignId = await seedUpload({ userId: 'u-other', name: 'secret.txt' });
    const response = await handleAgentStream(
      env,
      makeIdentity(),
      streamRequest({ threadId: 'thread-1', message: 'hello', attachments: [{ fileId: foreignId, kind: 'document' }] })
    );
    expect(response.status).toBe(404);
    expect(response.status).not.toBe(403);
  });

  test('expired fileId → 410', async () => {
    await seedThread();
    const id = await seedUpload({ name: 'old.txt', expiresAt: new Date(Date.now() - 1000).toISOString() });
    // Expiry only applies to temporary uploads; saved files never expire.
    await env.DB.prepare('UPDATE agent_uploads SET is_ephemeral = 1 WHERE id = ?').bind(id).run();
    const response = await handleAgentStream(
      env,
      makeIdentity(),
      streamRequest({ threadId: 'thread-1', message: 'hello', attachments: [{ fileId: id, kind: 'document' }] })
    );
    expect(response.status).toBe(410);
  });

  test('saved files ignore expiry (never treated as expired)', async () => {
    await seedThread();
    // Saved (is_ephemeral=0) with a past expiry must still be usable —
    // only temporary uploads can expire.
    const savedId = await seedUpload({ name: 'saved-old.png', kind: 'image', storageKey: 'k/saved-old.png' });
    await env.DB.prepare('UPDATE agent_uploads SET expires_at = ? WHERE id = ?')
      .bind(new Date(Date.now() - 1000).toISOString(), savedId)
      .run();
    const expiredId = await seedUpload({ name: 'tmp-old.png', kind: 'image', storageKey: 'k/tmp-old.png' });
    await env.DB.prepare("UPDATE agent_uploads SET expires_at = ?, is_ephemeral = 1 WHERE id = ?")
      .bind(new Date(Date.now() - 1000).toISOString(), expiredId)
      .run();
    await seedMessageAt('thread-1', [{ fileId: savedId, kind: 'image' }], '2026-01-01T00:00:01.000Z');
    await seedMessageAt('thread-1', [{ fileId: expiredId, kind: 'image' }], '2026-01-01T00:00:02.000Z');
    const images = await loadHistoryImages(env, makeIdentity(), 'thread-1', []);
    expect(images.map((entry) => entry.fileId)).toEqual([savedId]);
  });

  async function seedMessageAt(threadId: string, attachments: unknown, createdAt: string): Promise<void> {
    await env.DB.prepare(
      'INSERT INTO agent_messages (id, thread_id, role, content, attachments_json, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind(crypto.randomUUID(), threadId, 'user', 'q', JSON.stringify(attachments), createdAt).run();
  }

  test('>10 attachments → 400', async () => {
    await seedThread();
    const attachments = Array.from({ length: 11 }, () => ({ fileId: crypto.randomUUID(), kind: 'document' }));
    const response = await handleAgentStream(
      env,
      makeIdentity(),
      streamRequest({ threadId: 'thread-1', message: 'hello', attachments })
    );
    expect(response.status).toBe(400);
  });

  test('malformed fileId → 400', async () => {
    await seedThread();
    const response = await handleAgentStream(
      env,
      makeIdentity(),
      streamRequest({ threadId: 'thread-1', message: 'hello', attachments: [{ fileId: 'not-a-uuid', kind: 'document' }] })
    );
    expect(response.status).toBe(400);
  });
});

describe('follow-up history images', () => {
  async function seedMessage(threadId: string, attachments: unknown, createdAt: string): Promise<void> {
    await env.DB.prepare(
      'INSERT INTO agent_messages (id, thread_id, role, content, attachments_json, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind(crypto.randomUUID(), threadId, 'user', 'q', JSON.stringify(attachments), createdAt).run();
  }

  test('returns recent images, skips expired, foreign and non-image files', async () => {
    await seedThread();
    const keep = await seedUpload({ name: 'keep.png', kind: 'image', storageKey: 'k/keep.png' });
    const old = await seedUpload({ name: 'old.png', kind: 'image', storageKey: 'k/old.png' });
    const expired = await seedUpload({
      name: 'gone.png',
      kind: 'image',
      storageKey: 'k/gone.png',
      expiresAt: new Date(Date.now() - 1000).toISOString()
    });
    const foreign = await seedUpload({ name: 'secret.png', kind: 'image', storageKey: 'k/secret.png', userId: 'u-other' });
    await seedUpload({ name: 'doc.pdf', kind: 'document', storageKey: 'k/doc.pdf' });
    const docId = await seedUpload({ name: 'doc2.pdf', kind: 'document', storageKey: 'k/doc2.pdf' });
    await seedMessage('thread-1', [{ fileId: foreign, kind: 'image' }], '2026-01-01T00:00:01.000Z');
    await seedMessage('thread-1', [{ fileId: expired, kind: 'image' }], '2026-01-01T00:00:02.000Z');
    await seedMessage(
      'thread-1',
      [
        { fileId: old, kind: 'image' },
        { fileId: docId, kind: 'document' }
      ],
      '2026-01-01T00:00:03.000Z'
    );
    await seedMessage('thread-1', [{ fileId: keep, kind: 'image' }], '2026-01-01T00:00:04.000Z');
    // Duplicate reference to the same file in two turns resolves once.
    await seedMessage('thread-1', [{ fileId: old, kind: 'image' }], '2026-01-01T00:00:05.000Z');

    const images = await loadHistoryImages(env, makeIdentity(), 'thread-1', []);
    expect(images.map((entry) => entry.fileId)).toEqual([old, keep]);
    expect(images[0]!.storageKey).toBe('k/old.png');
  });

  test('current turn with new attachments suppresses history pixels', async () => {
    await seedThread();
    const old = await seedUpload({ name: 'old.png', kind: 'image', storageKey: 'k/old.png' });
    await seedMessage('thread-1', [{ fileId: old, kind: 'image' }], '2026-01-01T00:00:01.000Z');
    // Any new verified attachment (here a table) means the fresh files are
    // the referent — history images stay out.
    const images = await loadHistoryImages(env, makeIdentity(), 'thread-1', [
      verifiedOf({ fileId: crypto.randomUUID(), name: 't.csv', kind: 'table', storageKey: 'k/t.csv' })
    ]);
    expect(images).toEqual([]);
  });

  test('caps at two images, newest first', async () => {
    await seedThread();
    const ids: string[] = [];
    for (let index = 0; index < 4; index++) {
      ids.push(await seedUpload({ name: `p${index}.png`, kind: 'image', storageKey: `k/p${index}.png` }));
    }
    for (let index = 0; index < 4; index++) {
      await seedMessage(
        'thread-1',
        [{ fileId: ids[index], kind: 'image' }],
        `2026-01-01T00:00:0${index + 1}.000Z`
      );
    }
    const images = await loadHistoryImages(env, makeIdentity(), 'thread-1', []);
    expect(images.map((entry) => entry.name)).toEqual(['p3.png', 'p2.png']);
  });
});

describe('attachment resolution into the model call', () => {
  test('image parts built with data: prefix on the HumanMessage', async () => {
    const key = 'k/photo.png';
    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
    s3.objects.set(`test-bucket/${key}`, { body: png, contentType: 'image/png' });
    const emitted: Record<string, unknown>[] = [];
    const ctx = await resolveAttachmentContext(
      env,
      [verifiedOf({ fileId: crypto.randomUUID(), name: 'photo.png', mime: 'image/png', kind: 'image', storageKey: key })],
      { vision: true },
      (data) => emitted.push(data)
    );
    expect(ctx.imageParts).toHaveLength(1);
    expect(ctx.imageParts[0]!.type).toBe('image_url');
    expect(ctx.imageParts[0]!.image_url.url.startsWith('data:image/png;base64,')).toBe(true);

    const history = buildHistoryMessages('sys', [{ role: 'user', content: 'look at this' }], ctx);
    expect(history).toHaveLength(2);
    const content = (history[1] as unknown as { content: unknown }).content as Array<{
      type: string;
      image?: string;
    }>;
    expect(Array.isArray(content)).toBe(true);
    const imagePart = content.find((part) => part.type === 'image');
    expect(imagePart?.image?.startsWith('data:image/png;base64,')).toBe(true);
  });

  test('document text past 60k chars carries a truncation marker', async () => {
    const key = 'k/big.txt';
    const big = `big content line\n`.repeat(5000);
    expect(big.length).toBeGreaterThan(60_000);
    s3.objects.set(`test-bucket/${key}`, { body: new TextEncoder().encode(big), contentType: 'text/plain' });
    const emitted: Record<string, unknown>[] = [];
    const ctx = await resolveAttachmentContext(
      env,
      [verifiedOf({ fileId: crypto.randomUUID(), name: 'big.txt', mime: 'text/plain', kind: 'document', storageKey: key })],
      { vision: false },
      (data) => emitted.push(data)
    );
    expect(ctx.textPrefix).toContain('--- attachment: big.txt ---');
    expect(ctx.textPrefix).toContain('…[truncated');
    expect(emitted.some((event) => event.type === 'status')).toBe(true);
  });

  test('non-vision model + image → text-only with a status delta', async () => {
    const key = 'k/photo.png';
    s3.objects.set(`test-bucket/${key}`, { body: new Uint8Array([1, 2, 3]), contentType: 'image/png' });
    const emitted: Record<string, unknown>[] = [];
    const ctx = await resolveAttachmentContext(
      env,
      [verifiedOf({ fileId: crypto.randomUUID(), name: 'photo.png', mime: 'image/png', kind: 'image', storageKey: key })],
      { vision: false },
      (data) => emitted.push(data)
    );
    expect(ctx.imageParts).toHaveLength(0);
    expect(ctx.textPrefix).toBe('');
    const statuses = emitted.filter((event) => event.type === 'status').map((event) => String(event.status));
    expect(statuses.some((status) => status.includes('vision-capable'))).toBe(true);
  });

  test('history images re-included as pixels without current attachments', async () => {
    const key = 'k/old.png';
    s3.objects.set(`test-bucket/${key}`, { body: new Uint8Array([9, 9, 9]), contentType: 'image/png' });
    const emitted: Record<string, unknown>[] = [];
    const ctx = await resolveAttachmentContext(
      env,
      [],
      {
        vision: true,
        historyImages: [verifiedOf({ fileId: crypto.randomUUID(), name: 'old.png', mime: 'image/png', kind: 'image', storageKey: key })]
      },
      (data) => emitted.push(data)
    );
    expect(ctx.imageParts).toHaveLength(1);
    expect(ctx.imageParts[0]!.image_url.url.startsWith('data:image/png;base64,')).toBe(true);
    expect(ctx.historyIncluded).toEqual(['old.png']);
    // History resolution is silent: no status spam per follow-up turn.
    expect(emitted.filter((event) => event.type === 'status')).toHaveLength(0);
  });

  test('history images skipped silently without vision or bytes', async () => {
    const key = 'k/old.png';
    s3.objects.set(`test-bucket/${key}`, { body: new Uint8Array([9, 9, 9]), contentType: 'image/png' });
    const emitted: Record<string, unknown>[] = [];
    const noVision = await resolveAttachmentContext(
      env,
      [],
      {
        vision: false,
        historyImages: [verifiedOf({ fileId: crypto.randomUUID(), name: 'old.png', mime: 'image/png', kind: 'image', storageKey: key })]
      },
      (data) => emitted.push(data)
    );
    expect(noVision.imageParts).toHaveLength(0);
    expect(noVision.historyIncluded).toHaveLength(0);
    const missing = await resolveAttachmentContext(
      env,
      [],
      {
        vision: true,
        historyImages: [verifiedOf({ fileId: crypto.randomUUID(), name: 'gone.png', mime: 'image/png', kind: 'image', storageKey: 'k/missing.png' })]
      },
      (data) => emitted.push(data)
    );
    expect(missing.imageParts).toHaveLength(0);
    expect(missing.historyIncluded).toHaveLength(0);
    expect(emitted.filter((event) => event.type === 'status')).toHaveLength(0);
  });

  test('manifestPrefix lists current attachments for deictic resolution', async () => {
    const emitted: Record<string, unknown>[] = [];
    const ctx = await resolveAttachmentContext(
      env,
      [
        verifiedOf({ fileId: crypto.randomUUID(), name: 'map.png', mime: 'image/png', kind: 'image', storageKey: 'k/map.png' }),
        verifiedOf({ fileId: crypto.randomUUID(), name: 'spec.pdf', mime: 'application/pdf', kind: 'document', storageKey: 'k/spec.pdf' })
      ],
      { vision: false },
      (data) => emitted.push(data)
    );
    expect(ctx.manifestPrefix).toContain("[This turn's attachments]");
    expect(ctx.manifestPrefix).toContain('map.png');
    expect(ctx.manifestPrefix).toContain('spec.pdf');
    const empty = await resolveAttachmentContext(env, [], { vision: true }, () => {});
    expect(empty.manifestPrefix).toBe('');
  });

  test('withAttachmentPrefix prepends the manifest and appends doc text', () => {
    const messages = [
      { role: 'user' as const, content: 'old q' },
      { role: 'assistant' as const, content: 'old a' },
      { role: 'user' as const, content: 'new q' }
    ];
    const out = withAttachmentPrefix(messages, '\n\n doctext', "[This turn's attachments]\n- a.png");
    expect(out[2]!.content).toBe("[This turn's attachments]\n- a.png\n\nnew q\n\n doctext");
    expect(out[0]!.content).toBe('old q');
    expect(withAttachmentPrefix(messages, '', undefined)).toBe(messages);
  });

  test('connector transport failure retries once before failing', async () => {
    const key = 'k/retry.pdf';
    s3.objects.set(`test-bucket/${key}`, { body: new TextEncoder().encode('%PDF-raw'), contentType: 'application/pdf' });
    let calls = 0;
    const realFetch = globalThis.fetch;
    (globalThis as unknown as { fetch: unknown }).fetch = (async () => {
      calls += 1;
      if (calls === 1) throw new TypeError('fetch failed: socket hang up');
      return new Response(JSON.stringify({ text: 'parsed-after-retry', engine: 'docling' }), { status: 200 });
    }) as unknown as typeof fetch;
    try {
      const ctx = await resolveAttachmentContext(
        env,
        [verifiedOf({ fileId: crypto.randomUUID(), name: 'retry.pdf', mime: 'application/pdf', kind: 'document', storageKey: key })],
        { vision: false },
        () => {}
      );
      expect(calls).toBe(2);
      expect(ctx.textPrefix).toContain('parsed-after-retry');
    } finally {
      globalThis.fetch = realFetch;
    }
  });
  test('pdf prefers connector /files/parse', async () => {
    const key = 'k/doc.pdf';
    s3.objects.set(`test-bucket/${key}`, { body: new TextEncoder().encode('%PDF-raw'), contentType: 'application/pdf' });
    const seenUrls: string[] = [];
    const realFetch = globalThis.fetch;
    (globalThis as unknown as { fetch: unknown }).fetch = (async (url: unknown, init: unknown) => {
      seenUrls.push(String(url));
      const body = JSON.parse(String((init as { body: string }).body)) as Record<string, unknown>;
      // Field names must match the connector's ParseFileRequest: `key`, not
      // `storage_key` (the latter 422s before any extractor runs).
      expect(body.key).toBe(key);
      expect(body).not.toHaveProperty('storage_key');
      return new Response(JSON.stringify({ text: 'parsed-pdf-text' }), { status: 200 });
    }) as unknown as typeof fetch;
    try {
      const ctx = await resolveAttachmentContext(
        env,
        [verifiedOf({ fileId: crypto.randomUUID(), name: 'doc.pdf', mime: 'application/pdf', kind: 'document', storageKey: key })],
        { vision: false },
        () => {}
      );
      expect(seenUrls.some((url) => url.includes('/files/parse'))).toBe(true);
      expect(ctx.textPrefix).toContain('parsed-pdf-text');
    } finally {
      globalThis.fetch = realFetch;
    }
  });
  test('binary garbage decodes fail closed: skipped with a status, never inlined', async () => {
    // A compressed/encoded PDF the connector cannot parse falls back to
    // UTF-8-decoding raw bytes — replacement chars + control codes, not
    // prose. That must NOT reach the model as "text".
    const key = 'k/binary.pdf';
    const garbage = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x78, 0x9c, 0xab, 0x56, 0x00, 0x02, 0xfb, 0xef, 0x1f, 0x8b, 0x00, 0xff, 0xfe]);
    s3.objects.set(`test-bucket/${key}`, { body: garbage, contentType: 'text/plain' });
    const emitted: Record<string, unknown>[] = [];
    const ctx = await resolveAttachmentContext(
      env,
      [verifiedOf({ fileId: crypto.randomUUID(), name: 'binary.pdf', mime: 'text/plain', kind: 'document', storageKey: key })],
      { vision: false },
      (data) => emitted.push(data)
    );
    expect(ctx.textPrefix).toBe('');
    const statuses = emitted.filter((event) => event.type === 'status').map((event) => String(event.status));
    expect(statuses.some((status) => status.includes('could not be read'))).toBe(true);
  });

  test('garbage connector text is also skipped, CJK prose passes', async () => {
    const cjkKey = 'k/cjk.pdf';
    const badKey = 'k/bad.pdf';
    const stalk = (k: string) => s3.objects.set(`test-bucket/${k}`, { body: new TextEncoder().encode('%PDF-raw'), contentType: 'application/pdf' });
    stalk(cjkKey);
    stalk(badKey);
    const realFetch = globalThis.fetch;
    const stub = (async (url: unknown, init: unknown): Promise<Response> => {
      void url;
      const body = JSON.parse(String((init as { body: string }).body)) as Record<string, unknown>;
      const text = String(body.key ?? '').includes('cjk')
        ? '上海市社会保险个人参保证明\n姓名：张三'
        : '��\u0000\u0001binary��garbage stream data';
      return new Response(JSON.stringify({ text }), { status: 200 });
    }) as unknown as typeof fetch;
    (globalThis as unknown as { fetch: unknown }).fetch = stub;
    try {
      const emittedGood: Record<string, unknown>[] = [];
      const good = await resolveAttachmentContext(
        env,
        [verifiedOf({ fileId: crypto.randomUUID(), name: 'cjk.pdf', mime: 'application/pdf', kind: 'document', storageKey: cjkKey })],
        { vision: false },
        (data) => emittedGood.push(data)
      );
      expect(good.textPrefix).toContain('上海市社会保险个人参保证明');

      const emittedBad: Record<string, unknown>[] = [];
      const bad = await resolveAttachmentContext(
        env,
        [verifiedOf({ fileId: crypto.randomUUID(), name: 'bad.pdf', mime: 'application/pdf', kind: 'document', storageKey: badKey })],
        { vision: false },
        (data) => emittedBad.push(data)
      );
      expect(bad.textPrefix).toBe('');
      const statuses = emittedBad.filter((event) => event.type === 'status').map((event) => String(event.status));
      expect(statuses.some((status) => status.includes('could not be read'))).toBe(true);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test('isBinaryGarbageText unit thresholds', async () => {
    const { isBinaryGarbageText } = await import('../agents/service');
    expect(isBinaryGarbageText('')).toBe(true);
    expect(isBinaryGarbageText('Hello world, 你好世界 🎉')).toBe(false);
    expect(isBinaryGarbageText('上海市社会保险个人参保证明')).toBe(false);
    expect(isBinaryGarbageText('��\u0000\u0001binary stream data here')).toBe(true);
    expect(isBinaryGarbageText('Mostly fine text with one � replacement')).toBe(false);
  });
});

describe('query_file read-only tool', () => {
  test('rejects non-table kind', async () => {
    const id = await seedUpload({ name: 'notes.txt', mime: 'text/plain', kind: 'document', storageKey: 'k/notes.txt' });
    const result = await runQueryFile(env, makeIdentity(), {
      fileId: id,
      sql: `SELECT * FROM read_csv_auto('s3://test-bucket/k/notes.txt') LIMIT 200`
    });
    expect(typeof result.error === 'string' && result.error.includes('not a table file')).toBe(true);
  });

  test('rejects SQL referencing another key', async () => {
    const id = await seedUpload({ name: 'sales.csv', mime: 'text/csv', kind: 'table', storageKey: 'k/sales.csv' });
    const evil = await runQueryFile(env, makeIdentity(), {
      fileId: id,
      sql: `SELECT * FROM read_csv_auto('s3://other-bucket/evil.csv') LIMIT 200`
    });
    expect(typeof evil.error === 'string' && evil.error.includes('must read only')).toBe(true);
    const noUri = await runQueryFile(env, makeIdentity(), { fileId: id, sql: 'SELECT 1' });
    expect(typeof noUri.error === 'string' && noUri.error.includes('must read only')).toBe(true);
  });

  test('rejects write statements even against the right key', async () => {
    const id = await seedUpload({ name: 'sales.csv', mime: 'text/csv', kind: 'table', storageKey: 'k/sales.csv' });
    const result = await runQueryFile(env, makeIdentity(), {
      fileId: id,
      sql: `DELETE FROM read_csv_auto('s3://test-bucket/k/sales.csv')`
    });
    expect(typeof result.error === 'string' && result.error.includes('read-only')).toBe(true);
  });

  test('happy path returns capped columns/rows via duckdb execute', async () => {
    const id = await seedUpload({
      name: 'sales.csv',
      mime: 'text/csv',
      kind: 'table',
      storageKey: 'k/sales.csv',
      schemaJson: JSON.stringify({ columns: [{ name: 'a', type: 'String' }] })
    });
    const seen: string[] = [];
    const realFetch = globalThis.fetch;
    (globalThis as unknown as { fetch: unknown }).fetch = (async (url: unknown, init: unknown) => {
      seen.push(String(url));
      const body = JSON.parse(String((init as { body: string }).body)) as Record<string, unknown>;
      expect(body.type).toBe('duckdb');
      expect((body.parameters as Record<string, unknown>).s3_secret_key).toBe('test-secret');
      return new Response(
        JSON.stringify({ columns: ['a'], column_types: ['String'], rows: [['x'], ['y']], row_count: 2 }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;
    try {
      const result = await runQueryFile(env, makeIdentity(), {
        fileId: id,
        sql: `SELECT * FROM read_csv_auto('s3://test-bucket/k/sales.csv') LIMIT 200`
      });
      expect(seen.some((url) => url.includes('/connectors/execute'))).toBe(true);
      expect(result.error).toBeUndefined();
      expect(result.rowCount).toBe(2);
      expect(result.rows).toEqual([{ a: 'x' }, { a: 'y' }]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test('accepts keys with spaces (e.g. "Remote job Application.xlsx")', async () => {
    const id = await seedUpload({
      name: 'Remote job Application.xlsx',
      mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      kind: 'table',
      storageKey: 'k/Remote job Application.xlsx'
    });
    const realFetch = globalThis.fetch;
    (globalThis as unknown as { fetch: unknown }).fetch = (async () =>
      new Response(
        JSON.stringify({ columns: ['a'], column_types: ['String'], rows: [['x']], row_count: 1 }),
        { status: 200 }
      )) as unknown as typeof fetch;
    try {
      const result = await runQueryFile(env, makeIdentity(), {
        fileId: id,
        sql: `SELECT * FROM read_csv_auto('s3://test-bucket/k/Remote job Application.xlsx') LIMIT 200`
      });
      expect(result.error).toBeUndefined();
      expect(result.rowCount).toBe(1);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe('referencesOnlyAllowed (storage scoping)', () => {
  const allow = new Set(['s3://test-bucket/k/sales.csv']);

  test('accepts the exact allowed URI inside quotes', () => {
    expect(referencesOnlyAllowed(`SELECT * FROM read_csv_auto('s3://test-bucket/k/sales.csv')`, allow)).toBe(true);
  });

  test('accepts keys with spaces', () => {
    const spaced = new Set(['s3://test-bucket/k/Remote job Application.xlsx']);
    expect(
      referencesOnlyAllowed(`SELECT * FROM read_csv_auto('s3://test-bucket/k/Remote job Application.xlsx') LIMIT 200`, spaced)
    ).toBe(true);
  });

  test('rejects a longer key sharing the allowed prefix', () => {
    expect(referencesOnlyAllowed(`SELECT * FROM read_csv_auto('s3://test-bucket/k/sales.csv-evil')`, allow)).toBe(false);
    expect(referencesOnlyAllowed(`SELECT * FROM read_csv_auto('s3://test-bucket/k/sales.csv/extra')`, allow)).toBe(false);
  });

  test('rejects foreign buckets and http URLs', () => {
    expect(referencesOnlyAllowed(`SELECT * FROM read_csv_auto('s3://other-bucket/evil.csv')`, allow)).toBe(false);
    expect(referencesOnlyAllowed(`SELECT * FROM read_csv_auto('https://evil.example/x.csv')`, allow)).toBe(false);
  });

  test('rejects SQL with no storage reference at all', () => {
    expect(referencesOnlyAllowed('SELECT 1', allow)).toBe(false);
  });
});

describe('thread history attachment mapping', () => {
  test('GET returns parsed attachments', async () => {
    await seedThread();
    const fileId = crypto.randomUUID();
    const stored = [{ fileId, name: 'a.csv', mime: 'text/csv', kind: 'table', storageKey: 'k/a.csv', schemaJson: null }];
    const now = new Date().toISOString();
    await env.DB.prepare(
      'INSERT INTO agent_messages (id, thread_id, role, content, chart_specs_json, tool_calls_json, attachments_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(crypto.randomUUID(), 'thread-1', 'user', 'hi', null, null, JSON.stringify(stored), now).run();
    const response = await handleAgentThread(
      env,
      makeIdentity(),
      'thread-1',
      new Request('https://gateway/api/ai-chat/threads/thread-1', { method: 'GET' }),
      new URL('https://gateway/api/ai-chat/threads/thread-1')
    );
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      success: boolean;
      data: { messages: { attachments: unknown[] }[] };
    };
    expect(payload.data.messages).toHaveLength(1);
    // P2: legacy rows without sizeBytes/pages get stable defaults backfilled.
    expect(payload.data.messages[0]!.attachments).toEqual([
      { ...stored[0], sizeBytes: 0, pages: null }
    ]);
  });

  test('legacy schema without thinking_json degrades to no attachments, never 500', async () => {
    // Pre-0040 databases have no thinking_json column: the full-history
    // SELECT throws and the handler must fall back to the legacy shape.
    // (This branch silently swallowed the previous test's coverage because
    // the local DDL was missing the column too.)
    await seedThread();
    await sqlite.exec('ALTER TABLE agent_messages DROP COLUMN thinking_json');
    const now = new Date().toISOString();
    await env.DB.prepare(
      'INSERT INTO agent_messages (id, thread_id, role, content, attachments_json, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind(crypto.randomUUID(), 'thread-1', 'user', 'hi', JSON.stringify([{ fileId: crypto.randomUUID() }]), now).run();
    const response = await handleAgentThread(
      env,
      makeIdentity(),
      'thread-1',
      new Request('https://gateway/api/ai-chat/threads/thread-1', { method: 'GET' }),
      new URL('https://gateway/api/ai-chat/threads/thread-1')
    );
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      data: { messages: { attachments: unknown[]; thinking: unknown }[] };
    };
    expect(payload.data.messages).toHaveLength(1);
    expect(payload.data.messages[0]!.attachments).toEqual([]);
    // thinking keeps its pre-existing contract: undefined when unknown.
    expect(payload.data.messages[0]!.thinking).toBeUndefined();
  });

  test('commentary and run duration are persisted and returned by GET', async () => {
    await seedThread();
    const messageId = await persistAssistantReply(
      env,
      'thread-1',
      'Final answer.',
      [],
      [],
      [],
      '',
      [
        { step: 2, text: 'Second step commentary' },
        { step: 1, text: 'First step commentary' },
        { step: 3, text: '   ' }
      ],
      // Turn duration drives the history "Worked for 36s" label.
      36_400
    );
    const response = await handleAgentThread(
      env,
      makeIdentity(),
      'thread-1',
      new Request('https://gateway/api/ai-chat/threads/thread-1', { method: 'GET' }),
      new URL('https://gateway/api/ai-chat/threads/thread-1')
    );
    const payload = (await response.json()) as {
      data: {
        messages: {
          id: string;
          content: string;
          commentary: { step: number; text: string }[];
          durationMs: number | null;
        }[];
      };
    };
    const message = payload.data.messages.find((entry) => entry.id === messageId)!;
    // The answer stays clean — commentary never leaks into `content`.
    expect(message.content).toBe('Final answer.');
    // Step-sorted, blank entries dropped.
    expect(message.commentary).toEqual([
      { step: 1, text: 'First step commentary' },
      { step: 2, text: 'Second step commentary' }
    ]);
    expect(message.durationMs).toBe(36_400);
  });

  test('unparseable attachments_json degrades to []', async () => {
    await seedThread();
    const now = new Date().toISOString();
    await env.DB.prepare(
      'INSERT INTO agent_messages (id, thread_id, role, content, chart_specs_json, tool_calls_json, attachments_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(crypto.randomUUID(), 'thread-1', 'user', 'hi', null, null, 'not-json', now).run();
    const response = await handleAgentThread(
      env,
      makeIdentity(),
      'thread-1',
      new Request('https://gateway/api/ai-chat/threads/thread-1', { method: 'GET' }),
      new URL('https://gateway/api/ai-chat/threads/thread-1')
    );
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      success: boolean;
      data: { messages: { attachments: unknown[] }[] };
    };
    expect(payload.data.messages[0]!.attachments).toEqual([]);
  });
});

describe('P2 history rebuild + image auto-inject switch', () => {
  test('history image auto-injection defaults off, opt-in via env', () => {
    expect(shouldAutoIncludeHistoryImages({} as never)).toBe(false);
    expect(shouldAutoIncludeHistoryImages({ AGENT_HISTORY_IMAGES_AUTO: '1' } as never)).toBe(true);
    expect(shouldAutoIncludeHistoryImages({ AGENT_HISTORY_IMAGES_AUTO: '0' } as never)).toBe(false);
  });

  test('loadThreadHistory rebuilds turns with tool digest blocks', async () => {
    await seedThread();
    await env.DB.prepare(
      'INSERT INTO agent_messages (id, thread_id, role, content, tool_calls_json, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind('m1', 'thread-1', 'user', '查销量', null, '2026-01-01T00:00:01.000Z').run();
    // Harness DDL predates the P2 tool_digest column — add it like the
    // migration does, then verify the digest block rides the rebuild.
    await env.DB.prepare('ALTER TABLE agent_messages ADD COLUMN tool_digest TEXT').run().catch(() => ({}));
    await env.DB.prepare(
      'INSERT INTO agent_messages (id, thread_id, role, content, tool_digest, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind('m2', 'thread-1', 'assistant', '销量如下', '• query_file({"fileId":"f1"}): {"rows":[]}', '2026-01-01T00:00:02.000Z').run();
    const history = await loadThreadHistory(env, 'thread-1');
    expect(history).toHaveLength(2);
    expect(history[1]!.content).toContain('[Previous tool results]');
    expect(history[1]!.content).toContain('query_file');
  });
});

describe('POST /api/ai-chat/stream @ mentions', () => {
  test('non-array mentions → 400', async () => {
    await seedThread();
    const response = await handleAgentStream(
      env,
      makeIdentity(),
      streamRequest({ threadId: 'thread-1', message: 'hi', mentions: 'oops' })
    );
    expect(response.status).toBe(400);
  });

  test('unknown mention type → 400', async () => {
    await seedThread();
    const response = await handleAgentStream(
      env,
      makeIdentity(),
      streamRequest({ threadId: 'thread-1', message: 'hi', mentions: [{ type: 'nope', id: 'x' }] })
    );
    expect(response.status).toBe(400);
  });

  test('unresolvable mention → 404, never silent', async () => {
    await seedThread();
    const response = await handleAgentStream(
      env,
      makeIdentity(),
      streamRequest({ threadId: 'thread-1', message: 'hi', mentions: [{ type: 'knowledge_doc', id: crypto.randomUUID() }] })
    );
    expect(response.status).toBe(404);
  });

  test('missing mentions field keeps old clients working', async () => {
    await seedThread();
    // This harness has no models table, so both requests throw inside
    // model resolution — the point is they throw identically, i.e. the
    // mentions gate did not reject the mention-less request first.
    const attempt = (body: unknown) =>
      handleAgentStream(env, makeIdentity(), streamRequest(body)).then(
        (r) => `status:${r.status}`,
        (e) => `threw:${e instanceof Error ? e.message.slice(0, 60) : String(e).slice(0, 60)}`
      );
    const without = await attempt({ threadId: 'thread-1', message: 'hello' });
    const empty = await attempt({ threadId: 'thread-1', message: 'hello', mentions: [] });
    expect(empty).toBe(without);
    expect(without).not.toContain('mentions');
  });
});
