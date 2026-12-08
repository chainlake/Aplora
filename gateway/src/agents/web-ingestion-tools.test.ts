// Plan 009: agent-tool contract for web ingestion (schemas, categories,
// bounded model results, audit hygiene). Drives runAgentTool/createAgentTools
// directly so the assertions pin what the model actually sees.

import { Database } from 'bun:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import {
  __setDocumentAutoIndexForTests,
  __setFileDigestAutoEnqueueForTests,
  __setS3ClientForTests
} from '../api/agent-files';
import { __clearWebFetchCacheForTests, __setWebFetchForTests } from '../api/web-ingestion';
import type { Env, Identity } from '../types';

const MIGRATIONS_DIR = join(import.meta.dir, '..', '..', 'migrations');

const { runAgentTool, createAgentTools } = await import('./tools');

function buildD1(sqlite: Database) {
  function makeBound(sql: string, args: unknown[]) {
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
    async batch(statements: Array<{ run(): Promise<unknown> }>) {
      const results = [];
      for (const stmt of statements) results.push(await stmt.run());
      return results;
    },
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) { return makeBound(sql, args); },
        first<T>() { return makeBound(sql, []).first<T>(); },
        all<T>() { return makeBound(sql, []).all<T>(); },
        run() { return makeBound(sql, []).run(); }
      };
    }
  } as unknown as D1Database;
}

function applyMigrations(sqlite: Database): void {
  const files = readdirSync(MIGRATIONS_DIR).filter((name) => name.endsWith('.sql')).sort();
  for (const file of files) sqlite.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
  sqlite.exec('CREATE UNIQUE INDEX IF NOT EXISTS uq_agent_uploads_org_slug ON agent_uploads (org_id, table_slug) WHERE table_slug IS NOT NULL');
}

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
      throw new Error(`unexpected S3 command: ${name}`);
    }
  };
}

const CANARY = 'canary-scraped-content-9f31';
let bigMarkdown = `# Guide\n\n${CANARY}\n\n${'lorem ipsum dolor sit amet '.repeat(2000)}`;

function connectorPayload(url: string, warnings: string[] = [], pagesFailed = 0) {
  return {
    url,
    final_url: url,
    title: 'Guide',
    fetch_mode: 'static',
    markdown: bigMarkdown,
    tables: [{ columns: ['name', 'price'], rows: [['a', '1'], ['b', '2']], row_count: 2 }],
    links: Array.from({ length: 25 }, (_, i) => `https://example.com/p${i}`),
    warnings,
    pages_fetched: 2,
    pages_failed: pagesFailed
  };
}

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

const observer = { onToolStart() {}, onToolComplete() {} };

let sqlite: Database;
let env: Env;
let realFetch: typeof fetch;

beforeEach(() => {
  sqlite = new Database(':memory:');
  applyMigrations(sqlite);
  env = {
    DB: buildD1(sqlite),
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
  bigMarkdown = `# Guide\n\n${CANARY}\n\n${'lorem ipsum dolor sit amet '.repeat(2000)}`;
  __setWebFetchForTests((async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String((init as any)?.body ?? '{}'));
    return Response.json(connectorPayload(body.url ?? 'https://example.com/guide', ['partial failure on page 2'], 1));
  }) as typeof fetch);
  realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input).includes('/files/parse')) {
      return Response.json({ kind: 'table', columns: ['name', 'price'], row_count: 2, preview_rows: [['a', '1'], ['b', '2']] });
    }
    throw new Error(`unexpected global fetch: ${String(input)}`);
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  __setWebFetchForTests(undefined);
  __setS3ClientForTests(undefined);
  __setDocumentAutoIndexForTests(true);
  __setFileDigestAutoEnqueueForTests(true);
  __clearWebFetchCacheForTests();
  sqlite.close();
});

function tools() {
  return createAgentTools(env, makeIdentity(), observer, { sessionId: 'sess-1' });
}

describe('web-ingestion tool schemas', () => {
  test('scrape/crawl reject buckets, keys, credentials, and object URIs', async () => {
    const byName = new Map(tools().map((tool) => [tool.name, tool]));
    const scrape = byName.get('scrape_url')!;
    for (const url of [
      's3://bucket/key',
      'minio://host/key.parquet',
      'file:///etc/passwd',
      'https://user:pass@example.com/',
      'not-a-url',
      ''
    ]) {
      expect(scrape.schema.safeParse({ url }).success).toBe(false);
    }
    expect(scrape.schema.safeParse({ url: 'https://example.com/guide' }).success).toBe(true);
    const crawl = byName.get('crawl_website')!;
    expect(crawl.schema.safeParse({ url: 's3://bucket/key' }).success).toBe(false);
    expect(crawl.schema.safeParse({ url: 'https://example.com/', maxPages: 21 }).success).toBe(false);
    expect(crawl.schema.safeParse({ url: 'https://example.com/', maxDepth: 3 }).success).toBe(false);
    // No storage/credential/object-URI fields exist anywhere in the schemas.
    for (const name of ['scrape_url', 'crawl_website', 'ingest_web_resource', 'list_web_sources', 'refresh_web_source', 'get_web_ingestion_status']) {
      const shape = (byName.get(name)!.schema as any).shape ?? {};
      for (const key of Object.keys(shape)) {
        expect(key).not.toMatch(/bucket|key|credential|secret|token|objectUri|storage/i);
      }
    }
  });

  test('categories keep mutating web work substantive and reads navigation', () => {
    const byName = new Map(tools().map((tool) => [tool.name, tool]));
    expect(byName.get('scrape_url')!.category).toBe('substantive');
    expect(byName.get('crawl_website')!.category).toBe('substantive');
    expect(byName.get('ingest_web_resource')!.category).toBe('substantive');
    expect(byName.get('refresh_web_source')!.category).toBe('substantive');
    expect(byName.get('list_web_sources')!.category).toBe('navigation');
    expect(byName.get('get_web_ingestion_status')!.category).toBe('navigation');
  });
});

describe('web-ingestion tool execution', () => {
  test('scrape_url bounds markdown/tables/links and never returns raw HTML', async () => {
    const result = (await runAgentTool(env, makeIdentity(), undefined, 'scrape_url', {
      url: 'https://example.com/guide'
    })) as Record<string, any>;
    expect(typeof result.resourceId).toBe('string');
    expect((result.markdown as string).length).toBeLessThanOrEqual(8000);
    expect(result.markdownTruncated).toBe(true);
    expect(result.tables).toHaveLength(1);
    expect(result.tables[0].rowCount).toBe(2);
    expect(result.links.count).toBe(25);
    expect(result.links.sample).toHaveLength(10);
    expect(result.pagesFetched).toBe(2);
    // Per-page failure accounting surfaces.
    expect(result.pagesFailed).toBe(1);
    expect(result.warnings).toEqual(['partial failure on page 2']);
    expect(JSON.stringify(result).toLowerCase()).not.toContain('<html');
  });

  test('crawl_website enforces caps and reports states', async () => {
    const over = (await runAgentTool(env, makeIdentity(), undefined, 'crawl_website', {
      url: 'https://example.com/',
      maxPages: 21
    })) as Record<string, any>;
    expect(typeof over.error).toBe('string');
    const ok = (await runAgentTool(env, makeIdentity(), undefined, 'crawl_website', {
      url: 'https://example.com/',
      maxPages: 5,
      maxDepth: 1
    })) as Record<string, any>;
    expect(typeof ok.resourceId).toBe('string');
    expect(ok.pagesFetched).toBe(2);
  });

  test('list → refresh → status round-trip carries only listed IDs', async () => {
    const scraped = (await runAgentTool(env, makeIdentity(), undefined, 'scrape_url', {
      url: 'https://example.com/guide'
    })) as Record<string, any>;
    // Ingest happens through the handler layer (tools are inspect-first);
    // simulate the explicit-intent persist, then drive the remaining tools.
    const { handleWebIngestion } = await import('../api/web-ingestion');
    const ingestReq = new Request('https://gateway.test/api/web/ingest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resourceId: scraped.resourceId, targets: ['knowledge'] })
    });
    const ingested = (await (await handleWebIngestion(env, makeIdentity(), ingestReq, new URL(ingestReq.url))).json()) as any;
    const fileId = ingested.data.knowledge[0].fileId;

    const listed = (await runAgentTool(env, makeIdentity(), undefined, 'list_web_sources', {})) as Record<string, any>;
    expect(listed.files.map((f: any) => f.fileId)).toContain(fileId);

    const refreshed = (await runAgentTool(env, makeIdentity(), undefined, 'refresh_web_source', { fileId })) as Record<string, any>;
    expect(refreshed.fileId).toBe(fileId);
    expect(refreshed.refreshed).toBe(false);

    const status = (await runAgentTool(env, makeIdentity(), undefined, 'get_web_ingestion_status', {})) as Record<string, any>;
    expect(status.total).toBe(1);
    expect(status.byKind).toEqual({ document: 1 });

    // Unknown IDs error instead of touching anything.
    const bogus = (await runAgentTool(env, makeIdentity(), undefined, 'refresh_web_source', { fileId: 'nope' })) as Record<string, any>;
    expect(typeof bogus.error).toBe('string');
  });

  test('scraped content never lands in audit summaries', async () => {
    const byName = new Map(tools().map((tool) => [tool.name, tool]));
    const result = (await byName.get('scrape_url')!.execute({ url: 'https://example.com/guide' })) as Record<string, any>;
    expect(typeof result.resourceId).toBe('string');
    const row = await env.DB.prepare('SELECT input_params_json, output_summary FROM tool_calls WHERE tool_name = ? ORDER BY created_at DESC LIMIT 1')
      .bind('scrape_url')
      .first<{ input_params_json: string; output_summary: string }>();
    expect(row).not.toBeNull();
    expect(row!.input_params_json).toContain('https://example.com/guide');
    expect(row!.output_summary).toContain(result.resourceId);
    // The full markdown (canary) and table rows are audit-invisible.
    expect(row!.output_summary).not.toContain(CANARY);
    expect(row!.output_summary).not.toContain('lorem ipsum');
  });
});

describe('ingest_web_resource agent tool', () => {
  test('tool is registered, substantive, and validates inputs at the schema boundary', () => {
    const byName = new Map(tools().map((tool) => [tool.name, tool]));
    const ingest = byName.get('ingest_web_resource');
    expect(ingest).toBeTruthy();
    expect(ingest!.category).toBe('substantive');
    expect(ingest!.description).toContain('resourceId');
    const schema = ingest!.schema as any;
    expect(schema.safeParse({ resourceId: 'r-1', targets: ['knowledge'] }).success).toBe(true);
    expect(schema.safeParse({ resourceId: 'r-1', targets: ['knowledge', 'data_prep'] }).success).toBe(true);
    expect(schema.safeParse({ resourceId: '', targets: ['knowledge'] }).success).toBe(false);
    expect(schema.safeParse({ targets: ['knowledge'] }).success).toBe(false);
    expect(schema.safeParse({ resourceId: 'r-1', targets: [] }).success).toBe(false);
    expect(schema.safeParse({ resourceId: 'r-1', targets: ['warehouse'] }).success).toBe(false);
    expect(schema.safeParse({ resourceId: 'r-1', targets: ['knowledge', 'knowledge'] }).success).toBe(false);
    // No storage/credential/object-URI fields in the schema.
    for (const key of Object.keys(schema.shape ?? {})) {
      expect(key).not.toMatch(/bucket|key|credential|secret|token|objectUri|storage/i);
    }
    expect(keyOf(schema)).not.toContain('fetch');
    function keyOf(s: any): string[] { return Object.keys(s.shape ?? {}); }
  });

  test('knowledge ingest persists a document upload (DB row + MinIO object)', async () => {
    const s3 = makeS3Stub();
    __setS3ClientForTests(s3);
    const scraped = (await runAgentTool(env, makeIdentity(), undefined, 'scrape_url', {
      url: 'https://example.com/guide'
    })) as Record<string, any>;
    // Fetched but not yet persisted: sources must be empty.
    const before = (await runAgentTool(env, makeIdentity(), undefined, 'list_web_sources', {})) as Record<string, any>;
    expect(before.total).toBe(0);

    const result = (await runAgentTool(env, makeIdentity(), undefined, 'ingest_web_resource', {
      resourceId: scraped.resourceId, targets: ['knowledge']
    })) as Record<string, any>;
    expect(result.error).toBeUndefined();
    expect(result.status).toBe('success');
    expect(result.targets).toEqual(['knowledge']);
    expect(result.knowledge).toHaveLength(1);
    expect(typeof result.knowledge[0].fileId).toBe('string');
    expect(result.perTarget.knowledge).toEqual({ persisted: 1, status: 'success' });

    const fileId = result.knowledge[0].fileId as string;
    const row = await env.DB.prepare("SELECT kind, source, origin_url, is_ephemeral, sha256, storage_key FROM agent_uploads WHERE id = ?")
      .bind(fileId)
      .first<{ kind: string; source: string; origin_url: string; is_ephemeral: number; sha256: string; storage_key: string }>();
    expect(row?.kind).toBe('document');
    expect(row?.source).toBe('web_ingest');
    expect(row?.origin_url).toBe('https://example.com/guide');
    expect(row?.is_ephemeral).toBe(0);
    expect(row?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(s3.objects.has(`chainlake-agent-files/${row!.storage_key}`)).toBe(true);

    const listed = (await runAgentTool(env, makeIdentity(), undefined, 'list_web_sources', {})) as Record<string, any>;
    expect(listed.files.map((f: any) => f.fileId)).toContain(fileId);
    // Persisted but not yet indexed (auto-index disabled in tests): the tool
    // must surface pending, never claim indexed.
    expect(listed.files.find((f: any) => f.fileId === fileId).status).toBe('pending');
  });

  test('data_prep ingest persists a table visible to list_data_prep_sources', async () => {
    const scraped = (await runAgentTool(env, makeIdentity(), undefined, 'scrape_url', {
      url: 'https://example.com/guide'
    })) as Record<string, any>;
    const result = (await runAgentTool(env, makeIdentity(), undefined, 'ingest_web_resource', {
      resourceId: scraped.resourceId, targets: ['data_prep']
    })) as Record<string, any>;
    expect(result.error).toBeUndefined();
    expect(result.status).toBe('success');
    expect(result.tables).toHaveLength(1);
    const fileId = result.tables[0].fileId as string;
    const row = await env.DB.prepare('SELECT kind, mime, source, origin_url, schema_json FROM agent_uploads WHERE id = ?')
      .bind(fileId)
      .first<{ kind: string; mime: string; source: string; origin_url: string; schema_json: string }>();
    expect(row?.kind).toBe('table');
    expect(row?.mime).toBe('text/csv');
    expect(row?.source).toBe('web_ingest');
    expect(JSON.parse(row!.schema_json).sheets[0].columns).toEqual(['name', 'price']);
    const prep = (await runAgentTool(env, makeIdentity(), undefined, 'list_data_prep_sources', {})) as Record<string, any>;
    expect((prep.uploads as Array<any>).map((f) => f.fileId)).toContain(fileId);
  });

  test('both targets from one resource keep shared provenance', async () => {
    const scraped = (await runAgentTool(env, makeIdentity(), undefined, 'scrape_url', {
      url: 'https://example.com/guide'
    })) as Record<string, any>;
    const result = (await runAgentTool(env, makeIdentity(), undefined, 'ingest_web_resource', {
      resourceId: scraped.resourceId, targets: ['knowledge', 'data_prep']
    })) as Record<string, any>;
    expect(result.status).toBe('success');
    expect(result.knowledge).toHaveLength(1);
    expect(result.tables).toHaveLength(1);
    const origins = await env.DB.prepare("SELECT DISTINCT origin_url AS o FROM agent_uploads WHERE source = 'web_ingest'").all<{ o: string }>();
    expect(origins.results.map((r) => r.o)).toEqual(['https://example.com/guide']);
  });

  test('invalid, expired, and cross-org resourceIds fail without side effects', async () => {
    const scraped = (await runAgentTool(env, makeIdentity(), undefined, 'scrape_url', {
      url: 'https://example.com/guide'
    })) as Record<string, any>;
    const bad = (await runAgentTool(env, makeIdentity(), undefined, 'ingest_web_resource', {
      resourceId: 'nope', targets: ['knowledge']
    })) as Record<string, any>;
    expect(typeof bad.error).toBe('string');

    __clearWebFetchCacheForTests();
    const stale = (await runAgentTool(env, makeIdentity(), undefined, 'ingest_web_resource', {
      resourceId: scraped.resourceId, targets: ['knowledge']
    })) as Record<string, any>;
    expect(typeof stale.error).toBe('string');

    const scrapedAgain = (await runAgentTool(env, makeIdentity(), undefined, 'scrape_url', {
      url: 'https://example.com/guide'
    })) as Record<string, any>;
    const crossOrg = (await runAgentTool(env, makeIdentity({ orgId: 'org-2', sub: 'u-other' }), undefined, 'ingest_web_resource', {
      resourceId: scrapedAgain.resourceId, targets: ['knowledge']
    })) as Record<string, any>;
    expect(typeof crossOrg.error).toBe('string');

    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM agent_uploads WHERE source = 'web_ingest'").first<{ n: number }>();
    expect(count?.n).toBe(0);
  });

  test('missing table fails data_prep; mixed targets report partial, never success', async () => {
    __setWebFetchForTests((async () => Response.json({
      url: 'https://example.com/prose', final_url: 'https://example.com/prose', title: 'Prose',
      fetch_mode: 'static', markdown: '# Prose only', tables: [], links: [], warnings: [],
      pages_fetched: 1, pages_failed: 0
    })) as typeof fetch);
    const scraped = (await runAgentTool(env, makeIdentity(), undefined, 'scrape_url', {
      url: 'https://example.com/prose'
    })) as Record<string, any>;

    const tablesOnly = (await runAgentTool(env, makeIdentity(), undefined, 'ingest_web_resource', {
      resourceId: scraped.resourceId, targets: ['data_prep']
    })) as Record<string, any>;
    expect(typeof tablesOnly.error).toBe('string');
    expect(tablesOnly.error).toContain('data_prep');

    const both = (await runAgentTool(env, makeIdentity(), undefined, 'ingest_web_resource', {
      resourceId: scraped.resourceId, targets: ['knowledge', 'data_prep']
    })) as Record<string, any>;
    expect(both.error).toBeUndefined();
    expect(both.status).toBe('partial');
    expect(both.perTarget.knowledge.status).toBe('success');
    expect(both.perTarget.data_prep.status).toBe('failed');
    expect(typeof both.note).toBe('string');
  });
});

describe('ingest_web_resource idempotency (agent tool)', () => {
  test('repeat ingest reuses both assets without new rows', async () => {
    const scraped = (await runAgentTool(env, makeIdentity(), undefined, 'scrape_url', {
      url: 'https://example.com/guide'
    })) as Record<string, any>;
    const first = (await runAgentTool(env, makeIdentity(), undefined, 'ingest_web_resource', {
      resourceId: scraped.resourceId, targets: ['knowledge', 'data_prep']
    })) as Record<string, any>;
    expect(first.status).toBe('success');
    expect(first.knowledge).toHaveLength(1);
    expect(first.tables).toHaveLength(1);
    expect(first.knowledge[0].reused).toBe(false);
    expect(first.tables[0].reused).toBe(false);

    const second = (await runAgentTool(env, makeIdentity(), undefined, 'ingest_web_resource', {
      resourceId: scraped.resourceId, targets: ['knowledge', 'data_prep']
    })) as Record<string, any>;
    expect(second.status).toBe('success');
    expect(second.knowledge[0].fileId).toBe(first.knowledge[0].fileId);
    expect(second.tables[0].fileId).toBe(first.tables[0].fileId);
    expect(second.knowledge[0].reused).toBe(true);
    expect(second.tables[0].reused).toBe(true);

    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM agent_uploads WHERE source = 'web_ingest'").first<{ n: number }>();
    expect(count?.n).toBe(2);
  });
});

describe('agent tool chain end-to-end (mocked)', () => {
  test('scrape → ingest → list → refresh → status carries only IDs; audit stays free of scraped content', async () => {
    const leak = /(s3:\/\/|minio:\/\/|storage_key|bucket|secret|credential|access_key|<html)/i;
    const byName = new Map(tools().map((tool) => [tool.name, tool]));

    const scraped = (await byName.get('scrape_url')!.execute({
      url: 'https://example.com/guide'
    })) as Record<string, any>;
    expect(typeof scraped.resourceId).toBe('string');
    expect(JSON.stringify(scraped)).not.toMatch(leak);

    // Ingest is handler-mediated here to keep this chain test focused on
    // ID-carrying and audit hygiene (ingest_web_resource wraps the same
    // handler and is covered by its own describe block); use the same
    // in-process bridge the tools use.
    const { handleWebIngestion } = await import('../api/web-ingestion');
    const ingestReq = new Request('https://gateway.test/api/web/ingest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resourceId: scraped.resourceId, targets: ['knowledge', 'data_prep'] })
    });
    const ingested = (await (await handleWebIngestion(env, makeIdentity(), ingestReq, new URL(ingestReq.url))).json()) as any;
    const fileId = ingested.data.knowledge[0].fileId as string;
    expect(typeof fileId).toBe('string');
    expect(ingested.data.tables).toHaveLength(1);

    const listed = (await byName.get('list_web_sources')!.execute({})) as Record<string, any>;
    expect(listed.files.map((file: any) => file.fileId)).toContain(fileId);
    expect(JSON.stringify(listed)).not.toMatch(leak);

    const refreshed = (await byName.get('refresh_web_source')!.execute({ fileId })) as Record<string, any>;
    expect(refreshed.fileId).toBe(fileId);
    expect(refreshed.refreshed).toBe(false);
    expect(JSON.stringify(refreshed)).not.toMatch(leak);

    const status = (await byName.get('get_web_ingestion_status')!.execute({})) as Record<string, any>;
    expect(status.total).toBe(2);
    expect(status.byKind).toEqual({ document: 1, table: 1 });
    expect(JSON.stringify(status)).not.toMatch(leak);

    // Unknown IDs error without touching anything.
    const bogus = (await byName.get('refresh_web_source')!.execute({ fileId: 'nope' })) as Record<string, any>;
    expect(typeof bogus.error).toBe('string');

    // Every audit row in the chain carries IDs but no scraped content,
    // storage coordinates, or credentials.
    const rows = await env.DB.prepare(
      "SELECT tool_name AS name, input_params_json AS input, output_summary AS output FROM tool_calls WHERE tool_name IN ('scrape_url', 'list_web_sources', 'refresh_web_source', 'get_web_ingestion_status') ORDER BY created_at"
    ).all<{ name: string; input: string; output: string }>();
    expect(rows.results.map((row) => row.name).sort()).toEqual(
      ['get_web_ingestion_status', 'list_web_sources', 'refresh_web_source', 'refresh_web_source', 'scrape_url']
    );
    for (const row of rows.results) {
      expect(`${row.input} ${row.output}`).not.toContain(CANARY);
      expect(`${row.input} ${row.output}`).not.toContain('lorem ipsum');
      expect(`${row.input} ${row.output}`).not.toMatch(leak);
    }
    const combined = rows.results.map((row) => `${row.input}${row.output}`).join(' ');
    expect(combined).toContain(scraped.resourceId);
    expect(combined).toContain(fileId);
  });
});
