// Tests for the Data Explorer query/intellisense entry points' handling of the
// "no visible data source" denial. Batch B: the access-denied error must
// surface as a 403 with the specific reason, and the `queries` asset created
// before connection resolution must be closed out as failed (not left
// `running`) when the connection can never be reached.

import { Database } from 'bun:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';

import { upsertResourcePermission } from '../permissions';
import type { Env, Identity } from '../types';

// Other suites (dashboard / dashboard-variables) replace the connector module
// process-globally via mock.module. The handlers under test call
// getDefaultConnection internally, so `./query` must be loaded after the plain
// specifier has been re-registered to a real, un-mocked connector instance
// (same query-busted pattern as metrics.param-binding.e2e.test.ts).
const realConnector = await import('../connectors/connector.ts?query-test-real');
mock.module('../connectors/connector', () => ({ ...realConnector }));
const { executeExplorerQuery, explorerIntellisense } = await import('./query');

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

async function seedProject(opts: { orgId: string; projectId: string; createdBy: string }): Promise<void> {
  // No-op: `projects` table dropped by migrations/0055_workspace_flattening.sql.
  void opts;
}

async function seedMember(opts: { projectId: string; userId: string; role: 'admin' | 'member' | 'viewer' }): Promise<void> {
  // No-op: `project_members` table dropped by migrations/0055_workspace_flattening.sql.
  void opts;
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

function makeJsonRequest(body: unknown, method = 'POST'): Request {
  return new Request('https://gateway/api/test', {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

describe('Explorer query paths — no visible data source', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
    await seedDataConnection({ id: 'dc-1', orgId: 'org-1', projectId: 'p-1', scope: 'org', createdBy: 'u-owner' });
    // Batch 5 retired `project` scope (docs/chainlake-permission-model.md
    // §3.1/§7), so an org-scoped connection is now visible to every org
    // member — u-stranger would see dc-1 via the org rule and the access-
    // denied branch would never fire. We narrow dc-1 to personal-scope
    // (owned by u-owner) so u-stranger is correctly hidden from it. The
    // tests assert the 403 + failure-close behavior; the seed above is the
    // visibility setup that makes the test meaningful.
    await env.DB.prepare(
      "UPDATE resource_permissions SET scope = 'personal', owner_user_id = 'u-owner' WHERE resource_type = 'data_source' AND resource_id = 'dc-1'"
    ).run();
  });

  test('executeExplorerQuery returns 403 with the reason and closes the queries asset as failed', async () => {
    const queryId = 'q-explorer-1';
    const res = await executeExplorerQuery(
      env,
      makeIdentity({ sub: 'u-stranger' }),
      makeJsonRequest({ query: 'SELECT 1', queryId, projectId: 'p-1' })
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as { success: boolean; error: { message: string } };
    expect(body.error.message).toBe(realConnector.DATA_SOURCE_ACCESS_DENIED_MESSAGE);

    // The query asset created before connection resolution is marked failed,
    // not left stuck `running`.
    const stored = await env.DB.prepare('SELECT status, error_message AS e FROM queries WHERE id = ?')
      .bind(queryId)
      .first<{ status: string; e: string | null }>();
    expect(stored?.status).toBe('failed');
    expect(stored?.e).toBe(realConnector.DATA_SOURCE_ACCESS_DENIED_MESSAGE);
  });

  test('explorerIntellisense returns 403 with the reason when the actor cannot see any data source', async () => {
    const res = await explorerIntellisense(
      env,
      makeIdentity({ sub: 'u-stranger' }),
      new Request('https://gateway/api/explorer/intellisense?projectId=p-1'),
      new URL('https://gateway/api/explorer/intellisense?projectId=p-1')
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as { success: boolean; error: { message: string } };
    expect(body.error.message).toBe(realConnector.DATA_SOURCE_ACCESS_DENIED_MESSAGE);
  });
});
