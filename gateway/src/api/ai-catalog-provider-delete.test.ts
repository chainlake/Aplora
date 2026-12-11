// Tests for DELETE /api/ai-settings/catalog/providers/:id with and
// without ?cascade=true.
//
// Deleting a provider with underlying models 409s by default (the
// caller must clear them first). With cascade=true the endpoint removes
// the provider models AND any shared entries snapshotting them, then
// the provider itself -- the frontend delete-confirm dialog offers
// exactly this after listing the counts.

import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { handleAiCatalog } from './ai-catalog';
import type { Env, Identity } from '../types';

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
let originalFetch: typeof fetch | undefined;

beforeEach(() => {
  sqlite = new Database(':memory:');
  sqlite.exec(
    'CREATE TABLE ai_providers (id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, provider_type TEXT NOT NULL, base_url TEXT, credential_alias TEXT, cloudflare_provider_id TEXT, is_active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)'
  );
  sqlite.exec(
    'CREATE TABLE ai_provider_models (id TEXT PRIMARY KEY, provider_id TEXT NOT NULL, name TEXT NOT NULL, model TEXT NOT NULL, parameters_json TEXT, is_active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(provider_id, model))'
  );
  sqlite.exec(
    'CREATE TABLE ai_shared_models (id TEXT PRIMARY KEY, name TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, is_default INTEGER NOT NULL DEFAULT 0, created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, provider_alias TEXT, provider_model_id TEXT, UNIQUE(provider, model))'
  );
  sqlite
    .prepare(
      'INSERT INTO ai_providers (id, name, slug, provider_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
    .run(
      'prov-1',
      'DeepSeek',
      'deepseek',
      'native',
      '2026-10-10T00:00:00Z',
      '2026-10-10T00:00:00Z'
    );
  sqlite
    .prepare(
      'INSERT INTO ai_provider_models (id, provider_id, name, model, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
    .run(
      'pm-1',
      'prov-1',
      'Deepseek Flash',
      'deepseek-chat',
      '2026-10-10T00:00:00Z',
      '2026-10-10T00:00:00Z'
    );
  sqlite
    .prepare(
      'INSERT INTO ai_shared_models (id, name, provider, model, enabled, is_default, created_by, created_at, updated_at, provider_model_id) VALUES (?, ?, ?, ?, 1, 0, ?, ?, ?, ?)'
    )
    .run(
      'sm-1',
      'Deepseek Flash Official',
      'deepseek',
      'deepseek-chat',
      'u-admin',
      '2026-10-10T00:00:00Z',
      '2026-10-10T00:00:00Z',
      'pm-1'
    );
  env = { DB: buildD1(sqlite) } as unknown as Env;
  // The delete path lists Cloudflare-side credentials first; point it at
  // a mock origin returning zero credentials.
  (env as Record<string, unknown>).AI_GATEWAY_ACCOUNT_ID = 'acct-test';
  (env as Record<string, unknown>).AI_GATEWAY_ID = 'gw-test';
  (env as Record<string, unknown>).AI_GATEWAY_MANAGEMENT_TOKEN = 'token-test';
  originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({ success: true, result: [] })) as typeof fetch;
});

afterEach(() => {
  if (originalFetch) globalThis.fetch = originalFetch;
  originalFetch = undefined;
  sqlite.close();
});

function adminCtx(): Identity {
  return {
    sub: 'u-admin',
    orgId: 'org-1',
    organizationId: 'org-1',
    organizationRole: 'org:admin',
    platformRole: 'user'
  } as unknown as Identity;
}

function deleteRequest(cascade: boolean): { req: Request; path: string } {
  const url = `https://gateway/api/ai-catalog/providers/prov-1${cascade ? '?cascade=true' : ''}`;
  return { req: new Request(url, { method: 'DELETE' }), path: '/api/ai-catalog/providers/prov-1' };
}

function counts() {
  const providers = (
    sqlite.prepare('SELECT COUNT(*) AS n FROM ai_providers').get() as { n: number }
  ).n;
  const models = (
    sqlite.prepare('SELECT COUNT(*) AS n FROM ai_provider_models').get() as { n: number }
  ).n;
  const shared = (
    sqlite.prepare('SELECT COUNT(*) AS n FROM ai_shared_models').get() as { n: number }
  ).n;
  return { providers, models, shared };
}

describe('provider DELETE cascade', () => {
  test('without the flag, refuses while models remain and deletes nothing', async () => {
    const { req, path } = deleteRequest(false);
    const res = await handleAiCatalog(env, adminCtx(), req, path);
    expect(res.status).toBe(409);
    expect(counts()).toEqual({ providers: 1, models: 1, shared: 1 });
  });

  test('with cascade=true, removes shared entries, provider models, and the provider', async () => {
    const { req, path } = deleteRequest(true);
    const res = await handleAiCatalog(env, adminCtx(), req, path);
    expect(res.status).toBe(200);
    expect(counts()).toEqual({ providers: 0, models: 0, shared: 0 });
  });
});
