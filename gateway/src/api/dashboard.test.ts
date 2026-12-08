// Integration tests for the Dashboard permission-model integration (Batch 4,
// updated for Batch 5's removal of `project` scope -- docs §3.1/§7).
// Uses bun:sqlite as a D1 stand-in (same harness as data-connections /
// saved-queries tests).
//
// Coverage:
//   - POST /api/dashboards defaults scope to 'personal' regardless of
//     project context, and writes a matching resource_permissions row.
//   - GET /api/dashboards filters via canView: an org member sees an
//     org-scoped dashboard regardless of which project it's filed under.
//   - A non-org-admin requesting org-wide visibility is created at personal
//     scope and an auto promotion request is fired (no is_public=1 row leaks).
//   - Org Admin approving the request updates resource_permissions.scope to
//     'org' AND flips dashboards.is_public to 1 (via the scope-change hook).
//   - Demoting back to personal flips is_public back to 0.
//   - A user can view an org dashboard's snapshot while NOT being able to
//     refresh a chart whose underlying data source they cannot see (403).
//   - A user with canView on the data source can refresh successfully.
//   - shared_with_users lets a non-member see the dashboard.
//   - Backfilled personal / org dashboards keep their owner / org visibility.

import { Database } from 'bun:sqlite';
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { handleDashboard, handleDashboardSharedWith, listDashboards } from './dashboard';
import { ensureDashboardHookRegistered } from './dashboard-permission-hook';
import {
  handleDashboardVariableCreate,
  handleDashboardVariableApply,
  handleChartBindingsUpdate
} from './dashboard-variables';
import { __resetScopeChangeHooksForTesting } from '../permissions';
import {
  approvePromotionRequest,
  canView,
  getResourcePermission,
  upsertResourcePermission
} from '../permissions';
import type { Env, Identity } from '../types';
import type { ResourcePermission } from '../permissions/types';

const MIGRATIONS_DIR = join(import.meta.dir, '..', '..', 'migrations');

// Mock the connector so the refresh success path does not hit the network.
// The permission-gated refresh failures (403) never reach queryConnector.
// Metric execution resolves the MODEL's own connection (getConnectionById),
// so both resolvers return the test connection here.
let queryConnectorSpy = mock(() => Promise.resolve({ data: [], meta: [], rows: 0, stats: {} }));
mock.module('../connectors/connector', () => ({
  getDefaultConnection: async () => ({ id: 'test-conn-id', db_type: 'clickhouse', config: {} }),
  getConnectionById: async () => ({ id: 'test-conn-id', db_type: 'clickhouse', config: {} }),
  queryConnector: queryConnectorSpy
}));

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
      // Execute each bound statement in order so `env.DB.batch([...])` (used
      // by the dashboard handlers) actually persists rows in the mock.
      const results: unknown[] = [];
      for (const stmt of statements as Array<{ run: () => Promise<unknown> }>) {
        results.push(await stmt.run());
      }
      return results;
    },
    prepare
  } as unknown as D1Database;
}

function applyMigrations(sqlite: Database): void {
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith('.sql'))
    .sort();
  for (const file of files) {
    const sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf-8');
    sqlite.transaction(() => {
      sqlite.exec(sql);
    })();
  }
}

let sqlite: Database;
let env: Env;

beforeEach(() => {
  sqlite = new Database(':memory:');
  applyMigrations(sqlite);
  env = { DB: buildD1(sqlite) } as Env;
  __resetScopeChangeHooksForTesting();
  ensureDashboardHookRegistered();
  queryConnectorSpy.mockClear();
});

afterEach(() => {
  __resetScopeChangeHooksForTesting();
  sqlite.close();
});

afterAll(() => {
  __resetScopeChangeHooksForTesting();
});

async function seedProject(_opts: { orgId: string; projectId: string; createdBy: string }): Promise<void> {
  // Batch 5 (migration 0055): `projects` is dropped. No-op so existing call
  // sites still compile; identity determines the org now.
}

async function seedMember(_opts: { projectId: string; userId: string; role: 'admin' | 'member' | 'viewer' }): Promise<void> {
  // Batch 5 (migration 0055): `project_members` is dropped. No-op so existing
  // call sites still compile; org membership is the only boundary now.
}

async function seedDataSource(opts: { orgId: string; projectId: string | null; scope: 'personal' | 'org'; ownerUserId?: string }): Promise<string> {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const owner = opts.ownerUserId ?? 'u-owner';
  await env.DB.prepare(
    'INSERT INTO data_connections (id, org_id, name, db_type, config_json, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  )
    .bind(id, opts.orgId, `DS ${opts.scope}`, 'clickhouse', '{}', owner, now, now)
    .run();
  await upsertResourcePermission(env, {
    resourceType: 'data_source',
    resourceId: id,
    orgId: opts.orgId,
    ownerUserId: owner,
    scope: opts.scope
  });
  return id;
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

function makeChartSpec(sourceSql = 'SELECT 1'): Record<string, unknown> {
  return {
    chartType: 'bar',
    xAxis: 'x',
    yAxis: 'y',
    sourceSql
  };
}

function makeCreateBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: 'My Dashboard',
    chart: makeChartSpec(),
    ...overrides
  };
}

async function createDashboardWith(ctx: Identity, overrides: Record<string, unknown> = {}): Promise<{ id: string; chartId: string; scope?: string }> {
  const response = await handleDashboard(env, ctx, makeJsonRequest(makeCreateBody(overrides)), new URL('https://gateway/api/dashboards'));
  expect(response.status).toBe(201);
  const payload = (await response.json()) as { data: { id: string; chartId: string; scope?: string } };
  return payload.data;
}

describe('POST /api/dashboards — default scope + permission row', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
  });

  test('create is org-scoped with personal scope and no project key', async () => {
    // Cleanup Batch 4: no `projectId` anywhere. Filing no longer implies
    // sharing (Batch 5 retired `project` scope, docs §3.1/§7).
    const ctx = makeIdentity({ sub: 'u-owner' });
    const { id } = await createDashboardWith(ctx);
    const rp = await getResourcePermission(env, 'dashboard', id);
    expect(rp?.scope).toBe('personal');
    expect(rp?.ownerUserId).toBe('u-owner');
    // is_public stays 0 for a personal dashboard.
    const row = await env.DB.prepare('SELECT is_public AS isPublic FROM dashboards WHERE id = ?').bind(id).first<{ isPublic: number }>();
    expect(row?.isPublic).toBe(0);
  });

  test('create falls back to personal scope', async () => {
    const ctx = makeIdentity({ sub: 'u-owner' });
    const { id } = await createDashboardWith(ctx);
    const rp = await getResourcePermission(env, 'dashboard', id);
    expect(rp?.scope).toBe('personal');
  });

  test('non-org-admin requesting org-wide visibility is created at personal scope + fires a promotion request, with no is_public leak', async () => {
    const ctx = makeIdentity({ sub: 'u-owner' });
    const { id } = await createDashboardWith(ctx, { isPublic: true });

    const rp = await getResourcePermission(env, 'dashboard', id);
    expect(rp?.scope).toBe('personal'); // NOT org
    const row = await env.DB.prepare('SELECT is_public AS isPublic FROM dashboards WHERE id = ?').bind(id).first<{ isPublic: number }>();
    expect(row?.isPublic).toBe(0); // NOT leaked to 1

    // A promotion request should exist in the queue.
    const pending = await env.DB.prepare(
      "SELECT id, requested_scope AS requestedScope FROM scope_promotion_requests WHERE resource_type = 'dashboard' AND resource_id = ? AND status = 'pending'"
    ).bind(id).first<{ id: string; requestedScope: string }>();
    expect(pending).not.toBeNull();
    expect(pending?.requestedScope).toBe('org');
  });

  test('org admin requesting org-wide visibility creates at org scope', async () => {
    await seedMember({ projectId: 'p-1', userId: 'u-admin', role: 'member' });
    const ctx = makeIdentity({ sub: 'u-admin', organizationRole: 'org:admin' });
    const { id, scope } = await createDashboardWith(ctx, { isPublic: true });
    expect(scope).toBe('org');
    const rp = await getResourcePermission(env, 'dashboard', id);
    expect(rp?.scope).toBe('org');
    const row = await env.DB.prepare('SELECT is_public AS isPublic FROM dashboards WHERE id = ?').bind(id).first<{ isPublic: number }>();
    expect(row?.isPublic).toBe(1);
  });

  test('a foreign-org projectId is ignored: the dashboard lands in the caller\'s own org', async () => {
    // Workspace flattening (Batch 1): there is no cross-org creation
    // vector anymore -- identity determines the org, and `projectId` is
    // ignored. An `org:member` of org-2 passing org-1's project id gets a
    // dashboard in org-2, not a 404 and not a row in org-1.
    const ctx = makeIdentity({ sub: 'u-foreign', orgId: 'org-2', organizationId: 'org-2', organizationRole: 'org:member' });
    const response = await handleDashboard(env, ctx, makeJsonRequest(makeCreateBody()), new URL('https://gateway/api/dashboards'));
    expect(response.status).toBe(201);
    const payload = (await response.json()) as { data: { id: string } };
    const row = await env.DB.prepare('SELECT org_id AS orgId FROM dashboards WHERE id = ?')
      .bind(payload.data.id)
      .first<{ orgId: string }>();
    expect(row?.orgId).toBe('org-2');
  });

  test('member can still create a dashboard in the project (regression)', async () => {
    await seedMember({ projectId: 'p-1', userId: 'u-member', role: 'member' });
    const ctx = makeIdentity({ sub: 'u-member' });
    const response = await handleDashboard(env, ctx, makeJsonRequest(makeCreateBody()), new URL('https://gateway/api/dashboards'));
    expect(response.status).toBe(201);
  });

  // Note: a member who owns a resource can always mutate it (subject to
  // the cross-org check). The cross-org denial is covered by the rename
  // test above; this scenario (an owning member of the same org) is
  // implicitly covered by every other successful PATCH in this file.
});

describe('GET /api/dashboards — canView filter', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedProject({ orgId: 'org-1', projectId: 'p-2', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
    await seedMember({ projectId: 'p-2', userId: 'u-bystander', role: 'member' });
    await seedMember({ projectId: 'p-1', userId: 'u-other1', role: 'member' });
  });

  test('an org member sees an org-scoped dashboard, regardless of which project it is filed under', async () => {
    // Batch 5 (docs §3.1/§7): `project` scope is retired -- the default is
    // now personal, so this needs an explicit org-scope override to be
    // visible to u-other1 at all.
    const { id } = await createDashboardWith(makeIdentity({ sub: 'u-owner', organizationRole: 'org:admin' }), { isPublic: true });
    const list = await handleDashboard(env, makeIdentity({ sub: 'u-other1' }), new Request('https://gateway/api/dashboards'), new URL('https://gateway/api/dashboards'));
    const payload = (await list.json()) as { data: Array<{ id: string }> };
    expect(payload.data.map((r) => r.id)).toContain(id);
  });

  test('a cross-org actor does not see it', async () => {
    // Workspace model: project membership no longer exists, so isolation is
    // enforced at the org boundary instead.
    const { id } = await createDashboardWith(makeIdentity({ sub: 'u-owner' }));
    const list = await handleDashboard(env, makeIdentity({ sub: 'u-bystander', orgId: 'org-2', organizationId: 'org-2' }), new Request('https://gateway/api/dashboards'), new URL('https://gateway/api/dashboards'));
    const payload = (await list.json()) as { data: Array<{ id: string }> };
    expect(payload.data.map((r) => r.id)).not.toContain(id);
  });

  test('shared_with_users lets a non-member see the dashboard', async () => {
    const { id } = await createDashboardWith(makeIdentity({ sub: 'u-owner' }));
    await handleDashboardSharedWith(env, makeIdentity({ sub: 'u-owner' }), id, makeJsonRequest({ sharedWithUsers: ['u-bystander'] }, 'PATCH'));
    const list = await handleDashboard(env, makeIdentity({ sub: 'u-bystander' }), new Request('https://gateway/api/dashboards'), new URL('https://gateway/api/dashboards'));
    const payload = (await list.json()) as { data: Array<{ id: string }> };
    expect(payload.data.map((r) => r.id)).toContain(id);
  });
});

describe('org promotion + is_public sync via scope-change hook', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
  });

  test('Org Admin approving a promotion request sets scope to org and flips is_public to 1', async () => {
    // Create at personal scope (auto promotion request fired since wants org).
    const { id } = await createDashboardWith(makeIdentity({ sub: 'u-owner' }), { isPublic: true });
    expect((await getResourcePermission(env, 'dashboard', id))?.scope).toBe('personal');

    const req = await env.DB.prepare(
      "SELECT id FROM scope_promotion_requests WHERE resource_type = 'dashboard' AND resource_id = ? AND status = 'pending'"
    ).bind(id).first<{ id: string }>();
    expect(req).not.toBeNull();

    await approvePromotionRequest(env, req!.id, 'u-admin', 'ok');

    const rp = await getResourcePermission(env, 'dashboard', id);
    expect(rp?.scope).toBe('org');
    const row = await env.DB.prepare('SELECT is_public AS isPublic FROM dashboards WHERE id = ?').bind(id).first<{ isPublic: number }>();
    expect(row?.isPublic).toBe(1);
  });

  test('demoting back to personal scope flips is_public back to 0', async () => {
    // Start org-scoped via org admin.
    await seedMember({ projectId: 'p-1', userId: 'u-admin', role: 'member' });
    const { id } = await createDashboardWith(makeIdentity({ sub: 'u-admin', organizationRole: 'org:admin' }), { isPublic: true });
    expect((await getResourcePermission(env, 'dashboard', id))?.scope).toBe('org');
    expect((await env.DB.prepare('SELECT is_public AS isPublic FROM dashboards WHERE id = ?').bind(id).first<{ isPublic: number }>())?.isPublic).toBe(1);

    // Org admin demotes directly via PATCH scope. Target is 'personal' (the
    // closest surviving "below org" tier now that Batch 5 retired `project`
    // scope -- docs §3.1/§7).
    const res = await handleDashboard(env, makeIdentity({ sub: 'u-admin', organizationRole: 'org:admin' }), makeJsonRequest({ scope: 'personal' }, 'PATCH'), new URL(`https://gateway/api/dashboards/${id}`));
    expect(res.status).toBe(200);
    expect((await getResourcePermission(env, 'dashboard', id))?.scope).toBe('personal');
    expect((await env.DB.prepare('SELECT is_public AS isPublic FROM dashboards WHERE id = ?').bind(id).first<{ isPublic: number }>())?.isPublic).toBe(0);
  });
});

describe('PATCH /api/dashboards/:id — rename (title)', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
    await seedMember({ projectId: 'p-1', userId: 'u-viewer', role: 'viewer' });
  });

  test('renames a dashboard with only title (no scope required)', async () => {
    const { id } = await createDashboardWith(makeIdentity({ sub: 'u-owner' }), { title: 'Original Name' });

    const res = await handleDashboard(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ title: 'Renamed Dashboard' }, 'PATCH'),
      new URL(`https://gateway/api/dashboards/${id}`)
    );
    expect(res.status).toBe(200);
    const payload = (await res.json()) as { data: { title: string } };
    expect(payload.data.title).toBe('Renamed Dashboard');

    const row = await env.DB.prepare('SELECT title FROM dashboards WHERE id = ?').bind(id).first<{ title: string }>();
    expect(row?.title).toBe('Renamed Dashboard');
  });

  test('trims surrounding whitespace on title', async () => {
    const { id } = await createDashboardWith(makeIdentity({ sub: 'u-owner' }), { title: 'Original' });

    const res = await handleDashboard(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ title: '  Padded Name  ' }, 'PATCH'),
      new URL(`https://gateway/api/dashboards/${id}`)
    );
    expect(res.status).toBe(200);
    const row = await env.DB.prepare('SELECT title FROM dashboards WHERE id = ?').bind(id).first<{ title: string }>();
    expect(row?.title).toBe('Padded Name');
  });

  test('rejects an empty title', async () => {
    const { id } = await createDashboardWith(makeIdentity({ sub: 'u-owner' }), { title: 'Original' });

    const res = await handleDashboard(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ title: '   ' }, 'PATCH'),
      new URL(`https://gateway/api/dashboards/${id}`)
    );
    expect(res.status).toBe(400);
  });

  test('rejects a title longer than 255 characters', async () => {
    const { id } = await createDashboardWith(makeIdentity({ sub: 'u-owner' }), { title: 'Original' });

    const tooLong = 'x'.repeat(256);
    const res = await handleDashboard(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ title: tooLong }, 'PATCH'),
      new URL(`https://gateway/api/dashboards/${id}`)
    );
    expect(res.status).toBe(400);
  });

  test('rejects when no mutable field is supplied', async () => {
    const { id } = await createDashboardWith(makeIdentity({ sub: 'u-owner' }), { title: 'Original' });

    const res = await handleDashboard(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({}, 'PATCH'),
      new URL(`https://gateway/api/dashboards/${id}`)
    );
    expect(res.status).toBe(400);
  });

  test('a cross-org actor cannot rename an org-scope dashboard (cross-org 404)', async () => {
    // Replaces the older "viewer cannot rename" test: there is no
    // longer a read-only org role (docs §1, §4), so the meaningful
    // denial invariant is the cross-org one. Note: even an explicit
    // `shared_with_users` grant does not save the cross-org actor
    // here -- `loadVisibleDashboard` rejects cross-org PATCH/DELETE
    // attempts with 404 before reaching canView (intentional: 404
    // doesn't leak the existence of the resource to a foreign org).
    const { id } = await createDashboardWith(makeIdentity({ sub: 'u-owner', organizationRole: 'org:admin' }), { title: 'Original', isPublic: true });
    // Share with the foreign actor so canView alone would let them
    // through (sanity check that the 404 is the cross-org check, not
    // canView denying them).
    await env.DB.prepare(
      "UPDATE resource_permissions SET shared_with_users = json_array('u-foreign') WHERE resource_type = 'dashboard' AND resource_id = ?"
    ).bind(id).run();

    const res = await handleDashboard(
      env,
      makeIdentity({ sub: 'u-foreign', orgId: 'org-2', organizationId: 'org-2', organizationRole: 'org:admin' }),
      makeJsonRequest({ title: 'Hacked Name' }, 'PATCH'),
      new URL(`https://gateway/api/dashboards/${id}`)
    );
    expect(res.status).toBe(404);
  });

  test('renaming only the title preserves scope and sharing config (no reset to personal)', async () => {
    const { id } = await createDashboardWith(makeIdentity({ sub: 'u-owner' }), { title: 'Original' });

    // Configure a non-default scope + sharing, then rename without touching them.
    await upsertResourcePermission(env, {
      resourceType: 'dashboard',
      resourceId: id,
      orgId: 'org-1',
      ownerUserId: 'u-owner',
      scope: 'org',
      sharedWithUsers: ['u-viewer']
    });

    const res = await handleDashboard(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ title: 'Renamed Dashboard' }, 'PATCH'),
      new URL(`https://gateway/api/dashboards/${id}`)
    );
    expect(res.status).toBe(200);
    const payload = (await res.json()) as {
      data: { title: string; scope: string; sharedWithUsers: string[] };
    };
    expect(payload.data.title).toBe('Renamed Dashboard');
    expect(payload.data.scope).toBe('org');
    expect(payload.data.sharedWithUsers).toEqual(['u-viewer']);

    // And the DB permission row was not clobbered.
    const rp = await getResourcePermission(env, 'dashboard', id);
    expect(rp?.scope).toBe('org');
    expect(rp?.sharedWithUsers).toEqual(['u-viewer']);
  });
});

describe('chart refresh — derived-resource constraint (§5.2)', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
    await seedMember({ projectId: 'p-1', userId: 'u-viewer', role: 'member' });
    await seedMember({ projectId: 'p-1', userId: 'u-pa', role: 'admin' });
  });

  function refreshUrl(dashboardId: string, chartId: string): URL {
    return new URL(`https://gateway/api/dashboards/${dashboardId}/charts/${chartId}/refresh`);
  }

  test('snapshot view works without data-source access, but refresh by the owner is blocked when the data source is private', async () => {
    // The dashboard's project (p-1) has a data source that is personal to
    // u-private. The dashboard owner (u-owner) can view the org-wide snapshot
    // but cannot refresh because they lack canView on the data source.
    await seedDataSource({ orgId: 'org-1', projectId: 'p-1', scope: 'personal', ownerUserId: 'u-private' });

    // u-owner (not org admin) requests org-wide visibility; created at project
    // scope. To make the dashboard org-visible so a bystander can view the
    // snapshot, use an org admin instead.
    await seedMember({ projectId: 'p-1', userId: 'u-admin', role: 'member' });
    const { id, chartId } = await createDashboardWith(makeIdentity({ sub: 'u-admin', organizationRole: 'org:admin' }), { isPublic: true, projectId: 'p-1' });

    // A member of p-1 (u-viewer) can see the org dashboard snapshot.
    const detail = await handleDashboard(env, makeIdentity({ sub: 'u-viewer' }), new Request('https://gateway/api/dashboards'), new URL(`https://gateway/api/dashboards/${id}`));
    expect(detail.status).toBe(200);
    const detailPayload = (await detail.json()) as { data: { charts: unknown[] } };
    expect(Array.isArray(detailPayload.data.charts)).toBe(true);

    // u-admin owns the dashboard (can mutate), but the p-1 data source is
    // personal to u-private — so refresh is refused for the data-source reason,
    // not the mutate reason.
    const refresh = await handleDashboard(env, makeIdentity({ sub: 'u-admin', organizationRole: 'org:admin' }), new Request('https://gateway/api/dashboards', { method: 'POST' }), refreshUrl(id, chartId));
    expect(refresh.status).toBe(403);
    const payload = (await refresh.json()) as { error: { message: string } };
    expect(payload.error.message).toMatch(/data source this chart depends on/);
    expect(queryConnectorSpy).not.toHaveBeenCalled();
  });

  test('a user with access to the data source can refresh successfully', async () => {
    // Org data source visible to the org; owner refreshes.
    await seedDataSource({ orgId: 'org-1', projectId: null, scope: 'org' });
    const { id, chartId } = await createDashboardWith(makeIdentity({ sub: 'u-owner' }), { projectId: 'p-1' });

    const refresh = await handleDashboard(env, makeIdentity({ sub: 'u-owner' }), new Request('https://gateway/api/dashboards', { method: 'POST' }), refreshUrl(id, chartId));
    expect(refresh.status).toBe(200);
    expect(queryConnectorSpy).toHaveBeenCalled();
    const payload = (await refresh.json()) as { data: { spec: { refreshedAt?: string } } };
    expect(payload.data.spec.refreshedAt).toBeTruthy();
  });

  test('a plain org member (not owner, not admin) can refresh an org-scoped dashboard (§3.4 team-shared means team-editable)', async () => {
    // Org data source; u-viewer here is a plain org member (default
    // organizationRole from makeIdentity), neither the dashboard's owner
    // nor an org:admin. §3.4 gives any org member equal edit rights on an
    // org-scoped resource. Needs an
    // explicit org-scope dashboard, created by an org:admin -- the default
    // is personal now that Batch 5 retired `project` scope (docs §3.1/§7),
    // and a personal-scope resource is never mutable by a non-owner
    // regardless of §3.4.
    await seedDataSource({ orgId: 'org-1', projectId: null, scope: 'org' });
    const { id, chartId } = await createDashboardWith(makeIdentity({ sub: 'u-owner', organizationRole: 'org:admin' }), { projectId: 'p-1', isPublic: true });

    const refresh = await handleDashboard(env, makeIdentity({ sub: 'u-viewer' }), new Request('https://gateway/api/dashboards', { method: 'POST' }), refreshUrl(id, chartId));
    expect(refresh.status).toBe(200);
    expect(queryConnectorSpy).toHaveBeenCalled();
  });
});

describe('backfilled dashboards keep owner / org visibility', () => {
  test('backfill maps is_public=0 to personal and is_public=1 to org, preserving visibility', async () => {
    // Insert legacy rows before the permission row exists, then run the
    // backfill INSERT (the migration file already ran in applyMigrations; we
    // exercise the mapping logic here for rows inserted afterward via a manual
    // re-run that is safe because the rows have no permission row yet).
    const now = new Date().toISOString();
    await env.DB.prepare(
      'INSERT INTO dashboards (id, org_id, user_id, title, is_public, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
      .bind('dash-private', 'org-1', 'u-owner', 'Private', 0, now, now)
      .run();
    await env.DB.prepare(
      'INSERT INTO dashboards (id, org_id, user_id, title, is_public, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
      .bind('dash-public', 'org-1', 'u-owner', 'Public', 1, now, now)
      .run();

    const backfill = `INSERT INTO resource_permissions (
      id, resource_type, resource_id, org_id, owner_user_id,
      scope, shared_with_users,
      promoted_by, promoted_at, created_at, updated_at
    )
    SELECT
      lower(hex(randomblob(16)) || hex(randomblob(16))) AS id,
      'dashboard' AS resource_type,
      d.id AS resource_id,
      d.org_id,
      d.user_id AS owner_user_id,
      CASE WHEN d.is_public = 1 THEN 'org' ELSE 'personal' END AS scope,
      '[]' AS shared_with_users,
      NULL AS promoted_by,
      NULL AS promoted_at,
      COALESCE(d.created_at, datetime('now')) AS created_at,
      COALESCE(d.updated_at, datetime('now')) AS updated_at
    FROM dashboards d
    WHERE NOT EXISTS (
      SELECT 1 FROM resource_permissions rp
      WHERE rp.resource_type = 'dashboard' AND rp.resource_id = d.id
    )`;
    sqlite.exec(backfill);

    const privateRp = await getResourcePermission(env, 'dashboard', 'dash-private');
    const publicRp = await getResourcePermission(env, 'dashboard', 'dash-public');
    expect(privateRp?.scope).toBe('personal');
    expect(publicRp?.scope).toBe('org');

    // Owner sees private; org member sees public.
    const view = (sub: string) => ({
      identity: { sub, orgId: 'org-1', organizationRole: 'org:member', platformRole: 'user' as const }
    });
    expect(canView(view('u-owner'), privateRp!)).toBe(true);
    expect(canView(view('u-other'), privateRp!)).toBe(false);
    expect(canView(view('u-other'), publicRp!)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// listDashboards mutableOnly — orphan dashboard (no resource_permissions row)
// must be excluded, consistent with loadVisibleDashboard / deleteDashboard
// (both 404 on a missing rp, regardless of ownership).
// ---------------------------------------------------------------------------

describe('listDashboards mutableOnly excludes dashboards without a permission row', () => {
  test('an orphan dashboard (no resource_permissions row) is hidden from list_dashboards even for its owner, but the page path (mutableOnly false) is unchanged; update_dashboard_filter still 404s on it', async () => {
    // Mirrors the backfill test's bare-row insert, but intentionally does NOT
    // create the resource_permissions row — simulating the missing-rp edge
    // case the backfill migration normally prevents.
    const now = new Date().toISOString();
    await env.DB.prepare(
      'INSERT INTO dashboards (id, org_id, user_id, title, is_public, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)'
    )
      .bind('dash-orphan', 'org-1', 'u-owner', 'Orphan no permission row', now, now)
      .run();

    const ctx: Identity = {
      sub: 'u-owner',
      orgId: 'org-1',
      organizationId: 'org-1',
      organizationRole: 'org:member',
      platformRole: 'user',
      exp: Math.floor(Date.now() / 1000) + 60
    };

    // mutableOnly:true (the agent tool path) — the orphan must be excluded
    // even though the caller IS the dashboard's user_id.
    const agentRes = await listDashboards(env, ctx, new URL('https://gateway.internal/api/dashboards'), { mutableOnly: true });
    expect(agentRes.status).toBe(200);
    const agentBody = (await agentRes.json()) as { success: boolean; data: Array<{ id: string }> };
    expect(agentBody.data.map((d) => d.id)).not.toContain('dash-orphan');

    // Regression: the page path (no mutableOnly) is unchanged — the owner-only
    // canView fallback still surfaces the orphan here (this is the
    // canView-filtered list, not the editable one).
    const pageRes = await listDashboards(env, ctx, new URL('https://gateway.internal/api/dashboards'));
    expect(pageRes.status).toBe(200);
    const pageBody = (await pageRes.json()) as { success: boolean; data: Array<{ id: string }> };
    expect(pageBody.data.map((d) => d.id)).toContain('dash-orphan');

    // Consistency bonus: actually driving update_dashboard_filter on the orphan
    // (via the real handler) must also reject it with 404, proving the two
    // permission paths now agree — the candidate set never leaks a dashboard
    // the write step would 403/404 on.
    const req = new Request('https://gateway/api/dashboards/dash-orphan/variables', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'x', type: 'text', config: {} })
    });
    const writeRes = await handleDashboard(env, ctx, req, new URL(req.url));
    expect(writeRes.status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// Batch A — "Save to Dashboard" must preserve `chart_id` so the metric link is
// not broken. Both `createDashboard` (new dashboard + chart) and
// `addChartToDashboard` (add to existing) insert into `dashboard_charts`; before
// this fix neither wrote `chart_id`, so variable apply silently skipped every
// saved chart as `legacy_query_id`. See task "Batch A".
// ---------------------------------------------------------------------------

async function addChartToDashboardWith(ctx: Identity, dashboardId: string, chart: Record<string, unknown>): Promise<{ id: string }> {
  const res = await handleDashboard(
    env,
    ctx,
    makeJsonRequest({ chart }),
    new URL(`https://gateway/api/dashboards/${dashboardId}/charts`)
  );
  expect(res.status).toBe(201);
  return (await res.json()).data as { id: string };
}

async function readChartId(instanceId: string): Promise<string | null> {
  const row = await env.DB.prepare('SELECT chart_id FROM dashboard_charts WHERE id = ?').bind(instanceId).first<{ chart_id: string | null }>();
  return row?.chart_id ?? null;
}

async function readFirstChartIdForDashboard(dashboardId: string): Promise<string | null> {
  const row = await env.DB.prepare('SELECT chart_id FROM dashboard_charts WHERE dashboard_id = ? ORDER BY position ASC LIMIT 1').bind(dashboardId).first<{ chart_id: string | null }>();
  return row?.chart_id ?? null;
}

// Minimal metric/model/chart seeding (mirrors dashboard-variables.test.ts) so the
// Batch A e2e can exercise the variable-apply path against a real shared asset.
async function seedModel(opts: { modelId: string; orgId: string; projectId: string; createdBy: string; timeColumn?: string | null }): Promise<void> {
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO semantic_models
      (id, org_id, data_connection_id, name, base_table, primary_key, time_column, dimensions_json, created_by, created_at, updated_at)
     VALUES (?, ?, 'dc-1', 'Orders', 'default.analytics.orders', 'id', ?, ?, ?, ?, ?)`
  )
    .bind(opts.modelId, opts.orgId, opts.timeColumn ?? null, JSON.stringify([
      { name: 'chain', column: 'chain' },
      { name: 'status', column: 'status' }
    ]), opts.createdBy, now, now)
    .run();
}

async function seedMetric(opts: { metricId: string; orgId: string; modelId: string; projectId: string }): Promise<void> {
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO metrics (id, org_id, model_id, name, aggregation, expression, filters_json, created_by, created_at, updated_at)
     VALUES (?, ?, ?, 'Revenue', 'sum', 'amount', '[]', 'u-owner', ?, ?)`
  )
    .bind(opts.metricId, opts.orgId, opts.modelId, now, now)
    .run();
}

async function seedDashboard(opts: { dashboardId: string; orgId: string; projectId: string; createdBy: string }): Promise<void> {
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO dashboards (id, org_id, user_id, title, is_public, folder_id, created_at, updated_at)
     VALUES (?, ?, ?, 'Dash', 0, NULL, ?, ?)`
  )
    .bind(opts.dashboardId, opts.orgId, opts.createdBy, now, now)
    .run();
  // Batch 5 (docs §3.1/§7) retired `project` scope -- this raw SQL literal
  // was still hardcoded as 'project', silently masked because canView's
  // exhaustiveness fallback had its own bug (fixed separately in
  // can-view.ts) that returned a truthy value for any unrecognized scope,
  // so this dashboard was accidentally "visible" via that bug rather than
  // via any real rule. 'personal' is correct here: opts.createdBy is the
  // same actor as this test's `ctx` in every current caller, so owner-only
  // visibility still lets it through.
  await env.DB.prepare(
    `INSERT INTO resource_permissions
      (id, resource_type, resource_id, org_id, owner_user_id, scope, shared_with_users, promoted_by, promoted_at, created_at, updated_at)
     VALUES (?, 'dashboard', ?, ?, ?, 'personal', '[]', NULL, NULL, ?, ?)`
  )
    .bind(crypto.randomUUID(), opts.dashboardId, opts.orgId, opts.createdBy, now, now)
    .run();
}

async function seedMetricChart(opts: { chartId: string; orgId: string; projectId: string; metricId: string; spec: object }): Promise<void> {
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO charts (id, org_id, query_id, chart_type, config_json, title, source, created_by, created_at, metric_refs_json)
     VALUES (?, ?, NULL, 'bar', ?, 'Chart', 'metric', 'u-owner', ?, ?)`
  )
    .bind(opts.chartId, opts.orgId, JSON.stringify(opts.spec), now, JSON.stringify({ metricId: opts.metricId, groupBy: ['chain'], filters: [] }))
    .run();
}

describe('Batch A — dashboard_charts.chart_id is preserved on save', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
  });

  test('createDashboard persists chart_id when the spec carries one', async () => {
    const ctx = makeIdentity();
    const { id: dashboardId, chartId: instanceId } = await createDashboardWith(ctx, {
      chart: { ...makeChartSpec(), chartId: 'chart-asset-1', title: 'Asset chart' }
    });
    // `chartId` is the new dashboard_charts instance id; confirm the persisted
    // `chart_id` column links back to the shared charts asset.
    expect(await readChartId(instanceId)).toBe('chart-asset-1');
    expect(await readFirstChartIdForDashboard(dashboardId)).toBe('chart-asset-1');
  });

  test('addChartToDashboard persists chart_id when the spec carries one', async () => {
    const ctx = makeIdentity();
    const { id: dashboardId } = await createDashboardWith(ctx);
    const { id: instanceId } = await addChartToDashboardWith(ctx, dashboardId, {
      ...makeChartSpec(),
      chartId: 'chart-asset-2',
      title: 'Asset chart'
    });
    expect(await readChartId(instanceId)).toBe('chart-asset-2');
  });

  test('createDashboard with no chartId stores NULL (legacy snapshot, still works)', async () => {
    const ctx = makeIdentity();
    const { id: dashboardId } = await createDashboardWith(ctx, {
      chart: { ...makeChartSpec(), title: 'Legacy chart' }
    });
    // No error, chart_id is NULL — downgraded to a non-linkable snapshot.
    expect(await readFirstChartIdForDashboard(dashboardId)).toBeNull();
  });

  test('addChartToDashboard with no chartId stores NULL (legacy snapshot, still works)', async () => {
    const ctx = makeIdentity();
    const { id: dashboardId } = await createDashboardWith(ctx);
    const { id: instanceId } = await addChartToDashboardWith(ctx, dashboardId, {
      ...makeChartSpec(),
      title: 'Legacy chart'
    });
    expect(await readChartId(instanceId)).toBeNull();
  });

  test('e2e: a chart saved with chart_id is re-executed on variable apply, not skipped as legacy_query_id', async () => {
    const ctx = makeIdentity();
    await seedModel({ modelId: 'm-1', orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMetric({ metricId: 'metric-1', orgId: 'org-1', modelId: 'm-1', projectId: 'p-1' });
    await seedDashboard({ dashboardId: 'd-1', orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    // The shared charts asset this spec points at (created by render_query_metric).
    await seedMetricChart({
      chartId: 'chart-asset-1',
      orgId: 'org-1',
      projectId: 'p-1',
      metricId: 'metric-1',
      spec: { chartType: 'bar', xAxis: 'chain', yAxis: 'metric_value', rows: [] }
    });

    // Save to the dashboard through the REAL addChartToDashboard handler, attaching
    // the asset id. This is exactly the path that used to drop chart_id.
    const addRes = await handleDashboard(
      env,
      ctx,
      makeJsonRequest({ chart: { chartId: 'chart-asset-1', chartType: 'bar', xAxis: 'chain', yAxis: 'metric_value', title: 'From asset' } }),
      new URL('https://gateway/api/dashboards/d-1/charts')
    );
    expect(addRes.status).toBe(201);
    const instanceId = ((await addRes.json()).data as { id: string }).id;

    // The link was preserved (regression for the Batch A fix).
    expect(await readChartId(instanceId)).toBe('chart-asset-1');

    const created = await handleDashboardVariableCreate(
      env,
      ctx,
      'd-1',
      makeJsonRequest({ name: 'chain', type: 'dimension_filter', config: { dimension: 'chain' } })
    );
    expect(created.status).toBe(201);

    const bound = await handleChartBindingsUpdate(env, ctx, 'd-1', instanceId, makeJsonRequest({ boundVariables: ['chain'] }));
    expect(bound.status).toBe(200);

    queryConnectorSpy.mockClear();

    const apply = await handleDashboardVariableApply(env, ctx, 'd-1', 'chain', makeJsonRequest({ value: 'eth' }));
    expect(apply.status).toBe(200);
    const result = (await apply.json()).data as {
      refreshed: Array<{ chartId: string }>;
      skipped: Array<{ chartId: string; reason: string }>;
    };

    // The whole point of the fix: it must NOT be reported skipped as
    // legacy_query_id, and it must have been re-executed against the metric.
    expect(result.skipped.find((s) => s.chartId === instanceId)).toBeUndefined();
    expect(result.refreshed.map((r) => r.chartId)).toContain(instanceId);
    // Exactly one metric re-execution hit the (mocked) connector.
    expect(queryConnectorSpy.mock.calls.length).toBe(1);

    const spec = await env.DB.prepare('SELECT chart_spec_json AS s FROM dashboard_charts WHERE id = ?').bind(instanceId).first<{ s: string }>();
    const refreshedSpec = JSON.parse(spec?.s ?? '{}');
    // Re-execution wrote the refreshed snapshot back to the chart instance — the
    // definitive proof it was NOT treated as a legacy_query_id snapshot.
    expect(typeof refreshedSpec.sourceSql).toBe('string');
    expect(typeof refreshedSpec.refreshedAt).toBe('string');
    expect(Array.isArray(refreshedSpec.rows)).toBe(true);
  });
});

describe('POST /api/dashboards — bulk charts + report (compose path)', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
  });

  async function getDetail(id: string): Promise<{
    charts: Array<{ id: string; title: string; spec: Record<string, unknown> }>;
    report: { markdown: string } | null;
  }> {
    const res = await handleDashboard(
      env,
      makeIdentity({ sub: 'u-owner' }),
      new Request('https://gateway/api/test'),
      new URL(`https://gateway/api/dashboards/${id}`)
    );
    expect(res.status).toBe(200);
    return (await res.json()).data;
  }

  test('charts array persists N charts in one call and stores the report', async () => {
    const res = await handleDashboard(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({
        title: 'Weekly traffic',
        charts: [
          { chartType: 'bar', xAxis: 'day', yAxis: 'pv', title: 'PV', sourceSql: 'SELECT 1' },
          { chartType: 'line', xAxis: 'day', yAxis: 'dau', title: 'DAU', sourceSql: 'SELECT 2' }
        ],
        reportMarkdown: '# Weekly traffic\nPV is up.',
        projectId: 'p-1'
      }),
      new URL('https://gateway/api/dashboards')
    );
    expect(res.status).toBe(201);
    const data = (await res.json()).data as { id: string; chartCount: number };
    expect(data.chartCount).toBe(2);

    const detail = await getDetail(data.id);
    expect(detail.charts).toHaveLength(2);
    expect(detail.charts.map((c) => c.title)).toEqual(['PV', 'DAU']);
    // Refreshability is preserved: each snapshot keeps its own source query.
    expect(detail.charts[0].spec.sourceSql).toBe('SELECT 1');
    expect(detail.charts[1].spec.sourceSql).toBe('SELECT 2');
    expect(detail.report?.markdown).toBe('# Weekly traffic\nPV is up.');
  });

  test('dashboards created without a report return report: null', async () => {
    const { id } = await createDashboardWith(makeIdentity({ sub: 'u-owner' }));
    const detail = await getDetail(id);
    expect(detail.report).toBeNull();
  });

  test('more than 12 charts in one call is rejected and creates nothing', async () => {
    const charts = Array.from({ length: 13 }, (_, i) => ({
      chartType: 'bar',
      xAxis: 'x',
      yAxis: 'y',
      title: `C${i}`
    }));
    const res = await handleDashboard(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ title: 'Too many', charts, projectId: 'p-1' }),
      new URL('https://gateway/api/dashboards')
    );
    expect(res.status).toBe(400);
    const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM dashboards').first<{ n: number }>();
    expect(count?.n).toBe(0);
  });
});

describe('POST /api/dashboards/:id/refresh — bulk refresh', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
    await seedDataSource({ orgId: 'org-1', projectId: null, scope: 'org' });
  });

  test('refreshes every refreshable chart and reports the rest as skipped', async () => {
    const ctx = makeIdentity({ sub: 'u-owner' });
    const created = await handleDashboard(
      env,
      ctx,
      makeJsonRequest({
        title: 'Bulk',
        charts: [
          { chartType: 'bar', xAxis: 'x', yAxis: 'y', title: 'Live', sourceSql: 'SELECT 1' },
          { chartType: 'bar', xAxis: 'x', yAxis: 'y', title: 'Static' }
        ],
        projectId: 'p-1'
      }),
      new URL('https://gateway/api/dashboards')
    );
    expect(created.status).toBe(201);
    const { id } = (await created.json()).data as { id: string };

    queryConnectorSpy.mockClear();
    const res = await handleDashboard(
      env,
      ctx,
      new Request('https://gateway/api/dashboards', { method: 'POST' }),
      new URL(`https://gateway/api/dashboards/${id}/refresh`)
    );
    expect(res.status).toBe(200);
    const data = (await res.json()).data as {
      refreshed: Array<{ id: string; title: string; spec: { refreshedAt?: string } }>;
      skipped: Array<{ id: string; reason: string }>;
      updatedAt: string;
    };
    expect(data.refreshed).toHaveLength(1);
    expect(data.refreshed[0].title).toBe('Live');
    expect(data.refreshed[0].spec.refreshedAt).toBeTruthy();
    expect(data.skipped).toEqual([{ id: expect.any(String), reason: 'no_source_query' }]);
    expect(queryConnectorSpy).toHaveBeenCalledTimes(1);

    // The refreshed snapshot was written back.
    const rows = await env.DB.prepare(
      'SELECT chart_spec_json AS s FROM dashboard_charts WHERE dashboard_id = ? ORDER BY position'
    ).bind(id).all<{ s: string }>();
    expect(JSON.parse(rows.results[0].s).refreshedAt).toBeTruthy();
    expect(JSON.parse(rows.results[1].s).refreshedAt).toBeUndefined();
  });

  test('a shared viewer (canView but not mutate) gets 403 without touching the connector', async () => {
    await seedMember({ projectId: 'p-1', userId: 'u-stranger', role: 'member' });
    const { id } = await createDashboardWith(makeIdentity({ sub: 'u-owner' }), { projectId: 'p-1' });
    const shared = await handleDashboardSharedWith(
      env,
      makeIdentity({ sub: 'u-owner' }),
      id,
      makeJsonRequest({ sharedWithUsers: ['u-stranger'] }, 'PATCH')
    );
    expect(shared.status).toBe(200);
    queryConnectorSpy.mockClear();
    const res = await handleDashboard(
      env,
      makeIdentity({ sub: 'u-stranger' }),
      new Request('https://gateway/api/dashboards', { method: 'POST' }),
      new URL(`https://gateway/api/dashboards/${id}/refresh`)
    );
    expect(res.status).toBe(403);
    expect(queryConnectorSpy).not.toHaveBeenCalled();
  });
});

describe('uploads-backed chart refresh (no data connection needed)', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
    // `agent_uploads` lives in migrations-pg/0001_init.sql (not the legacy
    // sqlite `migrations/` dir), so ensure it explicitly like agent-files.test.ts.
    sqlite.exec(`
CREATE TABLE IF NOT EXISTS agent_uploads (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  mime TEXT NOT NULL DEFAULT 'application/octet-stream',
  size_bytes INTEGER NOT NULL DEFAULT 0,
  storage_key TEXT NOT NULL,
  table_slug TEXT,
  kind TEXT NOT NULL DEFAULT 'other',
  status TEXT NOT NULL DEFAULT 'ready',
  schema_json TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'api',
  is_ephemeral INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT,
  digest_json TEXT,
  digest_status TEXT DEFAULT 'pending',
  digest_updated_at TEXT,
  digest_attempts INTEGER NOT NULL DEFAULT 0,
  digest_next_retry_at TEXT,
  tags TEXT NOT NULL DEFAULT '[]',
  visibility TEXT NOT NULL DEFAULT 'organization',
  UNIQUE (org_id, storage_key)
);`);
    const mutable = env as unknown as Record<string, string>;
    mutable.MINIO_ENDPOINT = 'http://minio.test:9000';
    mutable.MINIO_BUCKET = 'chainlake-agent-files';
    mutable.MINIO_ACCESS_KEY = 'test-key';
    mutable.MINIO_SECRET_KEY = 'test-secret';
  });

  async function seedUploadTable(expiresAt?: string): Promise<void> {
    const now = new Date().toISOString();
    await env.DB.prepare(
      'INSERT INTO agent_uploads (id, org_id, user_id, name, mime, size_bytes, storage_key, table_slug, kind, status, schema_json, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
      .bind(
        crypto.randomUUID(),
        'org-1',
        'u-owner',
        'sales.csv',
        'text/csv',
        100,
        'agent-uploads/org-1/u-owner/abc/sales.csv',
        'sales',
        'table',
        'ready',
        JSON.stringify({ sheets: [{ name: 'Sheet1', columns: ['region', 'amount'], rowCount: 10, derivedKey: null }] }),
        expiresAt ?? new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
        now
      )
      .run();
  }

  function uploadsSpec(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      chartType: 'bar',
      xAxis: 'region',
      yAxis: 'amount',
      title: 'Sales by region',
      sourceSql: 'SELECT region, SUM(amount) AS amount FROM sales GROUP BY region',
      dataConnectionId: '__uploads__',
      source: { id: '__uploads__', name: 'My Uploads', dbType: 'uploads' },
      ...overrides
    };
  }

  async function createUploadsDashboard(
    charts: Record<string, unknown>[]
  ): Promise<{ id: string; chartIds: string[] }> {
    const res = await handleDashboard(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ title: 'Uploads', charts, projectId: 'p-1' }),
      new URL('https://gateway/api/dashboards')
    );
    expect(res.status).toBe(201);
    const { id } = (await res.json()).data as { id: string };
    const rows = await env.DB.prepare(
      'SELECT id FROM dashboard_charts WHERE dashboard_id = ? ORDER BY position'
    ).bind(id).all<{ id: string }>();
    return { id, chartIds: rows.results.map((r) => r.id) };
  }

  test('single-chart refresh of an uploads chart works with no data connection', async () => {
    await seedUploadTable();
    const { id, chartIds } = await createUploadsDashboard([uploadsSpec()]);
    // Sanity: no data_connections row exists in this fixture at all.
    const conns = await env.DB.prepare('SELECT COUNT(*) AS n FROM data_connections').first<{ n: number }>();
    expect(conns?.n).toBe(0);

    queryConnectorSpy.mockClear();
    const res = await handleDashboard(
      env,
      makeIdentity({ sub: 'u-owner' }),
      new Request('https://gateway/api/dashboards', { method: 'POST' }),
      new URL(`https://gateway/api/dashboards/${id}/charts/${chartIds[0]}/refresh`)
    );
    expect(res.status).toBe(200);
    const spec = ((await res.json()).data as { spec: { refreshedAt?: string } }).spec;
    expect(spec.refreshedAt).toBeTruthy();
    // Routed to DuckDB over the upload tables, not a live source.
    expect(queryConnectorSpy).toHaveBeenCalledTimes(1);
    const [,, sql] = queryConnectorSpy.mock.calls[0] as unknown as [unknown, { db_type: string }, string];
    expect(sql).toMatch(/s3:\/\//);
  });

  test('legacy snapshot without a marker refreshes via the upload-table match', async () => {
    await seedUploadTable();
    const { id, chartIds } = await createUploadsDashboard([
      {
        chartType: 'bar',
        xAxis: 'region',
        yAxis: 'amount',
        title: 'Legacy sales',
        sourceSql: 'SELECT region, SUM(amount) AS amount FROM sales GROUP BY region'
      }
    ]);
    const res = await handleDashboard(
      env,
      makeIdentity({ sub: 'u-owner' }),
      new Request('https://gateway/api/dashboards', { method: 'POST' }),
      new URL(`https://gateway/api/dashboards/${id}/charts/${chartIds[0]}/refresh`)
    );
    expect(res.status).toBe(200);
    expect(((await res.json()).data as { spec: { refreshedAt?: string } }).spec.refreshedAt).toBeTruthy();
  });

  test('bulk refresh mixes uploads + live + static with no live source', async () => {
    await seedUploadTable();
    const { id } = await createUploadsDashboard([
      uploadsSpec(),
      {
        chartType: 'line',
        xAxis: 'day',
        yAxis: 'pv',
        title: 'Live PV',
        sourceSql: 'SELECT 1',
        dataConnectionId: 'dc-1'
      },
      { chartType: 'bar', xAxis: 'x', yAxis: 'y', title: 'Static' }
    ]);
    queryConnectorSpy.mockClear();
    const res = await handleDashboard(
      env,
      makeIdentity({ sub: 'u-owner' }),
      new Request('https://gateway/api/dashboards', { method: 'POST' }),
      new URL(`https://gateway/api/dashboards/${id}/refresh`)
    );
    expect(res.status).toBe(200);
    const data = (await res.json()).data as {
      refreshed: Array<{ title: string }>;
      skipped: Array<{ reason: string }>;
    };
    expect(data.refreshed.map((r) => r.title)).toEqual(['Sales by region']);
    expect(data.skipped.map((s) => s.reason).sort()).toEqual(['no_data_source', 'no_source_query']);
    // Only the uploads chart hit the connector.
    expect(queryConnectorSpy).toHaveBeenCalledTimes(1);
  });

  test('expired uploads fail closed: 404 single, skipped in bulk', async () => {
    await seedUploadTable(new Date(Date.now() - 1000).toISOString());
    // Expiry only applies to temporary uploads; saved files never expire.
    await env.DB.prepare("UPDATE agent_uploads SET is_ephemeral = 1 WHERE kind = 'table'").run();
    const { id, chartIds } = await createUploadsDashboard([uploadsSpec()]);
    const single = await handleDashboard(
      env,
      makeIdentity({ sub: 'u-owner' }),
      new Request('https://gateway/api/dashboards', { method: 'POST' }),
      new URL(`https://gateway/api/dashboards/${id}/charts/${chartIds[0]}/refresh`)
    );
    expect(single.status).toBe(404);
    const bulk = await handleDashboard(
      env,
      makeIdentity({ sub: 'u-owner' }),
      new Request('https://gateway/api/dashboards', { method: 'POST' }),
      new URL(`https://gateway/api/dashboards/${id}/refresh`)
    );
    expect(bulk.status).toBe(200);
    const data = (await bulk.json()).data as {
      refreshed: unknown[];
      skipped: Array<{ reason: string }>;
    };
    expect(data.refreshed).toHaveLength(0);
    expect(data.skipped).toEqual([{ id: expect.any(String), reason: 'refresh_failed' }]);
  });
});

describe('POST /api/dashboards/dsl — Batch 1 unified spec', () => {
  test('a v1 DSL is converted and stored as v2 (no inline rows)', async () => {
    const dsl = {
      version: '1',
      title: 'Agent Board',
      sections: [
        {
          type: 'chart',
          title: 'Revenue',
          chart_type: 'bar',
          query: { metric: { metricId: 'm1', groupBy: ['region'] } },
          data: { series: [] }
        },
        {
          type: 'row',
          columns: [
            [
              {
                type: 'chart',
                title: 'Old',
                chart_type: 'line',
                data: { categories: ['a'], series: [{ name: 's', data: [1] }] }
              }
            ],
            [{ type: 'text', content: 'note' }]
          ]
        }
      ]
    };
    const res = await handleDashboard(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ dsl }),
      new URL('https://gateway/api/dashboards/dsl')
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; id: string };
    expect(body.ok).toBe(true);
    const stored = await env.DB.prepare('SELECT dsl_json AS dsl FROM dashboards WHERE id = ?')
      .bind(body.id)
      .first<{ dsl: string }>();
    expect(stored).toBeTruthy();
    const spec = JSON.parse(stored!.dsl) as { version: number; title: string; cards: Array<{ kind: string; inline?: { query?: unknown; snapshot?: unknown } }> };
    expect(spec.version).toBe(2);
    expect(spec.title).toBe('Agent Board');
    const executable = spec.cards.find((c) => c.kind === 'chart' && (c.inline as { query?: unknown } | undefined)?.query !== undefined);
    expect(executable).toBeTruthy();
    // Query-backed cards carry no inline rows.
    expect((executable!.inline as { snapshot?: unknown }).snapshot).toBeUndefined();
    // Query-less legacy sections degrade to frozen snapshots, never vanish.
    const snapshotCard = spec.cards.find(
      (c) => c.kind === 'chart' && (c.inline as { snapshot?: unknown } | undefined)?.snapshot !== undefined
    );
    expect(snapshotCard).toBeTruthy();
  });

  test('an invalid DSL is rejected with 400', async () => {
    const res = await handleDashboard(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ dsl: { version: '1' } }),
      new URL('https://gateway/api/dashboards/dsl')
    );
    expect(res.status).toBe(400);
  });
});

describe('PATCH /api/dashboards/:id/dsl — Batch 3b editor save', () => {
  const v2 = (title: string) => ({
    version: 2,
    title,
    cards: [
      {
        id: 'c1',
        kind: 'text',
        markdown: 'hello'
      }
    ],
    layout: [{ cardId: 'c1', x: 0, y: 0, w: 12, h: 2 }]
  });

  async function seedBoard() {
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO dashboards (id, org_id, user_id, title, is_public, folder_id, dsl_json, created_at, updated_at)
       VALUES ('d-edit', 'org-1', 'u-owner', 'Board', 0, NULL, ?, ?, ?)`
    )
      .bind(JSON.stringify(v2('Board')), now, now)
      .run();
    await upsertResourcePermission(env, {
      resourceType: 'dashboard',
      resourceId: 'd-edit',
      orgId: 'org-1',
      ownerUserId: 'u-owner',
      scope: 'personal'
    });
  }

  test('owner can replace the v2 spec; invalid specs are rejected', async () => {
    await seedBoard();
    const updated = v2('Renamed Board');
    const res = await handleDashboard(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ spec: updated }, 'PATCH'),
      new URL('https://gateway/api/dashboards/d-edit/dsl')
    );
    expect(res.status).toBe(200);
    const stored = await env.DB.prepare('SELECT dsl_json AS d FROM dashboards WHERE id = ?')
      .bind('d-edit')
      .first<{ d: string }>();
    expect(JSON.parse(stored!.d).title).toBe('Renamed Board');
    const bad = await handleDashboard(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ spec: { version: 2, title: '' } }, 'PATCH'),
      new URL('https://gateway/api/dashboards/d-edit/dsl')
    );
    expect(bad.status).toBe(400);
  });

  test('a read-only sharee can view but not edit (403)', async () => {
    await seedBoard();
    // Personal board shared read-only with u-viewer: canView passes,
    // canMutate fails (not owner, scope stays personal).
    await upsertResourcePermission(env, {
      resourceType: 'dashboard',
      resourceId: 'd-v2-view',
      orgId: 'org-1',
      ownerUserId: 'u-owner',
      scope: 'personal',
      sharedWithUsers: ['u-viewer']
    });
    await env.DB.prepare(
      `INSERT INTO dashboards (id, org_id, user_id, title, is_public, folder_id, dsl_json, created_at, updated_at)
       VALUES ('d-v2-view', 'org-1', 'u-owner', 'Shared', 0, NULL, ?, ?, ?)`
    )
      .bind(JSON.stringify(v2('Shared')), new Date().toISOString(), new Date().toISOString())
      .run();
    const res = await handleDashboard(
      env,
      makeIdentity({ sub: 'u-viewer', organizationRole: 'org:member' }),
      makeJsonRequest({ spec: v2('Nope') }, 'PATCH'),
      new URL('https://gateway/api/dashboards/d-v2-view/dsl')
    );
    expect(res.status).toBe(403);
  });

  test('cross-org actors cannot see the board at all', async () => {
    await seedBoard();
    const res = await handleDashboard(
      env,
      makeIdentity({ sub: 'u-other', orgId: 'org-2', organizationId: 'org-2' }),
      makeJsonRequest({ spec: v2('Nope') }, 'PATCH'),
      new URL('https://gateway/api/dashboards/d-edit/dsl')
    );
    expect(res.status).toBe(404);
  });
});

describe('Batch 4 — draft / publish / versions', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
  });

  const v2 = (title: string) => ({
    version: 2,
    title,
    cards: [{ id: 'c1', kind: 'text', markdown: 'hello' }],
    layout: [{ cardId: 'c1', x: 0, y: 0, w: 12, h: 2 }]
  });

  async function seedV2Board(id: string, title: string, owner = 'u-owner'): Promise<void> {
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO dashboards (id, org_id, user_id, title, is_public, folder_id, dsl_json, created_at, updated_at)
       VALUES (?, 'org-1', ?, ?, 0, NULL, ?, ?, ?)`
    )
      .bind(id, owner, title, JSON.stringify(v2(title)), now, now)
      .run();
    await upsertResourcePermission(env, {
      resourceType: 'dashboard',
      resourceId: id,
      orgId: 'org-1',
      ownerUserId: owner,
      scope: 'personal'
    });
  }

  async function shareReadOnly(boardId: string, userId: string): Promise<void> {
    await upsertResourcePermission(env, {
      resourceType: 'dashboard',
      resourceId: boardId,
      orgId: 'org-1',
      ownerUserId: 'u-owner',
      scope: 'personal',
      sharedWithUsers: [userId]
    });
  }

  async function getDsl(sub: string, boardId: string): Promise<{ status: number; dsl: { title?: string } | null; canMutate?: boolean; publishedVersionNo?: number | null }> {
    const res = await handleDashboard(
      env,
      makeIdentity({ sub }),
      new Request(`https://gateway/api/dashboards/${boardId}`),
      new URL(`https://gateway/api/dashboards/${boardId}`)
    );
    const body = (await res.json()) as { data?: { dsl?: { title?: string } | null; canMutate?: boolean; publishedVersionNo?: number | null } };
    return { status: res.status, dsl: body.data?.dsl ?? null, canMutate: body.data?.canMutate, publishedVersionNo: body.data?.publishedVersionNo };
  }

  test('owner can publish; history lists it; audit records it', async () => {
    await seedV2Board('d-pub', 'Board');
    const pub = await handleDashboard(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ note: 'first release' }, 'POST'),
      new URL('https://gateway/api/dashboards/d-pub/publish')
    );
    expect(pub.status).toBe(201);
    expect(((await pub.json()) as { data: { versionNo: number } }).data.versionNo).toBe(1);

    const list = await handleDashboard(
      env,
      makeIdentity({ sub: 'u-owner' }),
      new Request('https://gateway/api/dashboards/d-pub/versions'),
      new URL('https://gateway/api/dashboards/d-pub/versions')
    );
    expect(list.status).toBe(200);
    const versions = ((await list.json()) as { data: Array<{ versionNo: number; note: string | null; isCurrent: boolean; spec: { title: string } }> }).data;
    expect(versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({ versionNo: 1, note: 'first release', isCurrent: true });
    expect(versions[0].spec.title).toBe('Board');

    const audit = await env.DB.prepare(
      "SELECT action FROM permission_audit_log WHERE resource_id = 'd-pub'"
    ).all<{ action: string }>();
    expect((audit.results ?? []).map((r) => r.action)).toContain('version_published');
  });

  test('viewers read the published snapshot; editors read the draft', async () => {
    await seedV2Board('d-split', 'V1');
    await shareReadOnly('d-split', 'u-viewer');
    // Publish v1, then diverge the draft.
    await handleDashboard(env, makeIdentity({ sub: 'u-owner' }), makeJsonRequest({}, 'POST'), new URL('https://gateway/api/dashboards/d-split/publish'));
    const patch = await handleDashboard(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ spec: v2('V2-draft') }, 'PATCH'),
      new URL('https://gateway/api/dashboards/d-split/dsl')
    );
    expect(patch.status).toBe(200);

    const viewer = await getDsl('u-viewer', 'd-split');
    expect(viewer.status).toBe(200);
    expect(viewer.dsl?.title).toBe('V1');
    expect(viewer.canMutate).toBe(false);
    expect(viewer.publishedVersionNo).toBe(1);

    const editor = await getDsl('u-owner', 'd-split');
    expect(editor.dsl?.title).toBe('V2-draft');
    expect(editor.canMutate).toBe(true);
  });

  test('read-only sharee cannot publish or roll back (403); cross-org cannot list versions (404)', async () => {
    await seedV2Board('d-gate', 'Board');
    await shareReadOnly('d-gate', 'u-viewer');
    const pub = await handleDashboard(
      env,
      makeIdentity({ sub: 'u-viewer', organizationRole: 'org:member' }),
      makeJsonRequest({}, 'POST'),
      new URL('https://gateway/api/dashboards/d-gate/publish')
    );
    expect(pub.status).toBe(403);
    const rb = await handleDashboard(
      env,
      makeIdentity({ sub: 'u-viewer', organizationRole: 'org:member' }),
      makeJsonRequest({ versionNo: 1 }, 'POST'),
      new URL('https://gateway/api/dashboards/d-gate/rollback')
    );
    expect(rb.status).toBe(403);
    const list = await handleDashboard(
      env,
      makeIdentity({ sub: 'u-other', orgId: 'org-2', organizationId: 'org-2' }),
      new Request('https://gateway/api/dashboards/d-gate/versions'),
      new URL('https://gateway/api/dashboards/d-gate/versions')
    );
    expect(list.status).toBe(404);
  });

  test('rollback creates a new version and resets the draft; bad inputs rejected', async () => {
    await seedV2Board('d-rb', 'V1');
    await handleDashboard(env, makeIdentity({ sub: 'u-owner' }), makeJsonRequest({}, 'POST'), new URL('https://gateway/api/dashboards/d-rb/publish'));
    await handleDashboard(env, makeIdentity({ sub: 'u-owner' }), makeJsonRequest({ spec: v2('V2') }, 'PATCH'), new URL('https://gateway/api/dashboards/d-rb/dsl'));
    await handleDashboard(env, makeIdentity({ sub: 'u-owner' }), makeJsonRequest({}, 'POST'), new URL('https://gateway/api/dashboards/d-rb/publish'));

    const rb = await handleDashboard(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ versionNo: 1 }, 'POST'),
      new URL('https://gateway/api/dashboards/d-rb/rollback')
    );
    expect(rb.status).toBe(201);
    expect(((await rb.json()) as { data: { versionNo: number } }).data.versionNo).toBe(3);

    // Draft reset: the owner now reads V1 again.
    const editor = await getDsl('u-owner', 'd-rb');
    expect(editor.dsl?.title).toBe('V1');
    expect(editor.publishedVersionNo).toBe(3);

    const audit = await env.DB.prepare(
      "SELECT action FROM permission_audit_log WHERE resource_id = 'd-rb' AND action = 'version_rolled_back'"
    ).all<{ action: string }>();
    expect((audit.results ?? []).length).toBe(1);

    const missing = await handleDashboard(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ versionNo: 99 }, 'POST'),
      new URL('https://gateway/api/dashboards/d-rb/rollback')
    );
    expect(missing.status).toBe(404);
    const bad = await handleDashboard(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ versionNo: 'x' }, 'POST'),
      new URL('https://gateway/api/dashboards/d-rb/rollback')
    );
    expect(bad.status).toBe(400);
  });

  test('publish requires a v2 draft (legacy chart boards get 400)', async () => {
    // A legacy v1-chart board: row without dsl_json, visible via permission.
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO dashboards (id, org_id, user_id, title, is_public, folder_id, created_at, updated_at)
       VALUES ('d-legacy', 'org-1', 'u-owner', 'Legacy', 0, NULL, ?, ?)`
    )
      .bind(now, now)
      .run();
    await upsertResourcePermission(env, {
      resourceType: 'dashboard',
      resourceId: 'd-legacy',
      orgId: 'org-1',
      ownerUserId: 'u-owner',
      scope: 'personal'
    });
    const pub = await handleDashboard(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({}, 'POST'),
      new URL('https://gateway/api/dashboards/d-legacy/publish')
    );
    expect(pub.status).toBe(400);
  });

  test('creation via DSL seeds a v1 published version', async () => {
    const dsl = {
      version: '1',
      title: 'Seeded',
      sections: [{ type: 'text', content: 'hello' }]
    };
    const res = await handleDashboard(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ dsl, projectId: 'p-1' }),
      new URL('https://gateway/api/dashboards/dsl')
    );
    expect(res.status).toBe(200);
    const id = ((await res.json()) as { id: string }).id;
    expect(id).toBeTruthy();
    const versions = await env.DB.prepare('SELECT version_no AS v FROM dashboard_versions WHERE dashboard_id = ?')
      .bind(id)
      .all<{ v: number }>();
    expect((versions.results ?? []).map((r) => r.v)).toEqual([1]);
    const detail = await getDsl('u-owner', id);
    expect(detail.publishedVersionNo).toBe(1);
  });
});
