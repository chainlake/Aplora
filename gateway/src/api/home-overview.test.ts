// Tests for the home-overview entry point's graceful degradation when the
// actor has no visible data source. Batch B: the tables-cataloged sub-block
// must degrade to 0 without failing the whole overview response.

import { Database } from 'bun:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';

import { upsertResourcePermission } from '../permissions';
import type { Env, Identity } from '../types';

// Other suites (dashboard / dashboard-variables) replace the connector module
// process-globally via mock.module. `handleHomeOverview` calls
// getDefaultConnection internally, so `./home-overview` must be loaded after
// the plain specifier has been re-registered to a real, un-mocked connector
// instance (same query-busted pattern as metrics.param-binding.e2e.test.ts).
const realConnector = await import('../connectors/connector.ts?home-overview-test-real');
mock.module('../connectors/connector', () => ({ ...realConnector }));
const { handleHomeOverview } = await import('./home-overview');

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

describe('Home overview — no visible data source degrades gracefully', () => {

  test('returns 200 with tables_cataloged 0 when the org-level connection is invisible to the actor', async () => {
    // Org-level connection personal to u-other: visible to no one else, so
    // getDefaultConnection throws the access-denied error for u-owner.
    await seedDataConnection({ id: 'dc-org', orgId: 'org-1', projectId: null, scope: 'personal', createdBy: 'u-other' });

    const res = await handleHomeOverview(env, makeIdentity({ sub: 'u-owner' }));
    expect(res.status).toBe(200);
    const data = (await res.json()).data as {
      security_audit: { tables_cataloged: number; data_sources_connected: number };
      platform_overview: { active_projects: number };
    };
    // The affected sub-block degrades instead of failing the whole page.
    expect(data.security_audit.tables_cataloged).toBe(0);
    expect(data.security_audit.data_sources_connected).toBe(1);
    expect(data.platform_overview.active_projects).toBe(0);
  });
});
