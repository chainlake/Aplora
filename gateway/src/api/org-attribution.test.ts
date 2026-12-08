import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Env, Identity } from '../types';
import { billingOrgId, checkQuotaExceeded } from './org-billing';
import { persistModelUsage } from '../agents/service';
import { createQueryAsset } from '../assets';

// Regression: metering and quota must attribute to the REAL workspace org
// (`organizationId`), never the personal `user:<sub>` namespace that
// `ctx.orgId` carries for thread/dashboard visibility. Before the fix,
// usage landed under `user:*` (billing/usage/logs always showed 0 for the
// workspace) while the quota gate summed the personal partition against
// free-plan defaults.

const MIGRATIONS_DIR = join(import.meta.dir, '..', '..', 'migrations');

function makeDb(sqlite: Database): Env['DB'] {
  function prepare(sql: string) {
    function bound(args: unknown[]) {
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
      bind(...args: unknown[]) { return bound(args); },
      first<T>() { return bound([]).first<T>(); },
      all<T>() { return bound([]).all<T>(); },
      run() { return bound([]).run(); }
    };
  }
  return {
    prepare,
    async batch(statements: Array<{ run(): Promise<unknown> }>) {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      return results;
    }
  } as unknown as Env['DB'];
}

function applyMigrations(sqlite: Database): void {
  const files = readdirSync(MIGRATIONS_DIR).filter((file) => file.endsWith('.sql')).sort();
  for (const file of files) sqlite.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
}

function identity(): Identity {
  return {
    sub: 'user-a',
    orgId: 'user:user-a',
    organizationId: 'org-a',
    organizationRole: 'org:member',
    organizations: [{ id: 'org-a', role: 'org:member' }],
    platformRole: 'user',
    exp: 4_102_444_800
  };
}

describe('metering org attribution', () => {
  let sqlite: Database;
  let env: Env;

  beforeEach(() => {
    sqlite = new Database(':memory:');
    applyMigrations(sqlite);
    env = { DB: makeDb(sqlite) } as Env;
  });

  afterEach(() => {
    sqlite.close();
  });

  async function seedInvocation(orgId: string, total: number): Promise<void> {
    await env.DB.prepare(
      `INSERT INTO agent_model_invocations (id, org_id, session_id, provider, model_id, input_tokens, output_tokens, total_tokens, status, duration_ms, created_at)
       VALUES (?, ?, 'sess-1', 'test', 'model-x', 0, 0, ?, 'ok', 1, ?)`
    ).bind(crypto.randomUUID(), orgId, total, new Date().toISOString()).run();
  }

  test('quota gate sums the real org partition, not the personal namespace', async () => {
    // 600k tokens under the personal namespace must NOT trip the org gate...
    await seedInvocation('user:user-a', 600_000);
    const clear = await checkQuotaExceeded(env, billingOrgId(identity()), 'tokens');
    expect(clear).toBeNull();

    // ...while 600k under the real org trips the free 500k allowance.
    await seedInvocation('org-a', 600_000);
    const blocked = await checkQuotaExceeded(env, billingOrgId(identity()), 'tokens');
    expect(blocked?.status).toBe(402);
    const payload = (await blocked!.json()) as { error: { code: string; meter: string } };
    expect(payload.error).toMatchObject({ code: 'quota_exceeded', meter: 'tokens' });
  });

  test('persistModelUsage records invocations under the real org', async () => {
    await persistModelUsage(env, identity(), {
      sessionId: 'sess-1',
      provider: 'test',
      modelId: 'model-x',
      usages: [{ inputTokens: 10, outputTokens: 5, totalTokens: 15 }]
    });
    const row = await env.DB.prepare('SELECT org_id AS orgId FROM agent_model_invocations LIMIT 1')
      .first<{ orgId: string }>();
    expect(row?.orgId).toBe('org-a');
  });

  test('createQueryAsset records queries under the real org', async () => {
    await createQueryAsset(env, identity(), { sql: 'SELECT 1', source: 'data_explorer' });
    const row = await env.DB.prepare('SELECT org_id AS orgId FROM queries LIMIT 1')
      .first<{ orgId: string }>();
    expect(row?.orgId).toBe('org-a');
  });
});
