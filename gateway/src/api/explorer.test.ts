// Tests for the Data Explorer entry point's handling of the "no visible data
// source" denial. Batch B: the access-denied error thrown by
// getDefaultConnection must surface as a 403 with the specific reason (not a
// generic 502 from the global catch-all), and must stay distinguishable from
// the "no data source configured" case.

import { Database } from 'bun:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';

import { upsertResourcePermission } from '../permissions';
import type { Env, Identity } from '../types';

// Other suites (dashboard / dashboard-variables) replace the connector module
// process-globally via mock.module. `handleExplorer` calls getDefaultConnection
// internally, so `./explorer` must be loaded after the plain specifier has been
// re-registered to a real, un-mocked connector instance (same query-busted
// pattern as metrics.param-binding.e2e.test.ts).
const realConnector = await import('../connectors/connector.ts?explorer-test-real');
mock.module('../connectors/connector', () => ({ ...realConnector }));
const { handleExplorer } = await import('./explorer');

const MIGRATIONS_DIR = join(import.meta.dir, '..', '..', 'migrations');

function buildD1(sqlite: Database) {
  function prepare(sql: string) {
    function makeBound(args: unknown[]) {
      return {
        async first<T>(): Promise<T | null> {
          return (sqlite.prepare(sql).get(...(args as never[])) ?? null) as T | null;
        },
        async all<T>(): Promise<{ results: T[] }> {
          return { results: sqlite.prepare(sql).all(...(args as never[])) as T[] };
        },
        async run(): Promise<{ meta: { changes: number } }> {
          return { meta: { changes: sqlite.prepare(sql).run(...(args as never[])).changes } };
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
  return { async batch(): Promise<void> {}, prepare } as unknown as D1Database;
}

function applyMigrations(sqlite: Database): void {
  const files = readdirSync(MIGRATIONS_DIR).filter((name) => name.endsWith('.sql')).sort();
  for (const file of files) {
    const sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf-8');
    sqlite.transaction(() => sqlite.exec(sql))();
  }
}

let sqlite: Database;
let env: Env;

beforeEach(() => {
  sqlite = new Database(':memory:');
  applyMigrations(sqlite);
  env = { DB: buildD1(sqlite) } as Env;
});

afterEach(() => {
  sqlite.close();
});

async function seedProject(_opts: { orgId: string; projectId: string; createdBy: string }): Promise<void> {
  // Batch 5 (migration 0055): `projects` is dropped. No-op so existing call
  // sites still compile.
}

async function seedMember(_opts: { projectId: string; userId: string; role: 'admin' | 'member' | 'viewer' }): Promise<void> {
  // Batch 5 (migration 0055): `project_members` is dropped. No-op so existing
  // call sites still compile.
}

async function seedDataConnection(opts: { id: string; orgId: string; projectId: string | null; scope: 'personal' | 'org' | 'platform'; createdBy: string }): Promise<void> {
  const now = new Date().toISOString();
  await env.DB.prepare(
    'INSERT INTO data_connections (id, org_id, name, db_type, config_json, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  )
    .bind(opts.id, opts.orgId, 'DB', 'clickhouse', '{}', opts.createdBy, now, now)
    .run();
  await upsertResourcePermission(env, {
    resourceType: 'data_source',
    resourceId: opts.id,
    orgId: opts.orgId,
    ownerUserId: opts.createdBy,
    scope: opts.scope
  });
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

describe('Data Explorer — no visible data source', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
    // Batch 5 retired `project` scope (docs/chainlake-permission-model.md
    // §3.1/§7) -- the old seed used scope 'org' and relied on the
    // project-membership rule to hide dc-1 from u-stranger, but the
    // project-membership rule is gone and an org-scoped dc-1 is now
    // visible to every member of the org. Personal-scope (owned by
    // u-owner) is the closest valid equivalent: u-stranger (in org-1
    // but not the owner, and not in shared_with_users) cannot see it,
    // which is the exact "no visible data source" state the next two
    // tests assert.
    await seedDataConnection({ id: 'dc-1', orgId: 'org-1', projectId: 'p-1', scope: 'personal', createdBy: 'u-owner' });
  });

  test('returns 403 with the specific reason when the actor cannot see any data source', async () => {
    // u-stranger is in the org but not a member of p-1, so the project-scoped
    // dc-1 is invisible and there is no org-level fallback.
    //
    // Batch 5 retired `project` scope (docs/chainlake-permission-model.md
    // §3.1/§7) -- the dc-1 in the beforeEach is now personal-scope owned by
    // u-owner, which u-stranger cannot see. The actual call site below also
    // needs all five args to handleExplorer's current signature (env, ctx,
    // request, path, url) -- pre-Batch-5 the test only passed four and got
    // away with it because the function then had no `request` parameter; the
    // mfa-enforcement change in 7092d37 added it but didn't touch this file.
    const path = '/api/explorer/databases';
    const url = new URL('https://gateway/api/explorer/databases?projectId=p-1');
    const res = await handleExplorer(
      env,
      makeIdentity({ sub: 'u-stranger' }),
      new Request(url),
      path,
      url
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as { success: boolean; error: { message: string } };
    expect(body.success).toBe(false);
    expect(body.error.message).toBe(realConnector.DATA_SOURCE_ACCESS_DENIED_MESSAGE);
  });

  test('the "not configured" case is a graceful empty result, not an error', async () => {
    // An org with no connections at all must NOT be reported as an access
    // denial — and it is a normal state, so it returns an empty tree flagged
    // with noDataSource instead of throwing a 502.
    // Same arg-order fix as the previous test (handleExplorer gained a
    // `request` param in 7092d37, this file's call sites never caught up).
    const path = '/api/explorer/databases';
    const url = new URL('https://gateway/api/explorer/databases');
    const res = await handleExplorer(
      env,
      makeIdentity({ sub: 'u-empty', orgId: 'org-empty', organizationId: 'org-empty' }),
      new Request(url),
      path,
      url
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; data: unknown[]; noDataSource?: boolean };
    expect(body.success).toBe(true);
    expect(body.data).toEqual([]);
    expect(body.noDataSource).toBe(true);
  });
});
