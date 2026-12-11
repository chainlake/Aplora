// Tests for POST/PATCH /api/ai-catalog/providers.
//
// Platform-tier upstream credentials live in the gateway proxy config
// (agentgateway / former LiteLLM). The Console connect form still submits an
// inline apiKey, so the API must accept it rather than failing the save, but
// it must never persist the value in the app database.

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

beforeEach(() => {
  sqlite = new Database(':memory:');
  sqlite.exec(
    'CREATE TABLE ai_providers (id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, provider_type TEXT NOT NULL, base_url TEXT, credential_alias TEXT, cloudflare_provider_id TEXT, is_active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)'
  );
  sqlite.exec(
    'CREATE TABLE ai_native_provider_catalog (id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, is_active INTEGER NOT NULL DEFAULT 1, sort_order INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)'
  );
  sqlite
    .prepare(
      'INSERT INTO ai_native_provider_catalog (id, name, slug, is_active, sort_order, created_at, updated_at) VALUES (?, ?, ?, 1, 10, ?, ?)'
    )
    .run('native-opencode', 'OpenCode', 'opencode', '2026-10-10T00:00:00Z', '2026-10-10T00:00:00Z');
  env = { DB: buildD1(sqlite) } as unknown as Env;
});

afterEach(() => {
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

function providerRequest(method: string, body: unknown, id?: string) {
  const path = id ? `/api/ai-catalog/providers/${id}` : '/api/ai-catalog/providers';
  return {
    req: new Request(`https://gateway${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }),
    path
  };
}

describe('platform provider connect with inline apiKey', () => {
  test('creates the provider and does not persist the key', async () => {
    const { req, path } = providerRequest('POST', {
      name: 'OpenCode Go',
      slug: 'opencode',
      providerType: 'native',
      credentialAlias: 'default',
      apiKey: 'sk-opencode-go-secret'
    });
    const res = await handleAiCatalog(env, adminCtx(), req, path);
    expect(res.status).toBe(201);

    const row = sqlite.prepare('SELECT name, slug, credential_alias FROM ai_providers').get() as {
      name: string;
      slug: string;
      credential_alias: string;
    };
    expect(row).toEqual({ name: 'OpenCode', slug: 'opencode', credential_alias: 'default' });

    // Nothing anywhere in the row may contain the submitted secret.
    const dump = JSON.stringify(sqlite.prepare('SELECT * FROM ai_providers').all());
    expect(dump).not.toContain('sk-opencode-go-secret');
  });

  test('accepts an apiKey on PATCH (edit dialog) without failing', async () => {
    sqlite
      .prepare(
        'INSERT INTO ai_providers (id, name, slug, provider_type, credential_alias, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run(
        'prov-1',
        'OpenCode',
        'opencode',
        'native',
        'default',
        '2026-10-10T00:00:00Z',
        '2026-10-10T00:00:00Z'
      );

    const { req, path } = providerRequest(
      'PATCH',
      { name: 'OpenCode Go', apiKey: 'sk-rotated-secret' },
      'prov-1'
    );
    const res = await handleAiCatalog(env, adminCtx(), req, path);
    expect(res.status).toBe(200);

    const row = sqlite.prepare('SELECT name FROM ai_providers WHERE id = ?').get('prov-1') as {
      name: string;
    };
    expect(row.name).toBe('OpenCode Go');
  });

  test('still rejects the retired Cloudflare credential-sync flag', async () => {
    const { req, path } = providerRequest('POST', {
      name: 'OpenCode Go',
      slug: 'opencode',
      providerType: 'native',
      syncCredential: true
    });
    const res = await handleAiCatalog(env, adminCtx(), req, path);
    expect(res.status).toBe(400);
    const payload = (await res.json()) as { error: { message: string } };
    expect(payload.error.message).toContain('agentgateway');
  });
});
