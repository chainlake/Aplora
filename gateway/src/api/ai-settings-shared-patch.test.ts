// Tests for PATCH /api/ai-settings/shared-models/:id accepting `model`
// (routing-key propagation when a provider-model id is edited).
//
// Background: shared rows snapshot the provider model string at promote
// time and the agent runtime reads that snapshot. Editing the id in the
// provider dialog must propagate here or the expanded list strands on
// the stale string. UNIQUE(provider, model) still applies.

import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { handleAiSettings } from './ai-settings';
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
    'CREATE TABLE ai_shared_models (id TEXT PRIMARY KEY, name TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, is_default INTEGER NOT NULL DEFAULT 0, created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, provider_alias TEXT, provider_model_id TEXT, UNIQUE(provider, model))'
  );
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

function seedShared(id: string, provider: string, model: string, name: string) {
  sqlite
    .prepare(
      'INSERT INTO ai_shared_models (id, name, provider, model, enabled, is_default, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 0, ?, ?, ?)'
    )
    .run(id, name, provider, model, 'u-admin', '2026-10-10T00:00:00Z', '2026-10-10T00:00:00Z');
}

function patchRequest(id: string, body: unknown): { req: Request; path: string } {
  return {
    req: new Request('https://gateway/api/ai-settings/shared-models/x', {
      method: 'PATCH',
      body: JSON.stringify(body)
    }),
    path: `/api/ai-settings/shared-models/${id}`
  };
}

describe('shared model PATCH model routing key', () => {
  test('updates the model string, leaving name/enabled/default intact', async () => {
    seedShared('sm-1', 'deepseek', 'deepseek-chat', 'Deepseek Flash');
    const { req, path } = patchRequest('sm-1', { model: 'deepseek-reasoner' });
    const res = await handleAiSettings(env, adminCtx(), req, path);
    expect(res.status).toBe(200);
    const row = sqlite.prepare('SELECT * FROM ai_shared_models WHERE id = ?').get('sm-1') as {
      model: string;
      name: string;
      enabled: number;
    };
    expect(row.model).toBe('deepseek-reasoner');
    expect(row.name).toBe('Deepseek Flash');
    expect(row.enabled).toBe(1);
  });

  test('colliding with another shared row 409s instead of merging', async () => {
    seedShared('sm-1', 'deepseek', 'deepseek-chat', 'A');
    seedShared('sm-2', 'deepseek', 'deepseek-reasoner', 'B');
    const { req, path } = patchRequest('sm-2', { model: 'deepseek-chat' });
    const res = await handleAiSettings(env, adminCtx(), req, path);
    expect(res.status).toBe(409);
    const payload = (await res.json()) as { error?: { message?: string } };
    expect(payload.error?.message).toMatch(/already registered/);
  });

  test('rejects non-org-admin callers', async () => {
    seedShared('sm-1', 'deepseek', 'deepseek-chat', 'A');
    const { req, path } = patchRequest('sm-1', { model: 'deepseek-reasoner' });
    let thrown: unknown = null;
    try {
      await handleAiSettings(
        env,
        { sub: 'u-member', platformRole: 'user' } as unknown as Identity,
        req,
        path
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown instanceof Error ? thrown.message : '').toMatch(/administrator access required/);
  });
});
