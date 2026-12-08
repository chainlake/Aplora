// Unit tests for the conversation read path (src/agents/attachment-docs.ts):
// PDFs use the fast connector engine (never docling), scanned PDFs get an
// explicit message instead of a doomed docling run.

import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import {
  __setAgentS3ClientForTests,
  buildUploadDocumentsSection,
  fetchAttachmentDocText,
  listUploadDocuments,
  readUploadDocument,
  runListKnowledgeDocuments
} from './attachment-docs';
import type { VerifiedAttachment } from '../api/agent';
import type { Env, Identity } from '../types';

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
  __setAgentS3ClientForTests(undefined);
});

function attachment(overrides: Partial<VerifiedAttachment> = {}): VerifiedAttachment {
  return {
    fileId: 'file-1',
    name: 'big.pdf',
    mime: 'application/pdf',
    kind: 'document',
    sizeBytes: 100,
    storageKey: 'k/big.pdf',
    schemaJson: null,
    pages: null,
    ...overrides
  };
}

function stubFetch(handler: (url: string, body: unknown) => Response) {
  (globalThis as unknown as { fetch: unknown }).fetch = (async (url: unknown, init: unknown) => {
    const body = JSON.parse(String((init as { body: string }).body)) as unknown;
    return handler(String(url), body);
  }) as unknown as typeof fetch;
}

describe('fetchAttachmentDocText engine selection', () => {
  test('PDFs request the fast engine, never docling', async () => {
    const bodies: unknown[] = [];
    stubFetch((_url, body) => {
      bodies.push(body);
      return new Response(
        JSON.stringify({ text: 'fast text here', engine: 'pypdf', page_count: 4, char_count: 400 }),
        { status: 200 }
      );
    });
    const out = await fetchAttachmentDocText({} as never, attachment());
    expect(out.text).toBe('fast text here');
    expect(out.engine).toBe('pypdf');
    expect(bodies).toHaveLength(1);
    expect((bodies[0] as { engine: string }).engine).toBe('fast');
  });

  test('non-PDF documents keep the auto engine', async () => {
    const bodies: unknown[] = [];
    stubFetch((_url, body) => {
      bodies.push(body);
      return new Response(JSON.stringify({ text: 'docx text', engine: 'docx' }), { status: 200 });
    });
    const out = await fetchAttachmentDocText(
      {} as never,
      attachment({
        name: 'r.docx',
        mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      })
    );
    expect(out.text).toBe('docx text');
    expect((bodies[0] as { engine: string }).engine).toBe('auto');
  });

  test('scanned PDFs throw an explicit queued-for-indexing message', async () => {
    stubFetch(
      () =>
        new Response(
          JSON.stringify({
            text: 'x',
            engine: 'pypdf',
            page_count: 10,
            char_count: 10,
            likely_scanned: true
          }),
          { status: 200 }
        )
    );
    await expect(fetchAttachmentDocText({} as never, attachment())).rejects.toThrow(
      'scanned or unreadable PDF with no usable text'
    );
  });
});

describe('upload list includes images', () => {
  let sqlite: Database;
  let env: Env;

  const ctx: Identity = {
    sub: 'u-owner',
    orgId: 'org-1',
    organizationId: 'org-1',
    organizationRole: 'org:member',
    platformRole: 'user',
    exp: Math.floor(Date.now() / 1000) + 60
  };

  beforeEach(() => {
    sqlite = new Database(':memory:');
    sqlite.exec(`CREATE TABLE agent_uploads (
      id TEXT PRIMARY KEY, org_id TEXT NOT NULL, user_id TEXT NOT NULL,
      name TEXT NOT NULL, mime TEXT NOT NULL DEFAULT 'application/octet-stream',
      size_bytes INTEGER NOT NULL DEFAULT 0, storage_key TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'other', status TEXT NOT NULL DEFAULT 'ready',
      schema_json TEXT, expires_at TEXT NOT NULL, created_at TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'api', is_ephemeral INTEGER NOT NULL DEFAULT 0,
      sha256 TEXT, tags TEXT NOT NULL DEFAULT '[]', visibility TEXT NOT NULL DEFAULT 'project'
    )`);
    sqlite.exec(`CREATE TABLE documents (
      id TEXT PRIMARY KEY, org_id TEXT NOT NULL, user_id TEXT NOT NULL,
      file_id TEXT NOT NULL, title TEXT NOT NULL, mime TEXT NOT NULL,
      parsed_md_uri TEXT, status TEXT NOT NULL DEFAULT 'pending',
      caption_status TEXT NOT NULL DEFAULT 'ok', caption_error TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    )`);
    const db = sqlite;
    env = {
      DB: {
        prepare(sql: string) {
          return {
            bind(...args: unknown[]) {
              return {
                async first<T>(): Promise<T | null> {
                  return (db.prepare(sql).get(...(args as never[])) ?? null) as T | null;
                },
                async all<T>(): Promise<{ results: T[] }> {
                  return { results: db.prepare(sql).all(...(args as never[])) as T[] };
                },
                async run() {
                  const result = db.prepare(sql).run(...(args as never[]));
                  return { meta: { changes: result.changes } };
                }
              };
            }
          };
        }
      }
    } as unknown as Env;
  });

  afterEach(() => {
    sqlite.close();
  });

  async function seedUpload(opts: { id: string; name: string; kind: string; createdAt: string }) {
    await env.DB.prepare(
      'INSERT INTO agent_uploads (id, org_id, user_id, name, mime, size_bytes, storage_key, kind, status, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
      .bind(
        opts.id, 'org-1', 'u-owner', opts.name,
        opts.kind === 'image' ? 'image/png' : 'application/pdf',
        10, `k/${opts.id}`, opts.kind, 'ready',
        new Date(Date.now() + 86400000).toISOString(), opts.createdAt
      )
      .run();
  }

  test('documents and images both listed, images annotated', async () => {
    await seedUpload({ id: 'd1', name: 'report.pdf', kind: 'document', createdAt: '2026-01-02T00:00:00.000Z' });
    await seedUpload({ id: 'i1', name: 'board.png', kind: 'image', createdAt: '2026-01-03T00:00:00.000Z' });
    const docs = await listUploadDocuments(env, ctx);
    expect(docs.map((d) => d.name)).toEqual(['report.pdf', 'board.png']);
    expect(docs.find((d) => d.name === 'board.png')?.kind).toBe('image');
    expect(docs.find((d) => d.name === 'report.pdf')?.kind).toBe('document');
    const section = buildUploadDocumentsSection(docs);
    expect(section).toContain('## Uploaded documents and images (previously uploaded files)');
    expect(section).toContain('"board.png" (image,');
    expect(section).toContain('auto-generated description');
    expect(section).toContain('CURRENT turn');
  });

  test('caption_failed images are flagged, tables stay excluded', async () => {
    await seedUpload({ id: 'd1', name: 'report.pdf', kind: 'document', createdAt: '2026-01-02T00:00:00.000Z' });
    await seedUpload({ id: 'i1', name: 'broken.png', kind: 'image', createdAt: '2026-01-03T00:00:00.000Z' });
    await seedUpload({ id: 't1', name: 'sales.csv', kind: 'table', createdAt: '2026-01-04T00:00:00.000Z' });
    await env.DB.prepare(
      `INSERT INTO documents (id, org_id, user_id, file_id, title, mime, status, caption_status, caption_error, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind('doc-i1', 'org-1', 'u-owner', 'i1', 'broken.png', 'image/png', 'ready', 'failed', '403 model unavailable', '2026-01-03T00:00:00.000Z', '2026-01-03T00:00:00.000Z')
      .run();
    const docs = await listUploadDocuments(env, ctx);
    expect(docs.map((d) => d.name).sort()).toEqual(['broken.png', 'report.pdf']);
    const section = buildUploadDocumentsSection(docs);
    expect(section).toContain('no usable description');
  });

  test('images beyond their own budget do not push out documents', async () => {
    for (let i = 0; i < 25; i += 1) {
      await seedUpload({
        id: `img-${i}`,
        name: `shot-${i}.png`,
        kind: 'image',
        createdAt: `2026-02-${String((i % 27) + 1).padStart(2, '0')}T00:00:00.000Z`
      });
    }
    await seedUpload({ id: 'keep', name: 'important.pdf', kind: 'document', createdAt: '2026-01-01T00:00:00.000Z' });
    const docs = await listUploadDocuments(env, ctx);
    expect(docs.map((d) => d.name)).toContain('important.pdf');
    expect(docs.filter((d) => d.kind === 'image')).toHaveLength(20);
  });

  test('personal-scope uploads are visible from a workspace context', async () => {
    // Knowledge uploads land under the personal namespace (user:<sub>) when
    // uploaded outside a workspace; the agent runs under the workspace org.
    // Reads stay caller-owned (user_id) but must span both org ids.
    await seedUpload({ id: 'd1', name: 'personal.pdf', kind: 'document', createdAt: '2026-01-02T00:00:00.000Z' });
    await env.DB.prepare(
      `UPDATE agent_uploads SET org_id = 'user:u-owner' WHERE id = 'd1'`
    ).bind().run();
    const docs = await listUploadDocuments(env, ctx);
    expect(docs.map((d) => d.name)).toEqual(['personal.pdf']);
    const section = buildUploadDocumentsSection(docs);
    expect(section).toContain('"personal.pdf"');
  });

  test('runListKnowledgeDocuments lists personal-scope docs with status, never another user', async () => {
    await env.DB.prepare(
      `ALTER TABLE documents ADD COLUMN chunk_count INTEGER NOT NULL DEFAULT 0`
    ).bind().run().catch(() => undefined);
    await seedUpload({ id: 'd1', name: 'personal.pdf', kind: 'document', createdAt: '2026-01-02T00:00:00.000Z' });
    await env.DB.prepare(
      `UPDATE agent_uploads SET org_id = 'user:u-owner' WHERE id = 'd1'`
    ).bind().run();
    await env.DB.prepare(
      `INSERT INTO documents (id, org_id, user_id, file_id, title, mime, status, caption_status, caption_error, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        'doc-d1', 'user:u-owner', 'u-owner', 'd1', 'personal.pdf', 'application/pdf',
        'ready', 'ok', null, '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z'
      ).run();
    const out = await runListKnowledgeDocuments(env, ctx, {});
    expect(out.documents).toHaveLength(1);
    expect(out.documents[0]).toMatchObject({ fileId: 'd1', name: 'personal.pdf', status: 'ready' });
    expect(out.announcement).toContain('Found 1 uploaded document');

    const leaked = await runListKnowledgeDocuments(
      env,
      { ...ctx, sub: 'u-stranger', orgId: 'org-9' },
      {}
    );
    expect(leaked.documents).toEqual([]);
  });

  test("another user's personal upload never leaks in", async () => {
    await env.DB.prepare(
      `INSERT INTO agent_uploads (id, org_id, user_id, name, mime, size_bytes, storage_key, kind, status, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        'd2', 'user:u-other', 'u-other', 'secret.pdf', 'application/pdf',
        10, 'k/d2', 'document', 'ready',
        new Date(Date.now() + 86400000).toISOString(), '2026-01-02T00:00:00.000Z'
      )
      .run();
    const docs = await listUploadDocuments(env, ctx);
    expect(docs).toEqual([]);
  });

  test('readUploadDocument explains caption_failed images instead of failing', async () => {
    await seedUpload({ id: 'i9', name: 'broken.png', kind: 'image', createdAt: '2026-01-03T00:00:00.000Z' });
    await env.DB.prepare(
      `INSERT INTO documents (id, org_id, user_id, file_id, title, mime, status, caption_status, caption_error, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind('doc-i9', 'org-1', 'u-owner', 'i9', 'broken.png', 'image/png', 'ready', 'failed', 'vision model unavailable', '2026-01-03T00:00:00.000Z', '2026-01-03T00:00:00.000Z')
      .run();
    const out = await readUploadDocument(env, ctx, { name: 'broken.png' });
    expect(out.text).toContain('no usable description');
    expect(out.text).toContain('vision model unavailable');
    expect(out.text).toContain('attaches this image');
  });
});

describe('garbled fast output in conversation reads', () => {
  function attachment() {
    return {
      fileId: 'f-garbled',
      name: 'weird.pdf',
      mime: 'application/pdf',
      kind: 'document',
      sizeBytes: 100,
      storageKey: 'k/garbled.pdf',
      schemaJson: null,
      pages: null
    } as never;
  }

  test('garbled PDFs get the queued-for-indexing message, not garbage text', async () => {
    (globalThis as unknown as { fetch: unknown }).fetch = (async () =>
      new Response(
        JSON.stringify({ text: 'x'.repeat(500), engine: 'pypdf', likely_garbled: true }),
        { status: 200 }
      )) as unknown as typeof fetch;
    await expect(fetchAttachmentDocText({} as never, attachment())).rejects.toThrow(
      'scanned or unreadable PDF'
    );
  });
});
