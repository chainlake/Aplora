// Tests for semantic search over indexed chunks (searchKnowledge +
// runSearchKnowledge in agents/attachment-docs.ts). The ranking operator
// (`<=>`) is pgvector-only, so these run against a stub DB that captures
// the SQL/binds and returns canned rows — bun:sqlite cannot execute the
// query. Vector math itself is not re-tested here (pgvector owns it); what
// matters is scope filtering, mapping, rerank behavior, and dispatch.

import { afterEach, describe, expect, test } from 'bun:test';

import { hasIndexedDocuments, runSearchKnowledge, searchKnowledge } from './attachment-docs';
import type { Env, Identity } from '../types';

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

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

function vector(dim = 1024, hot = 0): number[] {
  const v = new Array<number>(dim).fill(0);
  v[hot] = 1;
  return v;
}

/** fetch stub: embedding -> fixed vectors; rerank -> configurable scores. */
function stubAi(opts: { rerankScores?: number[] | 'fail' } = {}) {
  (globalThis as unknown as { fetch: unknown }).fetch = (async (url: unknown, init: unknown) => {
    const target = String(url);
    if (target.includes('bge-m3')) {
      const body = JSON.parse(String((init as { body: string }).body)) as { text: string[] };
      return new Response(
        JSON.stringify({
          success: true,
          result: { shape: [body.text.length, 1024], data: body.text.map(() => vector()) }
        }),
        { status: 200 }
      );
    }
    if (target.includes('bge-reranker-base')) {
      if (opts.rerankScores === 'fail') return new Response('overloaded', { status: 503 });
      const scores = opts.rerankScores ?? [0.9, 0.1];
      return new Response(
        JSON.stringify({ success: true, result: { response: scores.map((score) => ({ score })) } }),
        { status: 200 }
      );
    }
    throw new Error(`unexpected AI call: ${target}`);
  }) as unknown as typeof fetch;
}

interface CannedRow {
  content: string;
  headingPath: string | null;
  documentTitle: string;
  fileId: string;
  distance: number;
}

/** Minimal DB stub: records SQL/binds, returns canned search rows. */
function stubDb(rows: CannedRow[]) {
  const seen: Array<{ sql: string; args: unknown[] }> = [];
  const db = {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            async all<T>(): Promise<{ results: T[] }> {
              seen.push({ sql, args });
              return { results: rows as unknown as T[] };
            },
            async first<T>(): Promise<T | null> {
              seen.push({ sql, args });
              return (rows[0] ?? null) as unknown as T | null;
            },
            async run() {
              seen.push({ sql, args });
              return { meta: { changes: 1 } };
            }
          };
        }
      };
    }
  };
  return { db, seen };
}

function testEnv(db: unknown): Env {
  return {
    DB: db,
    AI_GATEWAY_ACCOUNT_ID: 'acct-123',
    WORKERS_AI_TOKEN: 'workers-token'
  } as unknown as Env;
}

const ROWS: CannedRow[] = [
  { content: 'raw events kept 7 days', headingPath: 'Retention', documentTitle: 'guide.pdf', fileId: 'f1', distance: 0.8 },
  { content: 'enriched kept 90 days', headingPath: 'Retention', documentTitle: 'guide.pdf', fileId: 'f1', distance: 0.2 }
];

describe('searchKnowledge', () => {
  test('scopes to caller org+user, ready docs, embedded rows; maps hits', async () => {
    stubAi();
    const { db, seen } = stubDb(ROWS);
    const { hits } = await searchKnowledge(testEnv(db), makeIdentity(), { query: 'retention?' });
    const search = seen.find((s) => s.sql.includes('document_chunks'));
    expect(search).toBeTruthy();
    expect(search!.sql).toContain('c.embedding IS NOT NULL');
    expect(search!.sql).toContain("d.status = ?");
    expect(search!.args).toContain('org-1');
    expect(search!.args).toContain('u-owner');
    expect(search!.args).toContain('ready');
    expect(hits).toHaveLength(2);
    // Reranked: stub scores [0.9, 0.1] keep vector order here.
    expect(hits[0]!.content).toBe('raw events kept 7 days');
    expect(hits[0]!.reranked).toBe(true);
    expect(hits[0]!.documentTitle).toBe('guide.pdf');
  });

  test('rerank reorders by reranker score, not vector order', async () => {
    stubAi({ rerankScores: [0.05, 0.95] });
    const { db } = stubDb(ROWS);
    const { hits } = await searchKnowledge(testEnv(db), makeIdentity(), { query: 'retention?' });
    expect(hits[0]!.content).toBe('enriched kept 90 days');
    expect(hits[0]!.score).toBeCloseTo(0.95);
  });

  test('rerank failure keeps vector order', async () => {
    stubAi({ rerankScores: 'fail' });
    const { db } = stubDb(ROWS);
    const { hits } = await searchKnowledge(testEnv(db), makeIdentity(), { query: 'retention?' });
    expect(hits.map((h) => h.content)).toEqual(['raw events kept 7 days', 'enriched kept 90 days']);
    expect(hits.every((h) => !h.reranked)).toBe(true);
  });

  test('rerank:false skips the reranker call', async () => {
    let rerankCalls = 0;
    (globalThis as unknown as { fetch: unknown }).fetch = (async (url: unknown, init: unknown) => {
      const target = String(url);
      if (target.includes('bge-reranker-base')) {
        rerankCalls += 1;
        return new Response('{}', { status: 200 });
      }
      const body = JSON.parse(String((init as { body: string }).body)) as { text: string[] };
      return new Response(
        JSON.stringify({ success: true, result: { data: body.text.map(() => vector()) } }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;
    const { db } = stubDb(ROWS);
    const { hits } = await searchKnowledge(testEnv(db), makeIdentity(), { query: 'q', rerank: false });
    expect(rerankCalls).toBe(0);
    expect(hits).toHaveLength(2);
  });

  test('documentId narrows the search', async () => {
    stubAi();
    const { db, seen } = stubDb([ROWS[0]!]);
    const { hits } = await searchKnowledge(testEnv(db), makeIdentity(), { query: 'q', documentId: 'doc-9' });
    const search = seen.find((s) => s.sql.includes('document_chunks'));
    expect(search!.sql).toContain('c.document_id = ?');
    expect(search!.args).toContain('doc-9');
    expect(hits).toHaveLength(1);
  });

  test('empty query throws', async () => {
    const { db } = stubDb([]);
    await expect(searchKnowledge(testEnv(db), makeIdentity(), { query: '  ' })).rejects.toThrow('query is required');
  });

  test('topK clamps to 1..10', async () => {
    stubAi();
    const many: CannedRow[] = Array.from({ length: 12 }, (_, i) => ({
      content: `passage ${i}`,
      headingPath: null,
      documentTitle: 'g.pdf',
      fileId: 'f1',
      distance: 0.5
    }));
    const { db } = stubDb(many);
    const { hits } = await searchKnowledge(testEnv(db), makeIdentity(), { query: 'q', topK: 99 });
    expect(hits.length).toBeLessThanOrEqual(10);
  });
});

describe('runSearchKnowledge', () => {
  test('empty hits carry the indexing guidance', async () => {
    stubAi();
    const { db } = stubDb([]);
    const out = (await runSearchKnowledge(testEnv(db), makeIdentity(), { query: 'nothing matches' })) as {
      hits: unknown[];
      announcement: string;
    };
    expect(out.hits).toEqual([]);
    expect(out.announcement).toContain('No indexed passages matched');
  });

  test('hits carry a cite-titles announcement', async () => {
    stubAi();
    const { db } = stubDb(ROWS);
    const out = (await runSearchKnowledge(testEnv(db), makeIdentity(), { query: 'retention' })) as {
      hits: Array<{ content: string }>;
      announcement: string;
    };
    expect(out.hits).toHaveLength(2);
    expect(out.announcement).toContain('Found 2 relevant passages');
  });
});

describe('hasIndexedDocuments', () => {
  test('true when a row exists, false otherwise', async () => {
    const { hasIndexedDocuments } = await import('./attachment-docs');
    const { db } = stubDb([{ content: 'x', headingPath: null, documentTitle: 'd', fileId: 'f', distance: 0.1 }]);
    expect(await hasIndexedDocuments(testEnv(db), makeIdentity())).toBe(true);
    const empty = stubDb([]);
    expect(await hasIndexedDocuments(testEnv(empty.db), makeIdentity())).toBe(false);
  });
});

describe('personal-scope uploads', () => {
  test('searchKnowledge binds both the workspace org and the personal org', async () => {
    stubAi();
    const { db, seen } = stubDb(ROWS);
    await searchKnowledge(testEnv(db), makeIdentity(), { query: 'retention?' });
    const search = seen.find((s) => s.sql.includes('document_chunks'));
    expect(search!.sql).toContain('c.org_id IN (?, ?)');
    expect(search!.args).toContain('org-1');
    expect(search!.args).toContain('user:u-owner');
  });

  test('hasIndexedDocuments checks both org scopes', async () => {
    stubAi();
    const { db, seen } = stubDb([]);
    await hasIndexedDocuments(testEnv(db), makeIdentity());
    const probe = seen.find((s) => s.sql.includes('document_chunks'));
    expect(probe!.sql).toContain('c.org_id IN (?, ?)');
    expect(probe!.args).toContain('org-1');
    expect(probe!.args).toContain('user:u-owner');
  });
});
