// Tests for composer file storage (plan 006): upload / content / delete.
// Uses bun:sqlite as a D1 stand-in (same harness as agent-shares.test.ts).
// The `agent_uploads` table lives in migrations-pg/0001_init.sql (not the
// legacy sqlite `migrations/` dir), so the harness ensures it explicitly.

import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import {
  __setDocumentAutoIndexForTests,
  __setS3ClientForTests,
  classifyUploadKind,
  countPdfPages,
  handleAgentFileContent,
  handleAgentFileDelete,
  handleAgentFileUpload,
  handleAgentFilesList,
  handleAgentTranscribe,
  handleInternalPurgeExpired,
  isAllowedUploadMime,
  pagesFromSchemaJson,
  sanitizeFileName,
  storageKeySegment,
  tableSlugFor,
  whisperEndpoint
} from './agent-files';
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
);
CREATE INDEX IF NOT EXISTS idx_agent_uploads_org_user ON agent_uploads (org_id, user_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS uq_agent_uploads_org_slug ON agent_uploads (org_id, table_slug) WHERE table_slug IS NOT NULL;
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

function applyMigrations(sqlite: Database): void {
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith('.sql'))
    .sort();
  for (const file of files) {
    const sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf-8');
    sqlite.transaction(() => {
      sqlite.exec(sql);
    })();
  }
  sqlite.exec(AGENT_UPLOADS_DDL);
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
  const calls: unknown[] = [];
  const objects = new Map<string, { body: Uint8Array; contentType: string }>();
  return {
    calls,
    objects,
    async send(command: any): Promise<any> {
      calls.push(command);
      const name = command.constructor.name as string;
      if (name === 'PutObjectCommand') {
        objects.set(`${command.input.Bucket}/${command.input.Key}`, {
          body: command.input.Body as Uint8Array,
          contentType: command.input.ContentType as string
        });
        return {};
      }
      if (name === 'GetObjectCommand') {
        const hit = objects.get(`${command.input.Bucket}/${command.input.Key}`);
        if (!hit) {
          const error = new Error('NoSuchKey');
          error.name = 'NoSuchKey';
          throw error;
        }
        return { Body: streamOf(hit.body), ContentType: hit.contentType };
      }
      if (name === 'DeleteObjectCommand') {
        const key = `${command.input.Bucket}/${command.input.Key}`;
        if (!objects.has(key)) {
          const error = new Error('NotFound');
          error.name = 'NotFound';
          throw error;
        }
        objects.delete(key);
        return {};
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
  return {
    sub: overrides.sub ?? 'u-owner',
    orgId: overrides.orgId ?? 'org-1',
    organizationId: overrides.organizationId ?? 'org-1',
    organizationRole: overrides.organizationRole ?? 'org:member',
    platformRole: overrides.platformRole ?? 'user',
    exp: overrides.exp ?? Math.floor(Date.now() / 1000) + 60
  };
}

function uploadRequest(file?: File): Request {
  const form = new FormData();
  if (file) form.append('file', file);
  return new Request('https://gateway/api/ai-chat/files', { method: 'POST', body: form });
}

async function seedUpload(opts: {
  id?: string;
  orgId?: string;
  userId?: string;
  name?: string;
  mime?: string;
  storageKey?: string;
  kind?: string;
  expiresAt?: string;
  ephemeral?: boolean;
}): Promise<string> {
  const id = opts.id ?? crypto.randomUUID();
  const now = new Date().toISOString();
  await env.DB.prepare(
    'INSERT INTO agent_uploads (id, org_id, user_id, name, mime, size_bytes, storage_key, kind, status, schema_json, expires_at, created_at, is_ephemeral) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  )
    .bind(
      id,
      opts.orgId ?? 'org-1',
      opts.userId ?? 'u-owner',
      opts.name ?? 'hello.txt',
      opts.mime ?? 'text/plain',
      11,
      opts.storageKey ?? `agent-uploads/org-1/u-owner/${id}/hello.txt`,
      opts.kind ?? 'document',
      'ready',
      null,
      opts.expiresAt ?? new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString(),
      now,
      opts.ephemeral ? 1 : 0
    )
    .run();
  return id;
}

beforeEach(() => {
  sqlite = new Database(':memory:');
  applyMigrations(sqlite);
  env = {
    DB: buildD1(sqlite),
    MINIO_ENDPOINT: 'http://minio.minio.svc.cluster.local:9000',
    MINIO_BUCKET: 'chainlake-agent-files',
    MINIO_ACCESS_KEY: 'test-key',
    MINIO_SECRET_KEY: 'test-secret',
    AGENT_UPLOAD_MAX_BYTES: '1024'
  } as Env;
  s3 = makeS3Stub();
  __setS3ClientForTests(s3);
  // Detached auto-index work would outlive the per-test in-memory DB.
  __setDocumentAutoIndexForTests(false);
});

afterEach(() => {
  __setS3ClientForTests(undefined);
  __setDocumentAutoIndexForTests(true);
  sqlite.close();
});

describe('POST /api/ai-chat/files (upload)', () => {
  test('happy path stores object + row and returns 201 metadata', async () => {
    const file = new File(['hello world'], 'hello.txt', { type: 'text/plain' });
    const res = await handleAgentFileUpload(env, makeIdentity(), uploadRequest(file));
    expect(res.status).toBe(201);
    const payload = (await res.json()) as {
      success: boolean;
      data: { id: string; name: string; mime: string; sizeBytes: number; kind: string; expiresAt: string };
    };
    expect(payload.success).toBe(true);
    expect(payload.data.name).toBe('hello.txt');
    expect(payload.data.mime).toBe('text/plain');
    expect(payload.data.sizeBytes).toBe(11);
    expect(payload.data.kind).toBe('document');
    // Ephemeral composer uploads slide: ~30d from now, capped at 90d.
    expect(Date.parse(payload.data.expiresAt)).toBeGreaterThan(Date.now() + 29 * 24 * 60 * 60 * 1000);
    expect(Date.parse(payload.data.expiresAt)).toBeLessThan(Date.now() + 31 * 24 * 60 * 60 * 1000);

    const row = await env.DB.prepare(
      'SELECT id, org_id, user_id, storage_key, kind, expires_at FROM agent_uploads WHERE id = ?'
    )
      .bind(payload.data.id)
      .first<{ id: string; org_id: string; user_id: string; storage_key: string; kind: string; expires_at: string }>();
    expect(row?.org_id).toBe('org-1');
    expect(row?.user_id).toBe('u-owner');
    expect(row?.storage_key.startsWith('agent-uploads/org-1/u-owner/')).toBe(true);
    expect(row?.storage_key.endsWith('/hello.txt')).toBe(true);
    expect(s3.objects.has(`chainlake-agent-files/${row?.storage_key}`)).toBe(true);
  });

  test('csv upload is classified as table kind', async () => {
    const file = new File(['a,b\n1,2\n'], 'data.csv', { type: 'text/csv' });
    const res = await handleAgentFileUpload(env, makeIdentity(), uploadRequest(file));
    expect(res.status).toBe(201);
    const payload = (await res.json()) as { data: { kind: string } };
    expect(payload.data.kind).toBe('table');
  });

  test('oversize file is rejected with 413 and nothing is stored', async () => {
    const file = new File([new Uint8Array(1025)], 'big.bin', { type: 'text/plain' });
    const res = await handleAgentFileUpload(env, makeIdentity(), uploadRequest(file));
    expect(res.status).toBe(413);
    expect(s3.calls.length).toBe(0);
    const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM agent_uploads')
      .first<{ n: number }>();
    expect(count?.n).toBe(0);
  });

  test('unsupported type is rejected with 415', async () => {
    const file = new File(['PK'], 'app.zip', { type: 'application/zip' });
    const res = await handleAgentFileUpload(env, makeIdentity(), uploadRequest(file));
    expect(res.status).toBe(415);
    expect(s3.calls.length).toBe(0);
  });

  test('heic is rejected with 415 even though it is an image', async () => {
    expect(isAllowedUploadMime('image/heic')).toBe(false);
    const file = new File(['heic'], 'photo.heic', { type: 'image/heic' });
    const res = await handleAgentFileUpload(env, makeIdentity(), uploadRequest(file));
    expect(res.status).toBe(415);
  });

  test('missing file field is a 400', async () => {
    const res = await handleAgentFileUpload(env, makeIdentity(), uploadRequest(undefined));
    expect(res.status).toBe(400);
  });
});

describe('GET /api/ai-chat/files/:id/content', () => {
  test('owner streams stored bytes with stored MIME + inline disposition', async () => {
    const id = await seedUpload({});
    s3.objects.set('chainlake-agent-files/agent-uploads/org-1/u-owner/' + id + '/hello.txt', {
      body: new TextEncoder().encode('hello world'),
      contentType: 'text/plain'
    });
    const res = await handleAgentFileContent(
      env,
      makeIdentity(),
      id,
      new Request(`https://gateway/api/ai-chat/files/${id}/content`)
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/plain');
    expect(res.headers.get('Content-Disposition')).toContain('inline');
    expect(await res.text()).toBe('hello world');
  });

  test("another user gets 404 and the object is never read", async () => {
    const id = await seedUpload({});
    const res = await handleAgentFileContent(
      env,
      makeIdentity({ sub: 'u-other' }),
      id,
      new Request(`https://gateway/api/ai-chat/files/${id}/content`)
    );
    expect(res.status).toBe(404);
    expect(s3.calls.length).toBe(0);
  });

  test('expired upload is a 410', async () => {
    const id = await seedUpload({ expiresAt: new Date(Date.now() - 1000).toISOString(), ephemeral: true });
    const res = await handleAgentFileContent(
      env,
      makeIdentity(),
      id,
      new Request(`https://gateway/api/ai-chat/files/${id}/content`)
    );
    expect(res.status).toBe(410);
    expect(s3.calls.length).toBe(0);
  });

  test('unknown id is a 404', async () => {
    const res = await handleAgentFileContent(
      env,
      makeIdentity(),
      'no-such-id',
      new Request('https://gateway/api/ai-chat/files/no-such-id/content')
    );
    expect(res.status).toBe(404);
  });
});

describe('DELETE /api/ai-chat/files/:id', () => {
  test('owner delete removes the object and the row', async () => {
    const id = await seedUpload({});
    s3.objects.set('chainlake-agent-files/agent-uploads/org-1/u-owner/' + id + '/hello.txt', {
      body: new TextEncoder().encode('hello world'),
      contentType: 'text/plain'
    });
    const res = await handleAgentFileDelete(
      env,
      makeIdentity(),
      id,
      new Request(`https://gateway/api/ai-chat/files/${id}`, { method: 'DELETE' })
    );
    expect(res.status).toBe(200);
    const row = await env.DB.prepare('SELECT id FROM agent_uploads WHERE id = ?').bind(id).first();
    expect(row).toBeNull();
    expect(s3.objects.size).toBe(0);
  });

  test("another user gets 404 and the row survives", async () => {
    const id = await seedUpload({});
    const res = await handleAgentFileDelete(
      env,
      makeIdentity({ sub: 'u-other' }),
      id,
      new Request(`https://gateway/api/ai-chat/files/${id}`, { method: 'DELETE' })
    );
    expect(res.status).toBe(404);
    const row = await env.DB.prepare('SELECT id FROM agent_uploads WHERE id = ?').bind(id).first();
    expect(row).not.toBeNull();
  });

  test('missing object in MinIO (already gone) still deletes the row', async () => {
    const id = await seedUpload({});
    const res = await handleAgentFileDelete(
      env,
      makeIdentity(),
      id,
      new Request(`https://gateway/api/ai-chat/files/${id}`, { method: 'DELETE' })
    );
    expect(res.status).toBe(200);
    const row = await env.DB.prepare('SELECT id FROM agent_uploads WHERE id = ?').bind(id).first();
    expect(row).toBeNull();
  });
});

describe('mime allowlist + kind + filename units', () => {
  test('allowlist covers the plan set and rejects the rest', () => {
    for (const mime of [
      'image/png',
      'image/jpeg',
      'image/webp',
      'image/gif',
      'application/pdf',
      'text/plain',
      'text/csv',
      'application/msword',
      'application/vnd.ms-excel',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'audio/webm',
      'audio/mp4',
      'audio/mpeg',
      'audio/ogg'
    ]) {
      expect(isAllowedUploadMime(mime)).toBe(true);
    }
    for (const mime of ['application/zip', 'application/octet-stream', 'video/mp4', 'image/heic', 'image/heif', '']) {
      expect(isAllowedUploadMime(mime)).toBe(false);
    }
  });

  test('kind routing never re-sniffs: stored at upload from MIME', () => {
    expect(classifyUploadKind('text/csv')).toBe('table');
    expect(classifyUploadKind('application/vnd.ms-excel')).toBe('table');
    expect(classifyUploadKind('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')).toBe('table');
    expect(classifyUploadKind('image/png')).toBe('image');
    expect(classifyUploadKind('audio/webm')).toBe('audio');
    expect(classifyUploadKind('application/pdf')).toBe('document');
    expect(classifyUploadKind('text/plain')).toBe('document');
  });

  test('filenames cannot escape the key prefix', () => {
    expect(sanitizeFileName('../../etc/passwd')).toBe('passwd');
    expect(sanitizeFileName('/abs/path/x.png')).toBe('x.png');
    expect(sanitizeFileName('..')).toBe('_');
    expect(sanitizeFileName('a/b\\c.png')).toBe('c.png');
  });

  test('CJK display names survive sanitizing while storage keys stay ASCII', () => {
    expect(sanitizeFileName('上海市社会保险个人社保参保证明20250603174230.pdf')).toBe(
      '上海市社会保险个人社保参保证明20250603174230.pdf'
    );
    expect(storageKeySegment('上海市社会保险个人社保参保证明20250603174230.pdf')).toBe(
      '_20250603174230.pdf'
    );
    // ASCII input is byte-identical between the two (existing key shapes unchanged).
    expect(storageKeySegment('Remote job Application.xlsx')).toBe('Remote job Application.xlsx');
    expect(sanitizeFileName('Remote job Application.xlsx')).toBe('Remote job Application.xlsx');
  });
});

describe('POST /api/ai-chat/transcribe', () => {
  function transcribeEnv(extra: Record<string, string> = {}): Env {
    return {
      ...env,
      AI_GATEWAY_ACCOUNT_ID: 'acct-123',
      WORKERS_AI_TOKEN: 'workers-token',
      AGENT_TRANSCRIBE_MAX_BYTES: '1024',
      ...extra
    } as Env;
  }

  function transcribeRequest(audio?: File): Request {
    // NOTE: not a real Request — Bun's multipart round-trip rewrites
    // audio/* content types (audio/webm -> video/webm), destroying exactly
    // what these tests assert. The handler only calls request.formData()
    // (the MFA guard is skipped: personal-scope identity, no
    // organizationId), so a minimal stub is faithful here. In production
    // (Workers) the browser-sent type arrives intact.
    const form = new FormData();
    if (audio) form.append('audio', audio);
    return { formData: async () => form, headers: new Headers() } as unknown as Request;
  }

  function personalIdentity(overrides: Partial<Identity> = {}): Identity {
    return { ...makeIdentity(overrides), organizationId: undefined };
  }

  async function withMockFetch(
    responder: (url: string, init?: RequestInit) => Response | Promise<Response>,
    fn: () => Promise<void>
  ): Promise<void> {
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) =>
      responder(String(input), init)) as typeof fetch;
    try {
      await fn();
    } finally {
      globalThis.fetch = original;
    }
  }

  test('happy path forwards to Whisper direct and returns text', async () => {
    let seenUrl = '';
    let seenInit: RequestInit | undefined;
    await withMockFetch((url, init) => {
      seenUrl = url;
      seenInit = init;
      return Response.json({ success: true, result: { text: 'hello world' } });
    }, async () => {
      const audio = new File(['fake-opus-bytes'], 'note.webm', { type: 'audio/webm;codecs=opus' });
      const res = await handleAgentTranscribe(transcribeEnv(), personalIdentity(), transcribeRequest(audio));
      expect(res.status).toBe(200);
      const payload = (await res.json()) as { success: boolean; data: { text: string } };
      expect(payload.success).toBe(true);
      expect(payload.data.text).toBe('hello world');
    });
    // Direct Workers AI call (NOT the AI Gateway workers-ai route — the
    // gateway answers 401/2009 there for credentials that work everywhere
    // else). Auth ONLY in Authorization — caller auth is never forwarded
    // (the request is built fresh).
    expect(seenUrl).toBe(
      'https://api.cloudflare.com/client/v4/accounts/acct-123/ai/run/@cf/openai/whisper'
    );
    expect(seenUrl).toBe(whisperEndpoint(transcribeEnv()));
    const headers = new Headers(seenInit?.headers);
    expect(headers.get('authorization')).toBe('Bearer workers-token');
    expect(headers.get('cf-aig-authorization')).toBeNull();
  });

  test('provider 500 maps to 502 without leaking provider JSON', async () => {
    await withMockFetch(() => {
      return new Response(JSON.stringify({ success: false, errors: [{ message: 'boom' }] }), { status: 500 });
    }, async () => {
      const audio = new File(['x'], 'note.webm', { type: 'audio/webm' });
      const res = await handleAgentTranscribe(transcribeEnv(), personalIdentity(), transcribeRequest(audio));
      expect(res.status).toBe(502);
      const body = await res.text();
      expect(body).not.toContain('boom');
    });
  });

  test('provider network failure maps to 502', async () => {
    await withMockFetch(() => {
      throw new Error('socket hang up');
    }, async () => {
      const audio = new File(['x'], 'note.webm', { type: 'audio/webm' });
      const res = await handleAgentTranscribe(transcribeEnv(), personalIdentity(), transcribeRequest(audio));
      expect(res.status).toBe(502);
    });
  });

  test('oversize audio is a 413 before any upstream call', async () => {
    let called = false;
    await withMockFetch(() => {
      called = true;
      return Response.json({ result: { text: 'x' } });
    }, async () => {
      const audio = new File([new Uint8Array(1025)], 'note.webm', { type: 'audio/webm' });
      const res = await handleAgentTranscribe(transcribeEnv(), personalIdentity(), transcribeRequest(audio));
      expect(res.status).toBe(413);
    });
    expect(called).toBe(false);
  });

  test('wav is a 415 (not in the transcribe allowlist)', async () => {
    const audio = new File(['x'], 'note.wav', { type: 'audio/wav' });
    const res = await handleAgentTranscribe(transcribeEnv(), personalIdentity(), transcribeRequest(audio));
    expect(res.status).toBe(415);
  });

  test('missing audio field is a 400', async () => {
    const res = await handleAgentTranscribe(transcribeEnv(), personalIdentity(), transcribeRequest(undefined));
    expect(res.status).toBe(400);
  });

  test('unconfigured gateway is a 500 without calling fetch', async () => {
    let called = false;
    await withMockFetch(() => {
      called = true;
      return Response.json({ result: { text: 'x' } });
    }, async () => {
      const audio = new File(['x'], 'note.m4a', { type: 'audio/x-m4a' });
      const res = await handleAgentTranscribe(
        transcribeEnv({ WORKERS_AI_TOKEN: '' }),
        personalIdentity(),
        transcribeRequest(audio)
      );
      expect(res.status).toBe(500);
    });
    expect(called).toBe(false);
  });
});

describe('plan 009: parse-at-upload + sheets in 201', () => {
  async function withParseMock(
    responder: (url: string, init?: RequestInit) => Response | Promise<Response>,
    fn: () => Promise<void>
  ): Promise<void> {
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) =>
      responder(String(input), init)) as typeof fetch;
    try {
      await fn();
    } finally {
      globalThis.fetch = original;
    }
  }

  test('csv parse success stores sheets + 201 carries sheets/expired', async () => {
    await withParseMock((url) => {
      expect(url).toContain('/files/parse');
      return Response.json({
        kind: 'table',
        columns: ['a', 'b'],
        row_count: 2,
        preview_rows: [[1, 2]],
        derived_key: null
      });
    }, async () => {
      const file = new File(['a,b\n1,2\n'], 'data.csv', { type: 'text/csv' });
      const res = await handleAgentFileUpload(env, makeIdentity(), uploadRequest(file));
      expect(res.status).toBe(201);
      const payload = (await res.json()) as {
        data: { id: string; sheets: Array<{ name: string; derivedKey: null }>; expired: boolean };
      };
      expect(payload.data.sheets.length).toBe(1);
      expect(payload.data.sheets[0]?.name).toBe('data');
      expect(payload.data.sheets[0]?.derivedKey).toBeNull();
      expect(payload.data.expired).toBe(false);
      const row = await env.DB.prepare('SELECT schema_json FROM agent_uploads WHERE id = ?')
        .bind(payload.data.id)
        .first<{ schema_json: string | null }>();
      expect(row?.schema_json).toContain('"sheets"');
    });
  });

  test('xlsx multi-sheet assembly calls parse per remaining sheet', async () => {
    const seenSheets: (string | undefined)[] = [];
    await withParseMock((url, init) => {
      const body = JSON.parse(String((init as { body: string }).body)) as { sheet?: string };
      seenSheets.push(body.sheet);
      if (body.sheet === undefined) {
        return Response.json({
          kind: 'table',
          sheet: 'Sheet1',
          columns: ['a'],
          row_count: 1,
          preview_rows: [['x']],
          derived_key: 'derived/stem/Sheet1.parquet',
          sheets: { Sheet1: 'derived/stem/Sheet1.parquet', Sheet2: 'derived/stem/Sheet2.parquet' }
        });
      }
      return Response.json({
        kind: 'table',
        sheet: body.sheet,
        columns: ['b'],
        row_count: 2,
        preview_rows: [['y']],
        derived_key: `derived/stem/${body.sheet}.parquet`,
        sheets: { [body.sheet as string]: `derived/stem/${body.sheet}.parquet` }
      });
    }, async () => {
      const file = new File(['fake-xlsx'], 'book.xlsx', {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      });
      const res = await handleAgentFileUpload(env, makeIdentity(), uploadRequest(file));
      expect(res.status).toBe(201);
      const payload = (await res.json()) as {
        data: { sheets: Array<{ name: string; derivedKey: string | null }> };
      };
      expect(payload.data.sheets.map((sheet) => sheet.name)).toEqual(['Sheet1', 'Sheet2']);
      expect(payload.data.sheets[0]?.derivedKey).toContain('Sheet1');
      expect(seenSheets).toEqual([undefined, 'Sheet2']);
    });
  });

  test('>20-sheet workbook 201 caps at 20 sheets with sheetsTruncated:true', async () => {
    const names = Array.from({ length: 25 }, (_, i) => `Sheet${i + 1}`);
    const sheetsIndex: Record<string, string> = {};
    for (const name of names) sheetsIndex[name] = `derived/stem/${name}.parquet`;
    await withParseMock((url, init) => {
      const body = JSON.parse(String((init as { body: string }).body)) as { sheet?: string };
      if (body.sheet === undefined) {
        return Response.json({
          kind: 'table',
          sheet: names[0],
          columns: ['a'],
          row_count: 1,
          preview_rows: [['x']],
          derived_key: `derived/stem/${names[0]}.parquet`,
          sheets: sheetsIndex
        });
      }
      return Response.json({
        kind: 'table',
        sheet: body.sheet,
        columns: ['b'],
        row_count: 2,
        preview_rows: [['y']],
        derived_key: `derived/stem/${body.sheet}.parquet`,
        sheets: { [body.sheet as string]: `derived/stem/${body.sheet}.parquet` }
      });
    }, async () => {
      const file = new File(['fake-xlsx'], 'book.xlsx', {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      });
      const res = await handleAgentFileUpload(env, makeIdentity(), uploadRequest(file));
      expect(res.status).toBe(201);
      const payload = (await res.json()) as {
        data: { id: string; sheets: Array<{ name: string }>; sheetsTruncated: boolean };
      };
      expect(payload.data.sheets.length).toBe(20);
      expect(payload.data.sheetsTruncated).toBe(true);
      const row = await env.DB.prepare('SELECT schema_json FROM agent_uploads WHERE id = ?')
        .bind(payload.data.id)
        .first<{ schema_json: string | null }>();
      expect(row?.schema_json).toContain('"sheetsTruncated":true');
    });
  });

  test('small workbook 201 defaults sheetsTruncated:false', async () => {
    await withParseMock((url) => {
      expect(url).toContain('/files/parse');
      return Response.json({
        kind: 'table',
        columns: ['a', 'b'],
        row_count: 2,
        preview_rows: [[1, 2]],
        derived_key: null
      });
    }, async () => {
      const file = new File(['a,b\n1,2\n'], 'data.csv', { type: 'text/csv' });
      const res = await handleAgentFileUpload(env, makeIdentity(), uploadRequest(file));
      expect(res.status).toBe(201);
      const payload = (await res.json()) as { data: { sheetsTruncated: boolean } };
      expect(payload.data.sheetsTruncated).toBe(false);
    });
  });

  test('parse failure still 201 with sheets:[] and NULL schema', async () => {
    await withParseMock(() => {
      return new Response('boom', { status: 500 });
    }, async () => {
      const file = new File(['a,b\n1,2\n'], 'data.csv', { type: 'text/csv' });
      const res = await handleAgentFileUpload(env, makeIdentity(), uploadRequest(file));
      expect(res.status).toBe(201);
      const payload = (await res.json()) as { data: { id: string; sheets: unknown[] } };
      expect(payload.data.sheets).toEqual([]);
      const row = await env.DB.prepare('SELECT schema_json FROM agent_uploads WHERE id = ?')
        .bind(payload.data.id)
        .first<{ schema_json: string | null }>();
      expect(row?.schema_json).toBeNull();
    });
  });

  test('non-table skips parse (no fetch)', async () => {
    let called = false;
    await withParseMock(() => {
      called = true;
      return Response.json({ kind: 'table', columns: [], row_count: 0, preview_rows: [], derived_key: null });
    }, async () => {
      const file = new File(['hello world'], 'hello.txt', { type: 'text/plain' });
      const res = await handleAgentFileUpload(env, makeIdentity(), uploadRequest(file));
      expect(res.status).toBe(201);
      const payload = (await res.json()) as { data: { sheets: unknown[] } };
      expect(payload.data.sheets).toEqual([]);
    });
    expect(called).toBe(false);
  });

  test('413 carries code file_too_large + limitBytes', async () => {
    const file = new File([new Uint8Array(1025)], 'big.bin', { type: 'text/plain' });
    const res = await handleAgentFileUpload(env, makeIdentity(), uploadRequest(file));
    expect(res.status).toBe(413);
    const payload = (await res.json()) as { error: { code: string; limitBytes: number } };
    expect(payload.error.code).toBe('file_too_large');
    expect(payload.error.limitBytes).toBe(1024);
  });

  test('expired content is 410 with X-File-Expired', async () => {
    const id = await seedUpload({ expiresAt: new Date(Date.now() - 1000).toISOString(), ephemeral: true });
    const res = await handleAgentFileContent(
      env,
      makeIdentity(),
      id,
      new Request(`https://gateway/api/ai-chat/files/${id}/content`)
    );
    expect(res.status).toBe(410);
    expect(res.headers.get('X-File-Expired')).toBe('1');
  });

  test('GET list returns sheets/rowCount/expired', async () => {
    const id = await seedUpload({ name: 'a.csv', mime: 'text/csv', kind: 'table', storageKey: 'k/a.csv' });
    await env.DB.prepare('UPDATE agent_uploads SET schema_json = ? WHERE id = ?')
      .bind(JSON.stringify({ sheets: [{ name: 'a', columns: ['x'], rowCount: 5, previewRows: [], derivedKey: null }] }), id)
      .run();
    const expiredId = await seedUpload({ name: 'old.txt', expiresAt: new Date(Date.now() - 1000).toISOString(), ephemeral: true });
    void expiredId;
    const res = await handleAgentFilesList(env, makeIdentity(), new Request('https://gateway/api/ai-chat/files'));
    expect(res.status).toBe(200);
    const payload = (await res.json()) as {
      data: Array<{ id: string; sheets: unknown[]; rowCount: number; sheetsTruncated: boolean; expired: boolean; expiresAt: string }>;
    };
    const mine = payload.data.find((item) => item.id === id)!;
    expect(mine.sheets.length).toBe(1);
    expect(mine.rowCount).toBe(5);
    expect(mine.sheetsTruncated).toBe(false);
    expect(mine.expired).toBe(false);
    expect(payload.data.some((item) => item.expired)).toBe(true);
  });

  test('GET list surfaces sheetsTruncated from stored JSON', async () => {
    const { sheetsTruncatedFromSchemaJson } = await import('./agent-files');
    expect(sheetsTruncatedFromSchemaJson(null)).toBe(false);
    expect(sheetsTruncatedFromSchemaJson('not-json')).toBe(false);
    expect(sheetsTruncatedFromSchemaJson(JSON.stringify({ sheets: [] }))).toBe(false);
    expect(sheetsTruncatedFromSchemaJson(JSON.stringify({ sheets: [], sheetsTruncated: true }))).toBe(true);
    const id = await seedUpload({ name: 'big.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', kind: 'table', storageKey: 'k/big.xlsx' });
    await env.DB.prepare('UPDATE agent_uploads SET schema_json = ? WHERE id = ?')
      .bind(JSON.stringify({ sheets: [{ name: 'S1', columns: ['x'], rowCount: 1, previewRows: [], derivedKey: null }], sheetsTruncated: true }), id)
      .run();
    const res = await handleAgentFilesList(env, makeIdentity(), new Request('https://gateway/api/ai-chat/files'));
    expect(res.status).toBe(200);
    const payload = (await res.json()) as {
      data: Array<{ id: string; sheetsTruncated: boolean }>;
    };
    expect(payload.data.find((item) => item.id === id)?.sheetsTruncated).toBe(true);
  });
});

describe('plan 009: query_file sheet allowlist', () => {
  async function seedTable(opts: { schemaJson?: string | null; storageKey?: string; name?: string }): Promise<string> {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    await env.DB.prepare(
      'INSERT INTO agent_uploads (id, org_id, user_id, name, mime, size_bytes, storage_key, kind, status, schema_json, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
      .bind(
        id,
        'org-1',
        'u-owner',
        opts.name ?? 'book.xlsx',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        10,
        opts.storageKey ?? 'k/book.xlsx',
        'table',
        'ready',
        opts.schemaJson ?? null,
        new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString(),
        now
      )
      .run();
    return id;
  }

  async function withExecuteMock(fn: () => Promise<void>): Promise<string[]> {
    const seen: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: unknown) => {
      seen.push(String(input));
      return Response.json({ columns: ['a'], column_types: ['String'], rows: [['x']], row_count: 1 });
    }) as unknown as typeof fetch;
    try {
      await fn();
    } finally {
      globalThis.fetch = original;
    }
    return seen;
  }

  test('legacy empty schema keeps raw-key scope', async () => {
    const { runQueryFile } = await import('../agents/service');
    const id = await seedTable({ schemaJson: null, storageKey: 'k/sales.csv', name: 'sales.csv' });
    await withExecuteMock(async () => {
      const ok = await runQueryFile(env, makeIdentity(), {
        fileId: id,
        sql: `SELECT * FROM read_csv_auto('s3://chainlake-agent-files/k/sales.csv') LIMIT 200`
      });
      expect(ok.error).toBeUndefined();
      const bad = await runQueryFile(env, makeIdentity(), {
        fileId: id,
        sql: `SELECT * FROM read_csv_auto('s3://chainlake-agent-files/derived/x.parquet') LIMIT 200`
      });
      expect(typeof bad.error === 'string' && bad.error.includes('must read only')).toBe(true);
    });
  });

  test('csv null-derived sheet uses raw-key scope', async () => {
    const { runQueryFile } = await import('../agents/service');
    const id = await seedTable({
      storageKey: 'k/data.csv',
      name: 'data.csv',
      schemaJson: JSON.stringify({ sheets: [{ name: 'data', columns: ['a'], rowCount: 1, previewRows: [], derivedKey: null }] })
    });
    await withExecuteMock(async () => {
      const ok = await runQueryFile(env, makeIdentity(), {
        fileId: id,
        sql: `SELECT * FROM read_csv_auto('s3://chainlake-agent-files/k/data.csv') LIMIT 200`,
        sheet: 'data'
      });
      expect(ok.error).toBeUndefined();
    });
  });

  test('xlsx sheet allowlist covers all derived URIs; unknown sheet errors', async () => {
    const { runQueryFile } = await import('../agents/service');
    const id = await seedTable({
      schemaJson: JSON.stringify({
        sheets: [
          { name: 'S1', columns: ['a'], rowCount: 1, previewRows: [], derivedKey: 'derived/b/S1.parquet' },
          { name: 'S2', columns: ['b'], rowCount: 2, previewRows: [], derivedKey: 'derived/b/S2.parquet' }
        ]
      })
    });
    await withExecuteMock(async () => {
      const ok = await runQueryFile(env, makeIdentity(), {
        fileId: id,
        sql: `SELECT * FROM read_parquet('s3://chainlake-agent-files/derived/b/S2.parquet') LIMIT 200`,
        sheet: 'S2'
      });
      expect(ok.error).toBeUndefined();
      const unknown = await runQueryFile(env, makeIdentity(), {
        fileId: id,
        sql: `SELECT * FROM read_parquet('s3://chainlake-agent-files/derived/b/S2.parquet') LIMIT 200`,
        sheet: 'Nope'
      });
      expect(typeof unknown.error === 'string' && unknown.error.includes('unknown sheet')).toBe(true);
      const raw = await runQueryFile(env, makeIdentity(), {
        fileId: id,
        sql: `SELECT * FROM read_csv_auto('s3://chainlake-agent-files/k/book.xlsx') LIMIT 200`
      });
      expect(typeof raw.error === 'string' && raw.error.includes('must read only')).toBe(true);
    });
  });
});

describe('plan 009: purge-expired', () => {
  function purgeEnv(): Env {
    return { ...env, INTERNAL_PURGE_TOKEN: 'purge-secret' } as Env;
  }

  test('wrong token is 401', async () => {
    const res = await handleInternalPurgeExpired(
      purgeEnv(),
      new Request('https://gateway/api/internal/files/purge-expired', {
        method: 'POST',
        headers: { Authorization: 'Bearer wrong' }
      }),
      new URL('https://gateway/api/internal/files/purge-expired')
    );
    expect(res.status).toBe(401);
  });

  test('dryRun counts without deleting', async () => {
    const id = await seedUpload({ expiresAt: new Date(Date.now() - 1000).toISOString(), ephemeral: true });
    s3.objects.set(`chainlake-agent-files/agent-uploads/org-1/u-owner/${id}/hello.txt`, {
      body: new TextEncoder().encode('hello world'),
      contentType: 'text/plain'
    });
    const res = await handleInternalPurgeExpired(
      purgeEnv(),
      new Request('https://gateway/api/internal/files/purge-expired?dryRun=true', {
        method: 'POST',
        headers: { Authorization: 'Bearer purge-secret' }
      }),
      new URL('https://gateway/api/internal/files/purge-expired?dryRun=true')
    );
    expect(res.status).toBe(200);
    const payload = (await res.json()) as { data: { candidates: number } };
    expect(payload.data.candidates).toBeGreaterThanOrEqual(1);
    const row = await env.DB.prepare('SELECT id FROM agent_uploads WHERE id = ?').bind(id).first();
    expect(row).not.toBeNull();
  });

  test('real purge deletes objects + rows and reports deleted/bytes', async () => {
    const id = await seedUpload({ expiresAt: new Date(Date.now() - 1000).toISOString(), ephemeral: true });
    s3.objects.set(`chainlake-agent-files/agent-uploads/org-1/u-owner/${id}/hello.txt`, {
      body: new TextEncoder().encode('hello world'),
      contentType: 'text/plain'
    });
    const res = await handleInternalPurgeExpired(
      purgeEnv(),
      new Request('https://gateway/api/internal/files/purge-expired', {
        method: 'POST',
        headers: { Authorization: 'Bearer purge-secret' }
      }),
      new URL('https://gateway/api/internal/files/purge-expired')
    );
    expect(res.status).toBe(200);
    const payload = (await res.json()) as { data: { deleted: number; bytes: number } };
    expect(payload.data.deleted).toBeGreaterThanOrEqual(1);
    expect(payload.data.bytes).toBeGreaterThanOrEqual(11);
    const row = await env.DB.prepare('SELECT id FROM agent_uploads WHERE id = ?').bind(id).first();
    expect(row).toBeNull();
  });

  test('saved files are never purged, even past expiry', async () => {
    const id = await seedUpload({ expiresAt: new Date(Date.now() - 1000).toISOString(), ephemeral: false });
    s3.objects.set(`chainlake-agent-files/agent-uploads/org-1/u-owner/${id}/hello.txt`, {
      body: new TextEncoder().encode('hello world'),
      contentType: 'text/plain'
    });
    const res = await handleInternalPurgeExpired(
      purgeEnv(),
      new Request('https://gateway/api/internal/files/purge-expired', {
        method: 'POST',
        headers: { Authorization: 'Bearer purge-secret' }
      }),
      new URL('https://gateway/api/internal/files/purge-expired')
    );
    expect(res.status).toBe(200);
    const row = await env.DB.prepare('SELECT id FROM agent_uploads WHERE id = ?').bind(id).first();
    expect(row).not.toBeNull();
  });

  test('document upload enqueues a knowledge-base row (auto-index)', async () => {
    __setDocumentAutoIndexForTests(true);
    try {
      // Non-ephemeral (Knowledge-style) uploads index immediately.
      const file = new File(['%PDF ula'], 'auto.pdf', { type: 'application/pdf' });
      const form = new FormData();
      form.append('file', file, file.name);
      form.append('ephemeral', '0');
      const res = await handleAgentFileUpload(
        env,
        makeIdentity(),
        new Request('https://gateway/api/ai-chat/files', { method: 'POST', body: form })
      );
      expect(res.status).toBe(201);
      const { id } = (await res.json()).data as { id: string };
      // The row insert is the first op of the detached worker — poll briefly.
      let row: { id: string } | null = null;
      for (let i = 0; i < 40 && !row; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        row = await env.DB.prepare('SELECT id FROM documents WHERE file_id = ?')
          .bind(id)
          .first<{ id: string }>();
      }
      expect(row).not.toBeNull();
    } finally {
      __setDocumentAutoIndexForTests(false);
    }
  });

  test('ephemeral composer upload does not enqueue an index row', async () => {
    __setDocumentAutoIndexForTests(true);
    try {
      const file = new File(['hello world'], 'tmp.txt', { type: 'text/plain' });
      const form = new FormData();
      form.append('file', file, file.name);
      form.append('ephemeral', '1');
      const res = await handleAgentFileUpload(
        env,
        makeIdentity(),
        new Request('https://gateway/api/ai-chat/files', { method: 'POST', body: form })
      );
      expect(res.status).toBe(201);
      const { id } = (await res.json()).data as { id: string };
      // Give any detached enqueue worker a chance to land, then assert none did.
      await new Promise((resolve) => setTimeout(resolve, 600));
      const row = await env.DB.prepare('SELECT id FROM documents WHERE file_id = ?')
        .bind(id)
        .first<{ id: string }>();
      expect(row).toBeNull();
    } finally {
      __setDocumentAutoIndexForTests(false);
    }
  });

  test('purge cascades to knowledge documents, chunks and parsed artifacts', async () => {
    const id = await seedUpload({
      name: 'cert.pdf',
      mime: 'application/pdf',
      kind: 'document',
      expiresAt: new Date(Date.now() - 1000).toISOString(),
      ephemeral: true
    });
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO documents (id, org_id, user_id, file_id, title, mime, parsed_uri, parsed_md_uri, preview_uri, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        'doc-purge', 'org-1', 'u-owner', id, 'cert.pdf', 'application/pdf',
        's3://chainlake-agent-files/derived/org-1/cert/parsed.json',
        's3://chainlake-agent-files/derived/org-1/cert/parsed.md',
        's3://chainlake-agent-files/derived/org-1/cert/preview.pdf',
        'ready', now, now
      )
      .run();
    await env.DB.prepare(
      'INSERT INTO document_chunks (id, document_id, org_id, chunk_index, content, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
      .bind('chunk-purge', 'doc-purge', 'org-1', 0, 'body', now)
      .run();
    for (const key of [
      'derived/org-1/cert/parsed.json',
      'derived/org-1/cert/parsed.md',
      'derived/org-1/cert/preview.pdf'
    ]) {
      s3.objects.set(`chainlake-agent-files/${key}`, { body: new TextEncoder().encode('x'), contentType: 'text/plain' });
    }
    const res = await handleInternalPurgeExpired(
      purgeEnv(),
      new Request('https://gateway/api/internal/files/purge-expired', {
        method: 'POST',
        headers: { Authorization: 'Bearer purge-secret' }
      }),
      new URL('https://gateway/api/internal/files/purge-expired')
    );
    expect(res.status).toBe(200);
    const doc = await env.DB.prepare('SELECT id FROM documents WHERE id = ?').bind('doc-purge').first();
    expect(doc).toBeNull();
    const chunk = await env.DB.prepare('SELECT id FROM document_chunks WHERE id = ?').bind('chunk-purge').first();
    expect(chunk).toBeNull();
    for (const key of [
      'derived/org-1/cert/parsed.json',
      'derived/org-1/cert/parsed.md',
      'derived/org-1/cert/preview.pdf'
    ]) {
      expect(s3.objects.has(`chainlake-agent-files/${key}`)).toBe(false);
    }
  });
});

describe('plan 010: stable table slugs + UPSERT overwrite', () => {
  test('tableSlugFor edges: ext strip, case, separators, fallback, cap', () => {
    expect(tableSlugFor('Sales Report.XLSX')).toBe('sales_report');
    expect(tableSlugFor('Report.Final.XLSX')).toBe('report_final');
    expect(tableSlugFor('UPPER.CSV')).toBe('upper');
    expect(tableSlugFor('a  b--c.txt')).toBe('a_b_c');
    expect(tableSlugFor('myfile')).toBe('myfile');
    expect(tableSlugFor('__trim__.txt')).toBe('trim');
    // Non-ASCII collapses to the documented 'upload' fallback.
    expect(tableSlugFor('报表.xlsx')).toBe('upload');
    expect(tableSlugFor('...')).toBe('upload');
    expect(tableSlugFor('')).toBe('upload');
    expect(tableSlugFor(`${'a'.repeat(70)}.txt`).length).toBe(64);
  });

  async function uploadAs(filename: string, mime: string, body: string, identity?: Identity) {
    const file = new File([body], filename, { type: mime });
    const res = await handleAgentFileUpload(env, identity ?? makeIdentity(), uploadRequest(file));
    expect(res.status).toBe(201);
    return (await res.json()) as {
      success: boolean;
      data: { id: string; name: string; mime: string; sizeBytes: number; kind: string; expiresAt: string };
    };
  }

  test('same-name re-upload reuses the row id with a fresh storage key + refreshed expiry', async () => {
    const first = await uploadAs('report.txt', 'text/plain', 'v1');
    const row1 = await env.DB.prepare(
      'SELECT id, storage_key, table_slug, created_at, expires_at FROM agent_uploads WHERE id = ?'
    )
      .bind(first.data.id)
      .first<{ id: string; storage_key: string; table_slug: string; created_at: string; expires_at: string }>();
    expect(row1?.table_slug).toBe('report');

    const second = await uploadAs('report.txt', 'text/plain', 'v2 with more bytes');
    expect(second.data.id).toBe(first.data.id);

    const row2 = await env.DB.prepare(
      'SELECT id, storage_key, table_slug, created_at, expires_at FROM agent_uploads WHERE id = ?'
    )
      .bind(first.data.id)
      .first<{ id: string; storage_key: string; table_slug: string; created_at: string; expires_at: string }>();
    expect(row2?.storage_key).not.toBe(row1?.storage_key);
    expect(row2?.storage_key.endsWith('/report.txt')).toBe(true);
    // UPSERT updated the row in place: original created_at kept, expiry refreshed.
    expect(row2?.created_at).toBe(row1?.created_at);
    expect(Date.parse(row2?.expires_at ?? '')).toBeGreaterThanOrEqual(Date.parse(row1?.expires_at ?? ''));
    const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM agent_uploads').first<{ n: number }>();
    expect(count?.n).toBe(1);
  });

  test('UPSERT applies to images too, and different names stay separate rows', async () => {
    const first = await uploadAs('pic.png', 'image/png', 'png-bytes-1');
    const second = await uploadAs('pic.png', 'image/png', 'png-bytes-2');
    expect(second.data.id).toBe(first.data.id);
    const other = await uploadAs('other.png', 'image/png', 'png-bytes-3');
    expect(other.data.id).not.toBe(first.data.id);
    const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM agent_uploads').first<{ n: number }>();
    expect(count?.n).toBe(2);
  });

  test('slug identity is per-org: same name in another org is a separate row', async () => {
    const org1 = await uploadAs('shared.txt', 'text/plain', 'org1 bytes');
    const org2 = await uploadAs('shared.txt', 'text/plain', 'org2 bytes', makeIdentity({ orgId: 'org-2', organizationId: 'org-2' }));
    expect(org2.data.id).not.toBe(org1.data.id);
    // Documentation-as-test: the org-scoped ownership check keeps working —
    // org-1 cannot touch org-2's identically-slugged row.
    const org2Row = await env.DB.prepare('SELECT id FROM agent_uploads WHERE id = ?')
      .bind(org2.data.id)
      .first();
    expect(org2Row).not.toBeNull();
    const res = await handleAgentFileDelete(
      env,
      makeIdentity(),
      org2.data.id,
      new Request(`https://gateway/api/ai-chat/files/${org2.data.id}`, { method: 'DELETE' })
    );
    expect(res.status).toBe(404);
  });

  test('DELETE removes derived Parquet objects alongside the raw object', async () => {
    const id = await seedUpload({ name: 'book.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', kind: 'table', storageKey: 'k/book.xlsx' });
    const derivedA = 'derived/org-1/book/S1.parquet';
    const derivedB = 'derived/org-1/book/S2.parquet';
    await env.DB.prepare('UPDATE agent_uploads SET schema_json = ? WHERE id = ?')
      .bind(
        JSON.stringify({
          sheets: [
            { name: 'S1', columns: ['a'], rowCount: 1, previewRows: [], derivedKey: derivedA },
            { name: 'S2', columns: ['b'], rowCount: 2, previewRows: [], derivedKey: derivedB }
          ]
        }),
        id
      )
      .run();
    s3.objects.set('chainlake-agent-files/k/book.xlsx', { body: new TextEncoder().encode('x'), contentType: 'application/octet-stream' });
    s3.objects.set(`chainlake-agent-files/${derivedA}`, { body: new TextEncoder().encode('p1'), contentType: 'application/octet-stream' });
    s3.objects.set(`chainlake-agent-files/${derivedB}`, { body: new TextEncoder().encode('p2'), contentType: 'application/octet-stream' });
    const res = await handleAgentFileDelete(
      env,
      makeIdentity(),
      id,
      new Request(`https://gateway/api/ai-chat/files/${id}`, { method: 'DELETE' })
    );
    expect(res.status).toBe(200);
    expect(s3.objects.size).toBe(0);
    expect(await env.DB.prepare('SELECT id FROM agent_uploads WHERE id = ?').bind(id).first()).toBeNull();
  });

  test('DELETE tolerates already-missing derived keys', async () => {
    const id = await seedUpload({ name: 'book.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', kind: 'table', storageKey: 'k/book.xlsx' });
    await env.DB.prepare('UPDATE agent_uploads SET schema_json = ? WHERE id = ?')
      .bind(
        JSON.stringify({ sheets: [{ name: 'S1', columns: ['a'], rowCount: 1, previewRows: [], derivedKey: 'derived/org-1/book/S1.parquet' }] }),
        id
      )
      .run();
    // Neither the raw object nor the derived object exists in the stub.
    const res = await handleAgentFileDelete(
      env,
      makeIdentity(),
      id,
      new Request(`https://gateway/api/ai-chat/files/${id}`, { method: 'DELETE' })
    );
    expect(res.status).toBe(200);
    expect(await env.DB.prepare('SELECT id FROM agent_uploads WHERE id = ?').bind(id).first()).toBeNull();
  });

  test('query_file rejects another org reusing the identical slug-derived key', async () => {
    // Documentation-as-test (plan 010): derived keys are deterministic per
    // (org, slug), so two orgs uploading the same filename produce the same
    // suffix under different org prefixes. The query_file ownership check
    // (id + org_id + user_id) is what keeps org-2 out of org-1's file —
    // proven here by driving runQueryFile cross-org.
    const { runQueryFile } = await import('../agents/service');
    const id = await seedUpload({
      name: 'sales.xlsx',
      mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      kind: 'table',
      storageKey: 'k/sales.xlsx'
    });
    const derived = 'derived/org-1/sales/Sheet1.parquet';
    await env.DB.prepare('UPDATE agent_uploads SET schema_json = ? WHERE id = ?')
      .bind(
        JSON.stringify({ sheets: [{ name: 'Sheet1', columns: ['a'], rowCount: 1, previewRows: [], derivedKey: derived }] }),
        id
      )
      .run();
    const seen: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: unknown) => {
      seen.push(String(input));
      return Response.json({ columns: ['a'], column_types: ['String'], rows: [['x']], row_count: 1 });
    }) as unknown as typeof fetch;
    try {
      // Owner can query its own org-scoped derived key.
      const ok = await runQueryFile(env, makeIdentity(), {
        fileId: id,
        sql: `SELECT * FROM read_parquet('s3://chainlake-agent-files/${derived}') LIMIT 200`,
        sheet: 'Sheet1'
      });
      expect(ok.error).toBeUndefined();
      // Another org's identical slug does not grant access: the row lookup
      // is scoped by org, so the file is simply not found.
      const cross = await runQueryFile(env, makeIdentity({ orgId: 'org-2', organizationId: 'org-2', sub: 'u-other' }), {
        fileId: id,
        sql: `SELECT * FROM read_parquet('s3://chainlake-agent-files/${derived}') LIMIT 200`,
        sheet: 'Sheet1'
      });
      expect(typeof cross.error === 'string' && cross.error.includes('file not found')).toBe(true);
    } finally {
      globalThis.fetch = original;
    }
  });

  test('purge removes derived objects for expired rows', async () => {
    const id = await seedUpload({ name: 'old.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', kind: 'table', storageKey: 'k/old.xlsx', expiresAt: new Date(Date.now() - 1000).toISOString(), ephemeral: true });
    const derived = 'derived/org-1/old/S1.parquet';
    await env.DB.prepare('UPDATE agent_uploads SET schema_json = ? WHERE id = ?')
      .bind(
        JSON.stringify({ sheets: [{ name: 'S1', columns: ['a'], rowCount: 1, previewRows: [], derivedKey: derived }] }),
        id
      )
      .run();
    s3.objects.set('chainlake-agent-files/k/old.xlsx', { body: new TextEncoder().encode('x'), contentType: 'application/octet-stream' });
    s3.objects.set(`chainlake-agent-files/${derived}`, { body: new TextEncoder().encode('p'), contentType: 'application/octet-stream' });
    const res = await handleInternalPurgeExpired(
      { ...env, INTERNAL_PURGE_TOKEN: 'purge-secret' } as Env,
      new Request('https://gateway/api/internal/files/purge-expired', {
        method: 'POST',
        headers: { Authorization: 'Bearer purge-secret' }
      }),
      new URL('https://gateway/api/internal/files/purge-expired')
    );
    expect(res.status).toBe(200);
    expect(s3.objects.has(`chainlake-agent-files/${derived}`)).toBe(false);
    expect(await env.DB.prepare('SELECT id FROM agent_uploads WHERE id = ?').bind(id).first()).toBeNull();
  });
});

describe('plan 010: reconcile-uploads grouping', () => {
  async function insertLegacyRow(opts: { id: string; orgId?: string; name?: string; createdAt?: string; schemaJson?: string | null; kind?: string }): Promise<void> {
    await env.DB.prepare(
      'INSERT INTO agent_uploads (id, org_id, user_id, name, mime, size_bytes, storage_key, table_slug, kind, status, schema_json, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
      .bind(
        opts.id,
        opts.orgId ?? 'org-1',
        'u-owner',
        opts.name ?? 'Report.xlsx',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        10,
        `k/${opts.id}`,
        null,
        opts.kind ?? 'table',
        'ready',
        opts.schemaJson ?? null,
        new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString(),
        opts.createdAt ?? new Date().toISOString()
      )
      .run();
  }

  test('grouping SQL finds case-insensitive dupe groups; helper keeps newest', async () => {
    const { findDuplicateGroups, hasUsableSchema } = await import('../../scripts/reconcile-uploads');
    // Legacy dupes: same name modulo case, three uploads over time.
    await insertLegacyRow({ id: 'r-old', name: 'Report.xlsx', createdAt: '2025-01-01T00:00:00.000Z', schemaJson: JSON.stringify({ sheets: [] }) });
    await insertLegacyRow({ id: 'r-mid', name: 'REPORT.xlsx', createdAt: '2025-06-01T00:00:00.000Z' });
    await insertLegacyRow({ id: 'r-new', name: 'report.xlsx', createdAt: '2026-01-01T00:00:00.000Z', schemaJson: JSON.stringify({ sheets: [{ name: 'S1', columns: ['a'], rowCount: 1, previewRows: [], derivedKey: null }] }) });
    // Singletons: same name in another org, and a unique name here.
    await insertLegacyRow({ id: 'r-other-org', orgId: 'org-2', name: 'Report.xlsx', createdAt: '2026-02-01T00:00:00.000Z' });
    await insertLegacyRow({ id: 'r-single', name: 'once.txt', createdAt: '2026-03-01T00:00:00.000Z' });

    const dupes = await env.DB.prepare(
      'SELECT org_id, lower(name) AS name_key, COUNT(*) AS n FROM agent_uploads GROUP BY org_id, lower(name) HAVING COUNT(*) > 1 ORDER BY org_id, name_key'
    ).all<{ org_id: string; name_key: string; n: number }>();
    expect(dupes.results).toEqual([{ org_id: 'org-1', name_key: 'report.xlsx', n: 3 }]);

    const all = await env.DB.prepare(
      'SELECT id, org_id, user_id, name, mime, size_bytes, storage_key, table_slug, kind, status, schema_json, expires_at, created_at FROM agent_uploads ORDER BY org_id, lower(name), created_at DESC'
    ).all<{
      id: string; org_id: string; user_id: string; name: string; mime: string; size_bytes: number;
      storage_key: string; table_slug: string | null; kind: string; status: string;
      schema_json: string | null; expires_at: string; created_at: string;
    }>();
    const groups = findDuplicateGroups(all.results);
    expect(groups.length).toBe(1);
    expect(groups[0]?.orgId).toBe('org-1');
    expect(groups[0]?.nameKey).toBe('report.xlsx');
    // Keeper is newest created_at; victims follow newest-first.
    expect(groups[0]?.rowsNewestFirst.map((row) => row.id)).toEqual(['r-new', 'r-mid', 'r-old']);

    // Schema gate: newest keeper HAS schema here; oldest keeper-style rows do not.
    expect(hasUsableSchema(groups[0]?.rowsNewestFirst[0]?.schema_json ?? null)).toBe(true);
    expect(hasUsableSchema(groups[0]?.rowsNewestFirst[2]?.schema_json ?? null)).toBe(false);
    expect(hasUsableSchema(null)).toBe(false);
    expect(hasUsableSchema('not-json')).toBe(false);
    expect(hasUsableSchema(JSON.stringify({ sheets: [] }))).toBe(false);
  });

  test('migration-dedupe-keeps-newest', async () => {
    // Logic test for the plan-010 migration Step B (bun:sqlite cannot run PG
    // regexp_replace, so slugs are set directly and only the dedupe predicate
    // — same EXISTS/newest-wins shape as migrations-pg/0001_init.sql — runs).
    sqlite.exec('DROP INDEX IF EXISTS uq_agent_uploads_org_slug');
    const expiresAt = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();
    const insert = sqlite.prepare(
      'INSERT INTO agent_uploads (id, org_id, user_id, name, mime, size_bytes, storage_key, table_slug, kind, status, schema_json, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    );
    insert.run('dupe-old', 'org-1', 'u-owner', 'Report.txt', 'text/plain', 1, 'k/dupe-old', 'report', 'document', 'ready', null, expiresAt, '2025-01-01T00:00:00.000Z');
    insert.run('dupe-mid', 'org-1', 'u-owner', 'Report.txt', 'text/plain', 2, 'k/dupe-mid', 'report', 'document', 'ready', null, expiresAt, '2025-06-01T00:00:00.000Z');
    insert.run('dupe-new', 'org-1', 'u-owner', 'Report.txt', 'text/plain', 3, 'k/dupe-new', 'report', 'document', 'ready', null, expiresAt, '2026-01-01T00:00:00.000Z');
    insert.run('other-1', 'org-1', 'u-owner', 'Other.txt', 'text/plain', 4, 'k/other-1', 'other', 'document', 'ready', null, expiresAt, '2026-02-01T00:00:00.000Z');
    // Step-B predicate, sqlite translation of the PG migration (identical
    // EXISTS/newest-wins shape; table-name reference instead of the PG
    // `UPDATE ... u` alias, which older sqlite rejects).
    sqlite.exec(
      'UPDATE agent_uploads SET table_slug = NULL WHERE table_slug IS NOT NULL AND EXISTS (SELECT 1 FROM agent_uploads v WHERE v.org_id = agent_uploads.org_id AND v.table_slug = agent_uploads.table_slug AND (v.created_at > agent_uploads.created_at OR (v.created_at = agent_uploads.created_at AND v.id > agent_uploads.id)))'
    );
    const rows = sqlite
      .prepare('SELECT id, table_slug FROM agent_uploads ORDER BY id')
      .all() as Array<{ id: string; table_slug: string | null }>;
    const byId = new Map(rows.map((row) => [row.id, row.table_slug]));
    expect(byId.get('dupe-new')).toBe('report');
    expect(byId.get('dupe-old')).toBeNull();
    expect(byId.get('dupe-mid')).toBeNull();
    expect(byId.get('other-1')).toBe('other');
    // The partial unique index then builds cleanly over the deduped data.
    sqlite.exec('CREATE UNIQUE INDEX uq_agent_uploads_org_slug ON agent_uploads (org_id, table_slug) WHERE table_slug IS NOT NULL');
    const idx = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'uq_agent_uploads_org_slug'")
      .get() as { name: string } | null;
    expect(idx?.name).toBe('uq_agent_uploads_org_slug');
  });
});

describe('P2 attachment metadata: pdf page counts', () => {
  function threePagePdf(): Uint8Array {
    return new TextEncoder().encode(
      '%PDF-1.4\n' +
        '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n' +
        '2 0 obj << /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 >> endobj\n' +
        '3 0 obj << /Type /Page /Parent 2 0 R >> endobj\n' +
        '4 0 obj << /Type /Page /Parent 2 0 R >> endobj\n' +
        '5 0 obj << /Type /Page /Parent 2 0 R >> endobj\n' +
        'trailer << /Root 1 0 R >>\n'
    );
  }

  test('countPdfPages counts /Page objects, not /Pages', () => {
    expect(countPdfPages(threePagePdf())).toBe(3);
  });

  test('countPdfPages rejects non-PDF bytes and garbage', () => {
    expect(countPdfPages(new Uint8Array([1, 2, 3, 4, 5]))).toBeNull();
    expect(countPdfPages(new TextEncoder().encode('hello world, not a pdf'))).toBeNull();
    expect(countPdfPages(new Uint8Array(0))).toBeNull();
  });

  test('pagesFromSchemaJson reads pages, ignores tables and garbage', () => {
    expect(pagesFromSchemaJson(null)).toBeNull();
    expect(pagesFromSchemaJson('not json')).toBeNull();
    expect(pagesFromSchemaJson(JSON.stringify({ pages: 14 }))).toBe(14);
    expect(pagesFromSchemaJson(JSON.stringify({ pages: 0 }))).toBeNull();
    expect(pagesFromSchemaJson(JSON.stringify({ sheets: [] }))).toBeNull();
  });

  test('pdf upload persists pages in schema_json and serves them from upload + list', async () => {
    const file = new File([threePagePdf()], 'report.pdf', { type: 'application/pdf' });
    const res = await handleAgentFileUpload(env, makeIdentity(), uploadRequest(file));
    expect(res.status).toBe(201);
    const payload = (await res.json()) as { data: { id: string; kind: string; pages: number | null; sizeBytes: number } };
    expect(payload.data.kind).toBe('document');
    expect(payload.data.pages).toBe(3);

    const row = await env.DB.prepare('SELECT schema_json FROM agent_uploads WHERE id = ?')
      .bind(payload.data.id)
      .first<{ schema_json: string | null }>();
    expect(row?.schema_json).toBe(JSON.stringify({ pages: 3 }));

    const list = await handleAgentFilesList(env, makeIdentity(), new Request('https://gateway/api/ai-chat/files'));
    const listed = ((await list.json()) as { data: { id: string; sizeBytes: number; pages: number | null }[] }).data;
    const entry = listed.find((item) => item.id === payload.data.id);
    expect(entry?.pages).toBe(3);
    expect(entry?.sizeBytes).toBe(payload.data.sizeBytes);
  });

  test('non-pdf document upload reports null pages', async () => {
    const file = new File(['hello world'], 'notes.txt', { type: 'text/plain' });
    const res = await handleAgentFileUpload(env, makeIdentity(), uploadRequest(file));
    expect(res.status).toBe(201);
    const payload = (await res.json()) as { data: { pages: number | null } };
    expect(payload.data.pages).toBeNull();
  });
});

describe('plan 009 + P3: purge marks workspace refs out of context', () => {
  test('purged file keeps its row out of context, no dangling refs', async () => {
    const id = await seedUpload({ expiresAt: new Date(Date.now() - 1000).toISOString(), ephemeral: true });
    s3.objects.set(`chainlake-agent-files/agent-uploads/org-1/u-owner/${id}/hello.txt`, {
      body: new TextEncoder().encode('hello world'),
      contentType: 'text/plain'
    });
    await env.DB.prepare(
      'CREATE TABLE IF NOT EXISTS thread_items (id TEXT PRIMARY KEY, org_id TEXT, user_id TEXT, thread_id TEXT, item_type TEXT, ref_id TEXT, added_via TEXT, in_context INTEGER DEFAULT 1, added_at TEXT, removed_at TEXT)'
    ).run();
    await env.DB.prepare(
      "INSERT INTO thread_items (id, org_id, user_id, thread_id, item_type, ref_id, added_via, in_context, added_at, removed_at) VALUES ('ti-1','org-1','u-owner','t-1','upload',?,'user_upload',1,?,NULL)"
    ).bind(id, new Date().toISOString()).run();
    const res = await handleInternalPurgeExpired(
      { ...env, INTERNAL_PURGE_TOKEN: 'purge-secret' } as Env,
      new Request('https://gateway/api/internal/files/purge-expired', {
        method: 'POST',
        headers: { Authorization: 'Bearer purge-secret' }
      }),
      new URL('https://gateway/api/internal/files/purge-expired')
    );
    expect(res.status).toBe(200);
    const flagged = (await env.DB.prepare('SELECT in_context AS c FROM thread_items WHERE id = ?').bind('ti-1').first<{ c: number }>())!;
    expect(flagged.c).toBe(0);
  });
});

describe('F1: delete removes all derived objects', () => {
  const B = 'chainlake-agent-files';
  function seedDerived(id: string, name: string, slug: string) {
    const put = (key: string) =>
      s3.objects.set(`${B}/${key}`, { body: new TextEncoder().encode('x'), contentType: 'text/plain' });
    put(`derived/org-1/session/${id}/text.json`);
    put(`derived/org-1/${slug}/docling-result.json`);
    put(`derived/org-1/${slug}/docling-result-ocr.json`);
    put(`derived/org-1/${slug}/parsed.md`);
    put(`derived/org-1/${slug}/preview.pdf`);
    return [
      `derived/org-1/session/${id}/text.json`,
      `derived/org-1/${slug}/docling-result.json`,
      `derived/org-1/${slug}/docling-result-ocr.json`,
      `derived/org-1/${slug}/parsed.md`,
      `derived/org-1/${slug}/preview.pdf`
    ];
  }

  test('delete removes storage object + text.json + docling caches + parsed artifacts', async () => {
    const id = await seedUpload({ name: 'Report.pdf', storageKey: `agent-uploads/org-1/u-owner/${crypto.randomUUID()}/report.pdf` });
    const row = (await env.DB.prepare('SELECT storage_key AS k FROM agent_uploads WHERE id = ?').bind(id).first<{ k: string }>())!;
    s3.objects.set(`${B}/${row.k}`, { body: new TextEncoder().encode('raw'), contentType: 'application/pdf' });
    const keys = seedDerived(id, 'Report.pdf', 'report');
    const res = await handleAgentFileDelete(env, makeIdentity(), id, new Request(`https://gateway/api/ai-chat/files/${id}`, { method: 'DELETE' }));
    expect(res.status).toBe(200);
    for (const key of [`${B}/${row.k}`, ...keys.map((k) => `${B}/${k}`)]) {
      expect(s3.objects.has(key)).toBe(false);
    }
  });

  test('shared slug keys survive while another live upload maps to the same slug', async () => {
    const id1 = await seedUpload({ name: 'Report.pdf', storageKey: 'agent-uploads/org-1/u-owner/a/report.pdf' });
    const id2 = await seedUpload({ name: 'Report.pdf', storageKey: 'agent-uploads/org-1/u-owner/b/report.pdf' });
    s3.objects.set(`${B}/agent-uploads/org-1/u-owner/a/report.pdf`, { body: new TextEncoder().encode('a'), contentType: 'application/pdf' });
    s3.objects.set(`${B}/agent-uploads/org-1/u-owner/b/report.pdf`, { body: new TextEncoder().encode('b'), contentType: 'application/pdf' });
    seedDerived(id1, 'Report.pdf', 'report');
    seedDerived(id2, 'Report.pdf', 'report');
    const res = await handleAgentFileDelete(env, makeIdentity(), id1, new Request(`https://gateway/api/ai-chat/files/${id1}`, { method: 'DELETE' }));
    expect(res.status).toBe(200);
    // Exclusive keys of the deleted file are gone…
    expect(s3.objects.has(`${B}/agent-uploads/org-1/u-owner/a/report.pdf`)).toBe(false);
    expect(s3.objects.has(`${B}/derived/org-1/session/${id1}/text.json`)).toBe(false);
    // …but the shared slug keys stay for the surviving same-slug row.
    expect(s3.objects.has(`${B}/derived/org-1/report/docling-result.json`)).toBe(true);
    expect(s3.objects.has(`${B}/derived/org-1/report/parsed.md`)).toBe(true);
    // The survivor's own exclusive keys are untouched.
    expect(s3.objects.has(`${B}/agent-uploads/org-1/u-owner/b/report.pdf`)).toBe(true);
  });
});

describe('F1: purge removes derived objects', () => {
  test('expired upload purge deletes text.json + docling caches', async () => {
    const id = await seedUpload({ name: 'Old.pdf', expiresAt: new Date(Date.now() - 1000).toISOString(), ephemeral: true });
    const B = 'chainlake-agent-files';
    s3.objects.set(`${B}/agent-uploads/org-1/u-owner/${id}/hello.txt`, { body: new TextEncoder().encode('x'), contentType: 'text/plain' });
    s3.objects.set(`${B}/derived/org-1/session/${id}/text.json`, { body: new TextEncoder().encode('{}'), contentType: 'application/json' });
    s3.objects.set(`${B}/derived/org-1/old/docling-result.json`, { body: new TextEncoder().encode('{}'), contentType: 'application/json' });
    s3.objects.set(`${B}/derived/org-1/old/docling-result-ocr.json`, { body: new TextEncoder().encode('{}'), contentType: 'application/json' });
    const res = await handleInternalPurgeExpired(
      { ...env, INTERNAL_PURGE_TOKEN: 'purge-secret' } as Env,
      new Request('https://gateway/api/internal/files/purge-expired', {
        method: 'POST',
        headers: { Authorization: 'Bearer purge-secret' }
      }),
      new URL('https://gateway/api/internal/files/purge-expired')
    );
    expect(res.status).toBe(200);
    expect(s3.objects.has(`${B}/derived/org-1/session/${id}/text.json`)).toBe(false);
    expect(s3.objects.has(`${B}/derived/org-1/old/docling-result.json`)).toBe(false);
    expect(s3.objects.has(`${B}/derived/org-1/old/docling-result-ocr.json`)).toBe(false);
  });
});
