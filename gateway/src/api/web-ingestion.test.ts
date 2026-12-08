// Plan 009: Gateway web-ingestion handlers (fetch/ingest/sources/refresh).
// In-process handler tests with a stubbed connector /web/fetch and stubbed
// S3 — the frozen Plan 008 contract is the stub shape.

import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import {
  __setDocumentAutoIndexForTests,
  __setFileDigestAutoEnqueueForTests,
  __setS3ClientForTests,
  handleAgentFileUpload
} from './agent-files';
import {
  __clearWebFetchCacheForTests,
  __setWebFetchForTests,
  handleWebIngestion
} from './web-ingestion';
import { __setDatasetFetchForTests, handleDatasets } from './datasets';
import { processDocumentIndex } from './documents';
import { runSearchKnowledge } from '../agents/attachment-docs';
import { invalidateMfaSatisfiedCache, invalidateOrgForceMfaCache } from '../auth/mfa-enforcement';
import type { Env, Identity } from '../types';

const MIGRATIONS_DIR = join(import.meta.dir, '..', '..', 'migrations');

function makeDb(sqlite: Database): Env['DB'] {
  function bound(sql: string, args: unknown[]) {
    return {
      async first<T>(): Promise<T | null> {
        return (sqlite.prepare(sql).get(...(args as never[])) ?? null) as T | null;
      },
      async all<T>(): Promise<{ results: T[] }> {
        return { results: sqlite.prepare(sql).all(...(args as never[])) as T[] };
      },
      async run(): Promise<{ meta: { changes: number } }> {
        const result = sqlite.prepare(sql).run(...(args as never[]));
        return { meta: { changes: result.changes } };
      }
    };
  }
  return {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) { return bound(sql, args); },
        first<T>() { return bound(sql, []).first<T>(); },
        all<T>() { return bound(sql, []).all<T>(); },
        run() { return bound(sql, []).run(); }
      };
    },
    async batch(statements: Array<{ run(): Promise<unknown> }>) {
      const results = [];
      for (const stmt of statements) results.push(await stmt.run());
      return results;
    }
  } as unknown as Env['DB'];
}

function applyMigrations(sqlite: Database): void {
  const files = readdirSync(MIGRATIONS_DIR).filter((name) => name.endsWith('.sql')).sort();
  for (const file of files) sqlite.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
}

// Minimal S3 stub (Put for creates, Delete for orphan cleanup, Get for
// direct-text indexing reads — served from the live currentMarkdown so the
// bytes match what ingest stored).
function makeS3Stub() {
  const objects = new Map<string, Uint8Array>();
  return {
    objects,
    async send(command: any): Promise<any> {
      const name = command.constructor.name as string;
      if (name === 'PutObjectCommand') {
        objects.set(`${command.input.Bucket}/${command.input.Key}`, command.input.Body as Uint8Array);
        return {};
      }
      if (name === 'DeleteObjectCommand') {
        objects.delete(`${command.input.Bucket}/${command.input.Key}`);
        return {};
      }
      if (name === 'GetObjectCommand') {
        const key = `${command.input.Bucket}/${command.input.Key}`;
        return { Body: [objects.get(key) ?? new TextEncoder().encode(currentMarkdown)] };
      }
      throw new Error(`unexpected S3 command: ${name}`);
    }
  };
}

let sqlite: Database;
let env: Env;
let realFetch: typeof fetch;

let currentMarkdown = '# Example Guide\n\nHello world.';
let currentTables: Array<{ columns: string[]; rows: unknown[][]; row_count: number }> = [
  { columns: ['name', 'price'], rows: [['a', '1'], ['b', '2']], row_count: 2 }
];
let connectorCalls: unknown[] = [];

function connectorPayload(url: string) {
  return {
    url,
    final_url: url,
    title: 'Example Guide',
    fetch_mode: 'static',
    markdown: currentMarkdown,
    tables: currentTables,
    links: ['https://example.com/other'],
    warnings: [],
    pages_fetched: 1,
    pages_failed: 0
  };
}

function actor(orgId = 'org-1', sub = 'u-owner'): Identity {
  return {
    sub,
    orgId,
    organizationId: orgId,
    organizationRole: 'org:member',
    organizations: [{ id: orgId, role: 'org:member' }],
    platformRole: 'user',
    exp: 4_102_444_800
  };
}

function request(method: string, path: string, body?: unknown, headers?: Record<string, string>): Request {
  return new Request(`https://gateway.test${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
}

async function call(method: string, path: string, ctx: Identity, body?: unknown, headers?: Record<string, string>) {
  const req = request(method, path, body, headers);
  const res = await handleWebIngestion(env, ctx, req, new URL(req.url));
  return { res, payload: (await res.json()) as any };
}

async function uploadCount(orgId = 'org-1'): Promise<number> {
  const row = await env.DB.prepare('SELECT COUNT(*) AS count FROM agent_uploads WHERE org_id = ?')
    .bind(orgId)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

beforeEach(() => {
  sqlite = new Database(':memory:');
  applyMigrations(sqlite);
  // The sqlite chain never creates the partial unique index that backs the
  // storeSingleUpload UPSERT (it lives only in migrations-pg) — same gap
  // the agent-files suite fills with explicit DDL.
  sqlite.exec('CREATE UNIQUE INDEX IF NOT EXISTS uq_agent_uploads_org_slug ON agent_uploads (org_id, table_slug) WHERE table_slug IS NOT NULL');
  env = {
    DB: makeDb(sqlite),
    CONNECTOR_ORIGIN: 'https://connector.test',
    CONNECTOR_INTERNAL_TOKEN: 'internal-test',
    MINIO_ENDPOINT: 'http://minio.test',
    MINIO_BUCKET: 'chainlake-agent-files',
    MINIO_ACCESS_KEY: 'test-access',
    MINIO_SECRET_KEY: 'test-secret'
  } as Env;
  __setS3ClientForTests(makeS3Stub());
  __setDocumentAutoIndexForTests(false);
  __setFileDigestAutoEnqueueForTests(false);
  __clearWebFetchCacheForTests();
  currentMarkdown = '# Example Guide\n\nHello world.';
  currentTables = [{ columns: ['name', 'price'], rows: [['a', '1'], ['b', '2']], row_count: 2 }];
  connectorCalls = [];
  __setWebFetchForTests((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = JSON.parse(String((init as any)?.body ?? '{}'));
    connectorCalls.push({ path: url.pathname, body });
    return Response.json(connectorPayload(body.url ?? 'https://example.com/guide'));
  }) as typeof fetch);
  realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, _init?: RequestInit) => {
    const url = String(input);
    // Table-sheet parse at creation (CSV single-sheet path).
    if (url.includes('/files/parse')) {
      return Response.json({ kind: 'table', columns: ['name', 'price'], row_count: 2, preview_rows: [['a', '1'], ['b', '2']] });
    }
    if (url.includes('/management/v1/policies/login')) {
      return Response.json({ policy: { forceMfa: true } });
    }
    if (url.includes('/auth_factors/_search')) {
      return Response.json({ result: [] });
    }
    throw new Error(`unexpected global fetch: ${url}`);
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  __setWebFetchForTests(undefined);
  __setDatasetFetchForTests(undefined);
  __setS3ClientForTests(undefined);
  __setDocumentAutoIndexForTests(true);
  __setFileDigestAutoEnqueueForTests(true);
  __clearWebFetchCacheForTests();
  sqlite.close();
});

describe('POST /api/web/fetch (inspect-first)', () => {
  test('returns the connector result plus a resourceId and persists nothing', async () => {
    const { res, payload } = await call('POST', '/api/web/fetch', actor(), { url: 'https://example.com/guide' });
    expect(res.status).toBe(200);
    expect(payload.success).toBe(true);
    expect(typeof payload.data.resourceId).toBe('string');
    expect(payload.data.markdown).toContain('Hello world');
    expect(payload.data.tables).toHaveLength(1);
    expect(payload.data.pagesFetched).toBe(1);
    expect(payload.data.pagesFailed).toBe(0);
    expect(await uploadCount()).toBe(0);
    // Org context reaches the connector call.
    expect((connectorCalls[0] as any).body.org_id).toBe('org-1');
  });

  test('rejects non-web schemes, credentialed URLs, and out-of-range caps', async () => {
    for (const url of ['s3://bucket/key', 'minio://host/key', 'file:///etc/passwd', 'https://user:pass@example.com/']) {
      const bad = await call('POST', '/api/web/fetch', actor(), { url });
      expect(bad.res.status).toBe(400);
    }
    expect((await call('POST', '/api/web/fetch', actor(), { url: 'https://example.com/', max_pages: 21 })).res.status).toBe(400);
    expect((await call('POST', '/api/web/fetch', actor(), { url: 'https://example.com/', max_depth: 3 })).res.status).toBe(400);
    expect((await call('POST', '/api/web/fetch', actor(), { url: 'https://example.com/', mode: 'browser' })).res.status).toBe(400);
    expect((await call('POST', '/api/web/fetch', actor(), { url: 'https://example.com/', allowed_domains: ['https://example.com/'] })).res.status).toBe(400);
    expect(await uploadCount()).toBe(0);
  });

  test('crawl defaults the allowlist to the seed host and forwards caps', async () => {
    const { res } = await call('POST', '/api/web/fetch', actor(), {
      url: 'https://example.com/guide',
      max_pages: 5,
      max_depth: 1
    });
    expect(res.status).toBe(200);
    expect((connectorCalls[0] as any).body.max_pages).toBe(5);
    expect((connectorCalls[0] as any).body.max_depth).toBe(1);
    expect((connectorCalls[0] as any).body.allowed_domains).toEqual(['example.com']);
  });

  test('stable connector error codes are preserved in the envelope', async () => {
    __setWebFetchForTests((async () => Response.json({ success: false, error: { message: 'Denied by robots.', code: 'blocked_robots' } }, { status: 403 })) as typeof fetch);
    const robots = await call('POST', '/api/web/fetch', actor(), { url: 'https://example.com/' });
    expect(robots.res.status).toBe(422);
    expect(robots.payload.error.code).toBe('blocked_robots');

    __setWebFetchForTests((async () => Response.json({ success: false, error: { message: 'SSRF guard.', code: 'blocked_ssrf' } }, { status: 403 })) as typeof fetch);
    const ssrf = await call('POST', '/api/web/fetch', actor(), { url: 'https://example.com/' });
    expect(ssrf.res.status).toBe(403);
    expect(ssrf.payload.error.code).toBe('blocked_ssrf');
  });
});

describe('POST /api/web/ingest', () => {
  test('knowledge ingest mints a document row with origin attribution', async () => {
    const fetched = await call('POST', '/api/web/fetch', actor(), { url: 'https://example.com/guide' });
    const ingested = await call('POST', '/api/web/ingest', actor(), {
      resourceId: fetched.payload.data.resourceId,
      targets: ['knowledge']
    });
    expect(ingested.res.status).toBe(201);
    expect(ingested.payload.data.knowledge).toHaveLength(1);
    expect(ingested.payload.data.tables).toHaveLength(0);
    const row = await env.DB.prepare("SELECT kind, source, origin_url, is_ephemeral, sha256 FROM agent_uploads WHERE id = ?")
      .bind(ingested.payload.data.knowledge[0].fileId)
      .first<{ kind: string; source: string; origin_url: string; is_ephemeral: number; sha256: string }>();
    expect(row?.kind).toBe('document');
    expect(row?.source).toBe('web_ingest');
    expect(row?.origin_url).toBe('https://example.com/guide');
    expect(row?.is_ephemeral).toBe(0);
    expect(row?.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  test('data-prep ingest mints one CSV table row per connector table', async () => {
    const fetched = await call('POST', '/api/web/fetch', actor(), { url: 'https://example.com/guide' });
    const ingested = await call('POST', '/api/web/ingest', actor(), {
      resourceId: fetched.payload.data.resourceId,
      targets: ['data_prep']
    });
    expect(ingested.res.status).toBe(201);
    expect(ingested.payload.data.tables).toHaveLength(1);
    const row = await env.DB.prepare('SELECT kind, mime, source, origin_url, schema_json FROM agent_uploads WHERE id = ?')
      .bind(ingested.payload.data.tables[0].fileId)
      .first<{ kind: string; mime: string; source: string; origin_url: string; schema_json: string }>();
    expect(row?.kind).toBe('table');
    expect(row?.mime).toBe('text/csv');
    expect(row?.source).toBe('web_ingest');
    expect(row?.origin_url).toBe('https://example.com/guide');
    // buildTableSheets ran unchanged: sheets are materialized for Plan 004 discovery.
    const schema = JSON.parse(row!.schema_json);
    expect(schema.sheets[0].columns).toEqual(['name', 'price']);
  });

  test('inline fetch results ingest without a cached resourceId', async () => {
    const ingested = await call('POST', '/api/web/ingest', actor(), {
      fetch: connectorPayload('https://example.com/guide'),
      targets: ['knowledge', 'data_prep']
    });
    expect(ingested.res.status).toBe(201);
    expect(ingested.payload.data.knowledge).toHaveLength(1);
    expect(ingested.payload.data.tables).toHaveLength(1);
  });

  test('rejects unknown targets and missing sources', async () => {
    const bad = await call('POST', '/api/web/ingest', actor(), { resourceId: 'x', targets: ['warehouse'] });
    expect(bad.res.status).toBe(400);
    const missing = await call('POST', '/api/web/ingest', actor(), { targets: ['knowledge'] });
    expect(missing.res.status).toBe(400);
    const stale = await call('POST', '/api/web/ingest', actor(), { resourceId: 'nope', targets: ['knowledge'] });
    expect(stale.res.status).toBe(404);
  });
});

describe('GET /api/web/sources', () => {
  test('lists web rows with origin, fetched time, kind, and derived status', async () => {
    const fetched = await call('POST', '/api/web/fetch', actor(), { url: 'https://example.com/guide' });
    await call('POST', '/api/web/ingest', actor(), {
      resourceId: fetched.payload.data.resourceId,
      targets: ['knowledge', 'data_prep']
    });
    const { res, payload } = await call('GET', '/api/web/sources', actor());
    expect(res.status).toBe(200);
    expect(payload.data.total).toBe(2);
    const kinds = new Set(payload.data.files.map((f: any) => f.kind));
    expect(kinds).toEqual(new Set(['document', 'table']));
    for (const file of payload.data.files) {
      expect(file.originUrl).toBe('https://example.com/guide');
      expect(typeof file.fetchedAt).toBe('string');
      expect(typeof file.status).toBe('string');
    }
    // Knowledge with no documents row yet reports pending with zero chunks.
    const doc = payload.data.files.find((f: any) => f.kind === 'document');
    expect(doc.status).toBe('pending');
    expect(doc.chunkCount).toBe(0);
    // A ready documents row surfaces chunk state.
    await env.DB.prepare(
      "INSERT INTO documents (id, org_id, user_id, file_id, title, mime, status, chunk_count, created_at, updated_at) VALUES (?, 'org-1', 'u-owner', ?, 'Example Guide', 'text/markdown', 'ready', 3, ?, ?)"
    ).bind('doc-1', doc.fileId, new Date().toISOString(), new Date().toISOString()).run();
    const again = await call('GET', '/api/web/sources', actor());
    expect(again.payload.data.files.find((f: any) => f.kind === 'document').status).toBe('ready');
    expect(again.payload.data.files.find((f: any) => f.kind === 'document').chunkCount).toBe(3);
    // Query filter matches name or origin URL.
    const filtered = await call('GET', '/api/web/sources?q=example.com%2Fguide', actor());
    expect(filtered.payload.data.total).toBe(2);
    const empty = await call('GET', '/api/web/sources?q=no-such-page', actor());
    expect(empty.payload.data.total).toBe(0);
  });

  test('failed document indexing surfaces a structured indexError', async () => {
    const fetched = await call('POST', '/api/web/fetch', actor(), { url: 'https://example.com/guide' });
    const ingested = await call('POST', '/api/web/ingest', actor(), {
      resourceId: fetched.payload.data.resourceId,
      targets: ['knowledge']
    });
    const fileId = ingested.payload.data.knowledge[0].fileId as string;
    const now = new Date().toISOString();
    await env.DB.prepare(
      "INSERT INTO documents (id, org_id, user_id, file_id, title, mime, status, chunk_count, error, created_at, updated_at) VALUES (?, 'org-1', 'u-owner', ?, 'Example Guide', 'text/markdown', 'failed', 0, ?, ?, ?)"
    ).bind('doc-1', fileId, 'Connector /files/parse failed (400: Unsupported file type for parsing: text/markdown.)', now, now).run();
    const { payload } = await call('GET', '/api/web/sources', actor());
    const doc = payload.data.files.find((f: any) => f.fileId === fileId);
    expect(doc.status).toBe('failed');
    expect(doc.chunkCount).toBe(0);
    expect(doc.indexError).toEqual({
      stage: 'failed',
      code: 'unsupported_file_type',
      message: 'Connector /files/parse failed (400: Unsupported file type for parsing: text/markdown.)'
    });
    // Storage and indexing state stay separate; no storage internals leak.
    expect(doc.kind).toBe('document');
    expect(JSON.stringify(doc)).not.toMatch(/s3:\/\/|storage_key|secret|credential|access_key/i);
  });

  test('cross-org callers see none of another org\'s web rows', async () => {
    const fetched = await call('POST', '/api/web/fetch', actor(), { url: 'https://example.com/guide' });
    await call('POST', '/api/web/ingest', actor(), {
      resourceId: fetched.payload.data.resourceId,
      targets: ['knowledge']
    });
    const other = await call('GET', '/api/web/sources', actor('org-2', 'u-other'));
    expect(other.payload.data.total).toBe(0);
  });
});

describe('POST /api/web/refresh (hash-gated)', () => {
  test('same content returns the existing row without new rows', async () => {
    const fetched = await call('POST', '/api/web/fetch', actor(), { url: 'https://example.com/guide' });
    const ingested = await call('POST', '/api/web/ingest', actor(), {
      resourceId: fetched.payload.data.resourceId,
      targets: ['knowledge']
    });
    const fileId = ingested.payload.data.knowledge[0].fileId;
    const before = await uploadCount();
    const refreshed = await call('POST', '/api/web/refresh', actor(), { fileId });
    expect(refreshed.res.status).toBe(200);
    expect(refreshed.payload.data).toEqual({ fileId, refreshed: false });
    expect(await uploadCount()).toBe(before);
  });

  test('changed content mints a new row and keeps history', async () => {
    const fetched = await call('POST', '/api/web/fetch', actor(), { url: 'https://example.com/guide' });
    const ingested = await call('POST', '/api/web/ingest', actor(), {
      resourceId: fetched.payload.data.resourceId,
      targets: ['knowledge']
    });
    const fileId = ingested.payload.data.knowledge[0].fileId;
    currentMarkdown = '# Example Guide\n\nCompletely rewritten.';
    const refreshed = await call('POST', '/api/web/refresh', actor(), { fileId });
    expect(refreshed.res.status).toBe(201);
    expect(refreshed.payload.data.refreshed).toBe(true);
    expect(refreshed.payload.data.previousFileId).toBe(fileId);
    expect(refreshed.payload.data.fileId).not.toBe(fileId);
    // Old row stays as history.
    const oldRow = await env.DB.prepare('SELECT id FROM agent_uploads WHERE id = ?').bind(fileId).first();
    expect(oldRow).not.toBeNull();
  });

  test('table refresh round-trips through the stored table index', async () => {
    const fetched = await call('POST', '/api/web/fetch', actor(), { url: 'https://example.com/guide' });
    const ingested = await call('POST', '/api/web/ingest', actor(), {
      resourceId: fetched.payload.data.resourceId,
      targets: ['data_prep']
    });
    const fileId = ingested.payload.data.tables[0].fileId;
    const same = await call('POST', '/api/web/refresh', actor(), { fileId });
    expect(same.payload.data).toEqual({ fileId, refreshed: false });
    currentTables = [{ columns: ['name', 'price'], rows: [['a', '9'], ['b', '8']], row_count: 2 }];
    const changed = await call('POST', '/api/web/refresh', actor(), { fileId });
    expect(changed.res.status).toBe(201);
    expect(changed.payload.data.refreshed).toBe(true);
    expect(changed.payload.data.previousFileId).toBe(fileId);
  });

  test('cross-org refresh is denied and nothing is deleted', async () => {
    const fetched = await call('POST', '/api/web/fetch', actor(), { url: 'https://example.com/guide' });
    const ingested = await call('POST', '/api/web/ingest', actor(), {
      resourceId: fetched.payload.data.resourceId,
      targets: ['knowledge']
    });
    const fileId = ingested.payload.data.knowledge[0].fileId;
    const denied = await call('POST', '/api/web/refresh', actor('org-2', 'u-other'), { fileId });
    expect(denied.res.status).toBe(404);
    expect(await uploadCount('org-1')).toBe(1);
    expect(await uploadCount('org-2')).toBe(0);
  });
});

describe('web_ingest plumbing (Step 1)', () => {
  test('form uploads cannot forge web_ingest provenance', async () => {
    const form = new FormData();
    form.append('file', new File(['hello'], 'hello.txt', { type: 'text/plain' }));
    form.append('source', 'web_ingest');
    const res = await handleAgentFileUpload(env, actor(), new Request('https://gateway/api/ai-chat/files', { method: 'POST', body: form }));
    expect(res.status).toBe(201);
    const payload = (await res.json()) as any;
    expect(payload.data.source).toBe('agent_conversation');
    const row = await env.DB.prepare('SELECT source FROM agent_uploads WHERE id = ?')
      .bind(payload.data.id)
      .first<{ source: string }>();
    expect(row?.source).toBe('agent_conversation');
  });
});

describe('MFA gating', () => {
  test('mutating and read routes defer to MFA compliance when the org enforces it', async () => {
    const mfaEnv = { ...env, AUTH_PROVIDER: 'zitadel', ZITADEL_AUTHORITY: 'https://auth.test', ZITADEL_SERVICE_ACCOUNT_PAT: 'pat' } as Env;
    const ctx = actor('org-mfa', 'u-mfa');
    const authed = { Authorization: 'Bearer user-token' };
    const fetchReq = request('POST', '/api/web/fetch', { url: 'https://example.com/' }, authed);
    const blocked = await handleWebIngestion(mfaEnv, ctx, fetchReq, new URL(fetchReq.url));
    expect(blocked.status).toBe(403);
    const listReq = request('GET', '/api/web/sources', undefined, authed);
    const blockedList = await handleWebIngestion(mfaEnv, ctx, listReq, new URL(listReq.url));
    expect(blockedList.status).toBe(403);
    invalidateOrgForceMfaCache('org-mfa');
    invalidateMfaSatisfiedCache('u-mfa');
  });
});

// ---------------------------------------------------------------------------
// Plan 011 Step 1: explicit cross-org cases for web routes (owner-scoped
// org_id + user_id reads — the matrix file classifies /api/web/* as
// RESOURCE_SCOPED, these tests pin the behavior).
// ---------------------------------------------------------------------------

describe('cross-org isolation matrix (web routes)', () => {
  test("same-org teammates see none of the owner's web rows", async () => {
    const fetched = await call('POST', '/api/web/fetch', actor(), { url: 'https://example.com/guide' });
    await call('POST', '/api/web/ingest', actor(), {
      resourceId: fetched.payload.data.resourceId,
      targets: ['knowledge']
    });
    const listed = await call('GET', '/api/web/sources', actor('org-1', 'u-teammate'));
    expect(listed.res.status).toBe(200);
    expect(listed.payload.data).toEqual({ files: [], total: 0 });
    // No origin URL, title, or hash leaks through the empty envelope.
    expect(JSON.stringify(listed.payload)).not.toContain('example.com');
  });

  test('cross-org refresh and unknown IDs share one 404 with no existence leak', async () => {
    const fetched = await call('POST', '/api/web/fetch', actor(), { url: 'https://example.com/guide' });
    const ingested = await call('POST', '/api/web/ingest', actor(), {
      resourceId: fetched.payload.data.resourceId,
      targets: ['knowledge']
    });
    const fileId = ingested.payload.data.knowledge[0].fileId;
    const crossOrg = await call('POST', '/api/web/refresh', actor('org-2', 'u-other'), { fileId });
    const unknown = await call('POST', '/api/web/refresh', actor('org-2', 'u-other'), {
      fileId: '00000000-0000-4000-8000-000000000000'
    });
    expect(crossOrg.res.status).toBe(404);
    expect(unknown.res.status).toBe(404);
    // Identical envelopes: a foreign ID is indistinguishable from a missing one.
    expect(crossOrg.payload).toEqual(unknown.payload);
    expect(crossOrg.payload.error.message).toBe('Web source not found.');
    expect(await uploadCount('org-1')).toBe(1);
    expect(await uploadCount('org-2')).toBe(0);
  });

  test('fetch-result cache is caller-bound across orgs and users', async () => {
    const fetched = await call('POST', '/api/web/fetch', actor(), { url: 'https://example.com/guide' });
    const resourceId = fetched.payload.data.resourceId as string;
    const crossOrg = await call('POST', '/api/web/ingest', actor('org-2', 'u-other'), {
      resourceId,
      targets: ['knowledge']
    });
    expect(crossOrg.res.status).toBe(404);
    const teammate = await call('POST', '/api/web/ingest', actor('org-1', 'u-teammate'), {
      resourceId,
      targets: ['knowledge']
    });
    expect(teammate.res.status).toBe(404);
    // The denials do not consume the entry: the owner's lookup still resolves.
    const owner = await call('POST', '/api/web/ingest', actor(), { resourceId, targets: ['knowledge'] });
    expect(owner.res.status).toBe(201);
  });
});

// ---------------------------------------------------------------------------
// Plan 011 Steps 2-3 helpers: real in-process chunk/embed with stubbed
// embeddings (the documents.test.ts pattern), plus a pgvector-operator
// emulator for the retrieval assertion (bun:sqlite cannot execute `<=>`;
// vector math itself is pgvector-owned and covered by knowledge.test.ts).
// ---------------------------------------------------------------------------

function vector1024(): number[] {
  const v = new Array<number>(1024).fill(0);
  v[0] = 1;
  return v;
}

let currentParseText = '';

function stubAiFetch(): void {
  const previous = globalThis.fetch;
  (globalThis as unknown as { fetch: unknown }).fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/files/parse')) {
      return Response.json({ text: currentParseText, engine: 'auto' });
    }
    if (url.includes('bge-m3')) {
      const body = JSON.parse(String((init as { body?: string })?.body ?? '{}')) as { text?: unknown };
      const texts = Array.isArray(body.text) ? body.text : [];
      return Response.json({
        success: true,
        result: { shape: [texts.length, 1024], data: texts.map(() => vector1024()) }
      });
    }
    if (url.includes('bge-reranker-base')) {
      const body = JSON.parse(String((init as { body?: string })?.body ?? '{}')) as { contexts?: unknown };
      const contexts = Array.isArray(body.contexts) ? body.contexts : [];
      return Response.json({
        success: true,
        result: { response: contexts.map((_, index) => ({ score: index === 0 ? 0.9 : 0.1 })) }
      });
    }
    return (previous as typeof fetch)(input, init);
  }) as unknown as typeof fetch;
}

function withAiConfig(): void {
  (env as unknown as Record<string, unknown>).AI_GATEWAY_ACCOUNT_ID = 'acct-123';
  (env as unknown as Record<string, unknown>).WORKERS_AI_TOKEN = 'workers-token';
}

/** Index a web-ingested file through the real pipeline; returns the documents row id. */
async function indexWebFile(fileId: string, markdown: string): Promise<string> {
  withAiConfig();
  currentParseText = markdown;
  stubAiFetch();
  const now = new Date().toISOString();
  const documentId = crypto.randomUUID();
  await env.DB.prepare(
    'INSERT INTO documents (id, org_id, user_id, file_id, title, mime, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  )
    .bind(documentId, 'org-1', 'u-owner', fileId, 'Example Guide', 'text/markdown', 'parsing', now, now)
    .run();
  await processDocumentIndex(env, { orgId: 'org-1', sub: 'u-owner' }, documentId);
  return documentId;
}

async function chunkCountFor(documentId: string): Promise<number> {
  const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM document_chunks WHERE document_id = ?')
    .bind(documentId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

async function datasetsProfile(fileId: string) {
  const req = new Request('https://gateway.test/api/datasets/profile', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sources: [{ id: 't1', kind: 'upload', fileId }] })
  });
  const res = await handleDatasets(env, actor(), req, new URL(req.url));
  return { res, payload: (await res.json()) as any };
}

describe('refresh lifecycle (change detection + deletion + history)', () => {
  test('same bytes returns the existing row; chunks and status untouched', async () => {
    const fetched = await call('POST', '/api/web/fetch', actor(), { url: 'https://example.com/guide' });
    const ingested = await call('POST', '/api/web/ingest', actor(), {
      resourceId: fetched.payload.data.resourceId,
      targets: ['knowledge']
    });
    const fileId = ingested.payload.data.knowledge[0].fileId as string;
    const documentId = await indexWebFile(fileId, currentMarkdown);
    const before = await chunkCountFor(documentId);
    expect(before).toBeGreaterThan(0);

    const refreshed = await call('POST', '/api/web/refresh', actor(), { fileId });
    expect(refreshed.res.status).toBe(200);
    expect(refreshed.payload.data).toEqual({ fileId, refreshed: false });
    expect(await uploadCount()).toBe(1);
    expect(await chunkCountFor(documentId)).toBe(before);
    const doc = await env.DB.prepare('SELECT status, chunk_count AS chunkCount FROM documents WHERE id = ?')
      .bind(documentId)
      .first<{ status: string; chunkCount: number }>();
    expect(doc?.status).toBe('ready');
    expect(doc?.chunkCount).toBe(before);
  });

  test('changed bytes mints a new upload and document row; history stays queryable', async () => {
    const fetched = await call('POST', '/api/web/fetch', actor(), { url: 'https://example.com/guide' });
    const ingested = await call('POST', '/api/web/ingest', actor(), {
      resourceId: fetched.payload.data.resourceId,
      targets: ['knowledge']
    });
    const oldFileId = ingested.payload.data.knowledge[0].fileId as string;
    const oldDocumentId = await indexWebFile(oldFileId, currentMarkdown);
    expect(await chunkCountFor(oldDocumentId)).toBeGreaterThan(0);

    currentMarkdown = '# Example Guide\n\nCompletely rewritten with glacier retreat facts.';
    const refreshed = await call('POST', '/api/web/refresh', actor(), { fileId: oldFileId });
    expect(refreshed.res.status).toBe(201);
    const newFileId = refreshed.payload.data.fileId as string;
    expect(newFileId).not.toBe(oldFileId);
    expect(refreshed.payload.data.previousFileId).toBe(oldFileId);

    // Old upload row survives as history with its original bytes hash.
    const oldRow = await env.DB.prepare('SELECT sha256, origin_url AS originUrl FROM agent_uploads WHERE id = ?')
      .bind(oldFileId)
      .first<{ sha256: string; originUrl: string }>();
    const newRow = await env.DB.prepare('SELECT sha256, origin_url AS originUrl FROM agent_uploads WHERE id = ?')
      .bind(newFileId)
      .first<{ sha256: string; originUrl: string }>();
    expect(oldRow).not.toBeNull();
    expect(newRow).not.toBeNull();
    expect(newRow!.sha256).not.toBe(oldRow!.sha256);
    expect(newRow!.originUrl).toBe(oldRow!.originUrl);

    // Old document index untouched; the new row indexes through the real path.
    expect(await chunkCountFor(oldDocumentId)).toBeGreaterThan(0);
    await indexWebFile(newFileId, currentMarkdown);
    const docs = await env.DB.prepare('SELECT file_id AS fileId, status FROM documents WHERE file_id = ? OR file_id = ?')
      .bind(oldFileId, newFileId)
      .all<{ fileId: string; status: string }>();
    expect(docs.results).toHaveLength(2);
    expect(docs.results.every((doc) => doc.status === 'ready')).toBe(true);

    // Both generations stay listed as sources under the same origin.
    const sources = await call('GET', '/api/web/sources', actor());
    expect(sources.payload.data.total).toBe(2);
    expect(new Set(sources.payload.data.files.map((file: any) => file.originUrl))).toEqual(
      new Set(['https://example.com/guide'])
    );
    const oldSource = sources.payload.data.files.find((file: any) => file.fileId === oldFileId);
    expect(oldSource.status).toBe('ready');
    expect(oldSource.chunkCount).toBeGreaterThan(0);
  });

  test('refresh of a deleted/expired origin reports fetch_failed and changes nothing', async () => {
    const fetched = await call('POST', '/api/web/fetch', actor(), { url: 'https://example.com/guide' });
    const ingested = await call('POST', '/api/web/ingest', actor(), {
      resourceId: fetched.payload.data.resourceId,
      targets: ['knowledge']
    });
    const fileId = ingested.payload.data.knowledge[0].fileId as string;
    const before = await uploadCount();
    __setWebFetchForTests((async () =>
      Response.json(
        { success: false, error: { message: 'Origin gone.', code: 'fetch_failed' } },
        { status: 404 }
      )) as typeof fetch);
    const refreshed = await call('POST', '/api/web/refresh', actor(), { fileId });
    expect(refreshed.res.status).toBe(502);
    expect(refreshed.payload.error.code).toBe('fetch_failed');
    expect(await uploadCount()).toBe(before);
    const sources = await call('GET', '/api/web/sources', actor());
    expect(sources.payload.data.total).toBe(before);
    const row = await env.DB.prepare('SELECT id FROM agent_uploads WHERE id = ?').bind(fileId).first();
    expect(row).not.toBeNull();
  });

  test('table refresh preserves the per-table mapping and still resolves via datasets profile', async () => {
    const profileInputs: unknown[] = [];
    __setDatasetFetchForTests((async (_input: RequestInfo | URL, init?: RequestInit) => {
      profileInputs.push(JSON.parse(String((init as { body?: string })?.body ?? '{}')));
      return Response.json({ sources: [{ source_id: 't1', row_count: 2 }] });
    }) as typeof fetch);
    const fetched = await call('POST', '/api/web/fetch', actor(), { url: 'https://example.com/guide' });
    const ingested = await call('POST', '/api/web/ingest', actor(), {
      resourceId: fetched.payload.data.resourceId,
      targets: ['data_prep']
    });
    const oldFileId = ingested.payload.data.tables[0].fileId as string;
    const baseline = await datasetsProfile(oldFileId);
    expect(baseline.res.status).toBe(200);

    currentTables = [{ columns: ['name', 'price'], rows: [['a', '9'], ['b', '8']], row_count: 2 }];
    const refreshed = await call('POST', '/api/web/refresh', actor(), { fileId: oldFileId });
    expect(refreshed.res.status).toBe(201);
    const newFileId = refreshed.payload.data.fileId as string;
    expect(newFileId).not.toBe(oldFileId);
    expect(refreshed.payload.data.previousFileId).toBe(oldFileId);

    // The per-table mapping round-trips: same tableIndex, same sheet columns.
    const newRow = await env.DB.prepare('SELECT kind, mime, schema_json AS schemaJson, storage_key AS storageKey FROM agent_uploads WHERE id = ?')
      .bind(newFileId)
      .first<{ kind: string; mime: string; schemaJson: string; storageKey: string }>();
    expect(newRow?.kind).toBe('table');
    expect(newRow?.mime).toBe('text/csv');
    const schema = JSON.parse(newRow!.schemaJson);
    expect(schema.web.tableIndex).toBe(0);
    expect(schema.sheets[0].columns).toEqual(['name', 'price']);

    // The refreshed CSV resolves through Plan 002 resolveSources (via profile).
    const after = await datasetsProfile(newFileId);
    expect(after.res.status).toBe(200);
    const lastInputs = (profileInputs[profileInputs.length - 1] as any).inputs;
    expect(lastInputs).toHaveLength(1);
    expect(lastInputs[0].key).toBe(newRow!.storageKey);
    expect(lastInputs[0].mime).toBe('text/csv');
    // History still resolves too.
    const history = await datasetsProfile(oldFileId);
    expect(history.res.status).toBe(200);
  });
});

describe('RAG retrieval of scraped prose', () => {
  test('scraped markdown is chunked, embedded, and retrievable via runSearchKnowledge with file attribution', async () => {
    const CANARY = 'glacier-retreat-canary-7c21';
    currentMarkdown =
      `# Glacier Bay\n\nThe ${CANARY} glacier retreated seven miles since 1994.\n\n` +
      `## Wildlife\n\nBears fish for salmon near the ${CANARY} outwash plain.\n`;
    const fetched = await call('POST', '/api/web/fetch', actor(), { url: 'https://example.com/glacier' });
    expect(fetched.payload.data.markdown).toContain(CANARY);
    const ingested = await call('POST', '/api/web/ingest', actor(), {
      resourceId: fetched.payload.data.resourceId,
      targets: ['knowledge']
    });
    const fileId = ingested.payload.data.knowledge[0].fileId as string;
    const documentId = await indexWebFile(fileId, currentMarkdown);

    // Real chunks carry the scraped prose.
    const stored = await env.DB.prepare('SELECT content FROM document_chunks WHERE document_id = ? ORDER BY chunk_index')
      .bind(documentId)
      .all<{ content: string }>();
    expect(stored.results.length).toBeGreaterThan(0);
    expect(stored.results.some((chunk) => chunk.content.includes(CANARY))).toBe(true);

    // Same query path the agent tool uses. bun:sqlite cannot execute the
    // pgvector `<=>` operator, so emulate only the distance ordering over
    // the real rows — scope predicates stay in the emulated SQL.
    const seen: Array<{ sql: string; args: unknown[] }> = [];
    const realDb = makeDb(sqlite);
    const searchDb = {
      prepare(sql: string) {
        if (!sql.includes('<=>')) return realDb.prepare(sql);
        const emulate = (args: unknown[]) => ({
          async all<T>(): Promise<{ results: T[] }> {
            seen.push({ sql, args });
            const rows = sqlite
              .prepare(
                `SELECT c.content, c.heading_path AS headingPath, d.title AS documentTitle,
                        d.file_id AS fileId, d.mime AS mime, 0 AS distance
                   FROM document_chunks c
                   JOIN documents d ON d.id = c.document_id
                   JOIN agent_uploads u ON u.id = d.file_id AND u.org_id = d.org_id
                  WHERE c.org_id IN (?, ?) AND d.user_id = ? AND d.status = ?
                    AND c.embedding IS NOT NULL AND u.is_ephemeral = 0
                  LIMIT ?`
              )
              .all(args[1], args[2], args[3], args[4], args[args.length - 1]);
            return { results: rows as T[] };
          },
          async first<T>(): Promise<T | null> {
            seen.push({ sql, args });
            return null;
          },
          async run(): Promise<{ meta: { changes: number } }> {
            seen.push({ sql, args });
            return { meta: { changes: 0 } };
          }
        });
        return {
          bind(...args: unknown[]) {
            return emulate(args);
          },
          first<T>() {
            return emulate([]).first<T>();
          },
          all<T>() {
            return emulate([]).all<T>();
          },
          run() {
            return emulate([]).run();
          }
        };
      },
      async batch(statements: Array<{ run(): Promise<unknown> }>) {
        return realDb.batch(statements);
      }
    } as unknown as Env['DB'];

    const out = (await runSearchKnowledge(
      { ...env, DB: searchDb },
      actor(),
      { query: 'how far did the glacier retreat' }
    )) as { hits: Array<{ content: string; fileId: string; documentTitle: string }>; announcement: string };
    expect(out.hits.length).toBeGreaterThan(0);
    expect(out.hits.some((hit) => hit.content.includes(CANARY))).toBe(true);
    for (const hit of out.hits) expect(hit.fileId).toBe(fileId);
    expect(out.hits[0]!.documentTitle).toBeTruthy();
    expect(out.announcement).toContain('Found');
    const search = seen.find((entry) => entry.sql.includes('document_chunks'));
    expect(search).toBeTruthy();
    expect(search!.args).toContain('org-1');
    expect(search!.args).toContain('u-owner');
    expect(search!.args).toContain('ready');

    // Another user through the same path sees nothing.
    const other = (await runSearchKnowledge(
      { ...env, DB: searchDb },
      actor('org-1', 'u-teammate'),
      { query: 'glacier retreat' }
    )) as { hits: unknown[] };
    expect(other.hits).toEqual([]);
  });
});

async function sha256HexString(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as unknown as ArrayBuffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function countWebUploads(kind?: string): Promise<number> {
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS count FROM agent_uploads WHERE org_id = ? AND source = 'web_ingest'${kind ? ' AND kind = ?' : ''}`
  )
    .bind(...(kind ? ['org-1', kind] : ['org-1']))
    .first<{ count: number }>();
  return row?.count ?? 0;
}

async function documentsRow(fileId: string): Promise<{ status: string; attempts: number; chunkCount: number } | null> {
  const row = await env.DB.prepare('SELECT status, attempts, chunk_count AS chunkCount FROM documents WHERE file_id = ? AND org_id = ?')
    .bind(fileId, 'org-1')
    .first<{ status: string; attempts: number; chunkCount: number } | null>();
  return row;
}

describe('POST /api/web/ingest idempotency', () => {
  test('identical re-ingest reuses both assets and creates no new rows', async () => {
    const fetched = await call('POST', '/api/web/fetch', actor(), { url: 'https://example.com/guide' });
    const first = await call('POST', '/api/web/ingest', actor(), {
      resourceId: fetched.payload.data.resourceId, targets: ['knowledge', 'data_prep']
    });
    expect(first.res.status).toBe(201);
    expect(first.payload.data.knowledge[0].reused).toBe(false);
    expect(first.payload.data.tables[0].reused).toBe(false);
    const knowledgeId = first.payload.data.knowledge[0].fileId as string;
    const tableId = first.payload.data.tables[0].fileId as string;
    expect(await uploadCount()).toBe(2);
    // Simulate completed indexing so the retry is a pure reuse, not a reprocess.
    const now = new Date().toISOString();
    await env.DB.prepare("INSERT INTO documents (id, org_id, user_id, file_id, title, mime, status, chunk_count, created_at, updated_at) VALUES (?, 'org-1', 'u-owner', ?, 'Example Guide', 'text/markdown', 'ready', 3, ?, ?)")
      .bind(crypto.randomUUID(), knowledgeId, now, now).run();

    const second = await call('POST', '/api/web/ingest', actor(), {
      resourceId: fetched.payload.data.resourceId, targets: ['knowledge', 'data_prep']
    });
    expect(second.res.status).toBe(201);
    expect(second.payload.data.knowledge).toEqual([{ fileId: knowledgeId, name: expect.any(String), reused: true }]);
    expect(second.payload.data.tables).toEqual([{ fileId: tableId, name: expect.any(String), reused: true }]);
    expect(await uploadCount()).toBe(2);
    expect(second.payload.data.warnings.some((w: string) => w.includes('reused'))).toBe(true);
  });

  test('partial success retries only the failed channel', async () => {
    const fetched = await call('POST', '/api/web/fetch', actor(), { url: 'https://example.com/guide' });
    const resourceId = fetched.payload.data.resourceId as string;
    const onlyKnowledge = await call('POST', '/api/web/ingest', actor(), { resourceId, targets: ['knowledge'] });
    expect(onlyKnowledge.payload.data.knowledge).toHaveLength(1);
    expect(await countWebUploads('table')).toBe(0);

    const tablesOnly = await call('POST', '/api/web/ingest', actor(), { resourceId, targets: ['data_prep'] });
    expect(tablesOnly.payload.data.tables).toHaveLength(1);
    expect(tablesOnly.payload.data.tables[0].reused).toBe(false);
    expect(await countWebUploads('document')).toBe(1);

    const both = await call('POST', '/api/web/ingest', actor(), { resourceId, targets: ['knowledge', 'data_prep'] });
    expect(both.payload.data.knowledge[0].reused).toBe(true);
    expect(both.payload.data.tables[0].reused).toBe(true);
    expect(await uploadCount()).toBe(2);
  });

  test('changed content mints a new revision; repeat reuses the revision', async () => {
    const first = await call('POST', '/api/web/fetch', actor(), { url: 'https://example.com/guide' });
    const a = await call('POST', '/api/web/ingest', actor(), {
      resourceId: first.payload.data.resourceId, targets: ['knowledge']
    });
    const fileA = a.payload.data.knowledge[0].fileId as string;

    currentMarkdown = '# Example Guide\n\nHello world — second edition.';
    const second = await call('POST', '/api/web/fetch', actor(), { url: 'https://example.com/guide' });
    const b = await call('POST', '/api/web/ingest', actor(), {
      resourceId: second.payload.data.resourceId, targets: ['knowledge']
    });
    const fileB = b.payload.data.knowledge[0].fileId as string;
    expect(fileB).not.toBe(fileA);
    expect(b.payload.data.knowledge[0].reused).toBe(false);
    expect(await countWebUploads('document')).toBe(2);

    const c = await call('POST', '/api/web/ingest', actor(), {
      resourceId: second.payload.data.resourceId, targets: ['knowledge']
    });
    expect(c.payload.data.knowledge[0].fileId).toBe(fileB);
    expect(c.payload.data.knowledge[0].reused).toBe(true);
    expect(await countWebUploads('document')).toBe(2);
  });

  test('failed document retries on the same row and can reach ready', async () => {
    const fetched = await call('POST', '/api/web/fetch', actor(), { url: 'https://example.com/guide' });
    const ingested = await call('POST', '/api/web/ingest', actor(), {
      resourceId: fetched.payload.data.resourceId, targets: ['knowledge']
    });
    const fileId = ingested.payload.data.knowledge[0].fileId as string;
    // Simulate the observed live failure: parse rejected the markdown.
    const now = new Date().toISOString();
    await env.DB.prepare("INSERT INTO documents (id, org_id, user_id, file_id, title, mime, status, attempts, error, created_at, updated_at) VALUES (?, 'org-1', 'u-owner', ?, 'Example Guide', 'text/markdown', 'failed', 0, 'Connector /files/parse failed (400: Unsupported file type).', ?, ?)")
      .bind(crypto.randomUUID(), fileId, now, now).run();

    withAiConfig();
    const restoreFetch = globalThis.fetch;
    stubAiFetch();
    currentParseText = currentMarkdown;
    try {
      const retry = await call('POST', '/api/web/ingest', actor(), {
        resourceId: fetched.payload.data.resourceId, targets: ['knowledge']
      });
      expect(retry.payload.data.knowledge[0].fileId).toBe(fileId);
      expect(retry.payload.data.knowledge[0].reused).toBe(true);
      expect(retry.payload.data.knowledge[0].reprocessed).toBe(true);
      expect(await countWebUploads('document')).toBe(1);
      let doc = await documentsRow(fileId);
      for (let i = 0; i < 100 && doc?.status !== 'ready'; i++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        doc = await documentsRow(fileId);
      }
      expect(doc?.status).toBe('ready');
      expect(doc!.chunkCount).toBeGreaterThan(0);
    } finally {
      (globalThis as unknown as { fetch: unknown }).fetch = restoreFetch;
    }
  });

  test('concurrent duplicate creates converge on one row', async () => {
    const { createWebUploadFromBytes } = await import('./agent-files');
    const { webIngestDedupKey } = await import('./web-ingestion');
    const bytes = new TextEncoder().encode('# Guide\n\nHello world.');
    const key = await webIngestDedupKey({
      orgId: 'org-1', userId: 'u-owner', kind: 'document',
      originUrl: 'https://example.com/guide', contentSha256: await sha256HexString(bytes)
    });
    expect(typeof key).toBe('string');
    const first = await createWebUploadFromBytes(env, actor(), {
      name: 'Guide.md', mime: 'text/markdown', bytes, originUrl: 'https://example.com/guide', dedupKey: key!
    });
    expect(first.ok).toBe(true);
    // Second identical insert hits the unique constraint and adopts the winner.
    const second = await createWebUploadFromBytes(env, actor(), {
      name: 'Guide.md', mime: 'text/markdown', bytes, originUrl: 'https://example.com/guide', dedupKey: key!
    });
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(second.reused).toBe(true);
      expect(second.data.id).toBe(first.ok ? first.data.id : '');
    }
    expect(await countWebUploads('document')).toBe(1);
  });

  test('different organizations never share assets', async () => {
    const fetched = await call('POST', '/api/web/fetch', actor(), { url: 'https://example.com/guide' });
    const mine = await call('POST', '/api/web/ingest', actor(), {
      resourceId: fetched.payload.data.resourceId, targets: ['knowledge']
    });
    const theirs = await call('POST', '/api/web/ingest', actor('org-2', 'u-other'), {
      resourceId: fetched.payload.data.resourceId, targets: ['knowledge']
    });
    // Cross-org callers cannot see each other's fetch cache.
    expect(theirs.res.status).toBe(404);
    expect(mine.payload.data.knowledge[0].fileId).toBeTruthy();
    expect(await uploadCount()).toBe(1);
  });

  test('legacy duplicates heal to the ready canonical row', async () => {
    const now = new Date().toISOString();
    const rows = [
      { id: 'legacy-failed', doc: { id: 'doc-old', status: 'failed', chunks: 0 } },
      { id: 'legacy-ready', doc: { id: 'doc-new', status: 'ready', chunks: 2 } }
    ];
    for (const row of rows) {
      await env.DB.prepare(
        `INSERT INTO agent_uploads (id, org_id, user_id, name, mime, size_bytes, storage_key, kind, status, schema_json, expires_at, created_at, source, is_ephemeral, sha256, origin_url, visibility)
         VALUES (?, 'org-1', 'u-owner', 'Example Guide (legacy).md', 'text/markdown', 100, ?, 'document', 'ready', NULL, '9999-12-31T00:00:00.000Z', ?, 'web_ingest', 0, ?, 'https://example.com/guide', 'organization')`
      ).bind(row.id, `agent-uploads/org-1/u-owner/${row.id}/guide.md`, now, '0'.repeat(64)).run();
      await env.DB.prepare(
        "INSERT INTO documents (id, org_id, user_id, file_id, title, mime, status, chunk_count, created_at, updated_at) VALUES (?, 'org-1', 'u-owner', ?, 'Example Guide', 'text/markdown', ?, ?, ?, ?)"
      ).bind(row.doc.id, row.id, row.doc.status, row.doc.chunks, now, now).run();
    }
    // Same bytes as the seeded legacy rows.
    currentMarkdown = '# Legacy\n\nSame bytes.';
    const sha = await sha256HexString(new TextEncoder().encode(currentMarkdown));
    await env.DB.prepare("UPDATE agent_uploads SET sha256 = ? WHERE id IN ('legacy-failed', 'legacy-ready')").bind(sha).run();
    const fetched = await call('POST', '/api/web/fetch', actor(), { url: 'https://example.com/guide' });
    const ingested = await call('POST', '/api/web/ingest', actor(), {
      resourceId: fetched.payload.data.resourceId, targets: ['knowledge']
    });
    // Canonical = the ready row; the failed row is linked, not duplicated.
    expect(ingested.payload.data.knowledge[0].fileId).toBe('legacy-ready');
    const link = await env.DB.prepare('SELECT superseded_by AS s FROM agent_uploads WHERE id = ?').bind('legacy-failed').first<{ s: string | null }>();
    expect(link?.s).toBe('legacy-ready');
    const listed = await call('GET', '/api/web/sources', actor());
    const ids = (listed.payload.data.files as Array<{ fileId: string }>).map((f) => f.fileId);
    expect(ids).toContain('legacy-ready');
    expect(ids).not.toContain('legacy-failed');
    // Auditability: the superseded row is still readable by id.
    const { handleKnowledge } = await import('./knowledge');
    const byIdReq = new Request('https://gateway.test/api/knowledge/files/legacy-failed');
    const byIdRes = await handleKnowledge(env, actor(), byIdReq, new URL(byIdReq.url));
    expect(byIdRes.status).toBe(200);
  });

  test('superseded tables are hidden from sources and unavailable to data prep', async () => {
    const fetched = await call('POST', '/api/web/fetch', actor(), { url: 'https://example.com/guide' });
    const ingested = await call('POST', '/api/web/ingest', actor(), {
      resourceId: fetched.payload.data.resourceId, targets: ['data_prep']
    });
    const fileId = ingested.payload.data.tables[0].fileId as string;
    await env.DB.prepare("UPDATE agent_uploads SET superseded_by = 'canonical-x' WHERE id = ?").bind(fileId).run();
    const listed = await call('GET', '/api/web/sources', actor());
    expect((listed.payload.data.files as unknown[])).toHaveLength(0);
    const profile = await call('POST', '/api/datasets/profile', actor(), {
      sources: [{ id: 't1', kind: 'upload', fileId }]
    });
    expect(profile.res.status).toBe(404);
  });

  test('superseded documents stay out of the knowledge files list but remain readable by id', async () => {
    const fetched = await call('POST', '/api/web/fetch', actor(), { url: 'https://example.com/guide' });
    const ingested = await call('POST', '/api/web/ingest', actor(), {
      resourceId: fetched.payload.data.resourceId, targets: ['knowledge']
    });
    const fileId = ingested.payload.data.knowledge[0].fileId as string;
    await env.DB.prepare("UPDATE agent_uploads SET superseded_by = 'canonical-y' WHERE id = ?").bind(fileId).run();
    const { handleKnowledge } = await import('./knowledge');
    const listReq = new Request('https://gateway.test/api/knowledge/files?kind=document');
    const listedRes = await handleKnowledge(env, actor(), listReq, new URL(listReq.url));
    const listed = { res: listedRes, payload: (await listedRes.json()) as any };
    expect((listed.payload.data.files as Array<{ fileId: string }>).some((f) => f.fileId === fileId)).toBe(false);
    const byIdReq = new Request(`https://gateway.test/api/knowledge/files/${fileId}`);
    const byIdRes = await handleKnowledge(env, actor(), byIdReq, new URL(byIdReq.url));
    expect(byIdRes.status).toBe(200);
  });
});

describe('normalizeWebOriginUrl', () => {
  test('preserves business params while normalising noise', async () => {
    const { normalizeWebOriginUrl } = await import('./web-ingestion');
    expect(normalizeWebOriginUrl('https://www.whtdsc.com/transaction/detail?id=2117531100713275394&columnType=TRANSACTION_INFORMATION'))
      .toBe('https://www.whtdsc.com/transaction/detail?columnType=TRANSACTION_INFORMATION&id=2117531100713275394');
    expect(normalizeWebOriginUrl('https://example.com/guide?utm_source=x&id=1#frag')).toBe('https://example.com/guide?id=1');
    expect(normalizeWebOriginUrl('HTTP://Example.COM:80/a?b=2&a=1')).toBe('http://example.com/a?a=1&b=2');
    expect(normalizeWebOriginUrl('not a url')).toBeNull();
    expect(normalizeWebOriginUrl('ftp://example.com/x')).toBeNull();
    expect(normalizeWebOriginUrl('')).toBeNull();
  });
});
