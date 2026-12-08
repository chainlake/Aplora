// Integration tests for the Saved Query permission-model integration (Batch 3,
// updated for Batch 5's removal of `project` scope -- docs §3.1/§7).
// Uses bun:sqlite as a D1 stand-in (same harness as data-connections.test.ts).
//
// Coverage:
//   - POST /api/saved-queries defaults scope to 'personal' regardless of
//     project context, and writes the matching resource_permissions row.
//   - GET /api/saved-queries filters via canView: an org member sees an
//     org-scoped query regardless of which project it's filed under.
//   - canPromoteScope is enforced at create time and through the
//     promotion-request flow (create + approve): a query cannot be raised above
//     its base data source's scope.
//   - A non-org-admin cannot create/set org scope directly (403).
//   - shared_with_users lets a non-member see the query.
//   - Backfilled personal queries remain visible to the owner only.
//   - DELETE removes the resource_permissions row too.

import { Database } from 'bun:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { handleSavedQueries, handleSavedQuery, handleSavedQuerySharedWith } from './saved-queries';
import { ensureSavedQueryGuardRegistered } from './saved-query-permission-guard';
import {
  __resetPromotionRequestGuardsForTesting,
  __resetScopeChangeHooksForTesting
} from '../permissions';
import {
  canView,
  getResourcePermission,
  createPromotionRequest,
  approvePromotionRequest,
  upsertResourcePermission
} from '../permissions';
import type { Env, Identity } from '../types';
import type { ResourcePermission } from '../permissions/types';

const MIGRATIONS_DIR = join(import.meta.dir, '..', '..', 'migrations');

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
    async batch(): Promise<void> {},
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
  _resetGuards();
  _resetHooks();
  ensureSavedQueryGuardRegistered();
});

afterEach(() => {
  _resetGuards();
  _resetHooks();
  sqlite.close();
});

function _resetGuards(): void {
  __resetPromotionRequestGuardsForTesting();
}
function _resetHooks(): void {
  __resetScopeChangeHooksForTesting();
}

async function seedProject(_opts: { orgId: string; projectId: string; createdBy: string }): Promise<void> {
  // No-op: `projects` table dropped by migrations/0055_workspace_flattening.sql.
}

async function seedMember(_opts: { projectId: string; userId: string; role: 'admin' | 'member' | 'viewer' }): Promise<void> {
  // No-op: `project_members` table dropped by migrations/0055_workspace_flattening.sql.
}

/**
 * Seed a project-scoped data source + its resource_permissions so a saved
 * query can be associated with it (needed for canPromoteScope tests).
 */
async function seedDataSource(opts: { orgId: string; projectId: string | null; scope: 'personal' | 'org' }): Promise<string> {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await env.DB.prepare(
    'INSERT INTO data_connections (id, org_id, name, db_type, config_json, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  )
    .bind(id, opts.orgId, `DS ${opts.scope}`, 'clickhouse', '{}', 'u-owner', now, now)
    .run();
  await upsertResourcePermission(env, {
    resourceType: 'data_source',
    resourceId: id,
    orgId: opts.orgId,
    ownerUserId: 'u-owner',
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

function makeSavedQueryBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: 'My Query',
    sql: 'SELECT 1',
    ...overrides
  };
}

describe('POST /api/saved-queries — default scope + permission row', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
  });

  test('create is org-scoped with personal scope and no project key', async () => {
    // Cleanup Batch 4: no `projectId` anywhere. The default stays
    // personal.
    const ctx = makeIdentity({ sub: 'u-owner' });
    const url = new URL('https://gateway/api/saved-queries');
    const response = await handleSavedQueries(env, ctx, makeJsonRequest(makeSavedQueryBody()), url);
    expect(response.status).toBe(201);
    const payload = (await response.json()) as { success: boolean; data: { id: string; scope: string } };
    expect(payload.data.scope).toBe('personal');
    expect(payload.data).not.toHaveProperty('project_id');

    const rp = await getResourcePermission(env, 'saved_query', payload.data.id);
    expect(rp?.scope).toBe('personal');
    expect(rp?.ownerUserId).toBe('u-owner');
  });

  test('create falls back to personal scope', async () => {
    const ctx = makeIdentity({ sub: 'u-owner' });
    const url = new URL('https://gateway/api/saved-queries');
    const response = await handleSavedQueries(env, ctx, makeJsonRequest({ title: 'Q', sql: 'SELECT 1' }), url);
    expect(response.status).toBe(201);
    const payload = (await response.json()) as { success: boolean; data: { scope: string } };
    expect(payload.data.scope).toBe('personal');
  });

  test('non-org-admin creating org scope is rejected with 403', async () => {
    const ctx = makeIdentity({ sub: 'u-owner' });
    const url = new URL('https://gateway/api/saved-queries');
    const response = await handleSavedQueries(env, ctx, makeJsonRequest({ ...makeSavedQueryBody(), scope: 'org' }), url);
    expect(response.status).toBe(403);
    // No saved_queries row should exist.
    const rows = await env.DB.prepare("SELECT id FROM saved_queries WHERE title = 'My Query'").all<{ id: string }>();
    expect(rows.results.length).toBe(0);
  });

  test('org admin can create org scope directly (with an org-level data source)', async () => {
    // Org scope requires a base data source at org scope or higher; seed one.
    await seedDataSource({ orgId: 'org-1', projectId: null, scope: 'org' });
    const ctx = makeIdentity({ sub: 'u-admin', organizationRole: 'org:admin' });
    const url = new URL('https://gateway/api/saved-queries');
    // Org-scoped creation passes projectId: null (like the Data Source flow).
    const response = await handleSavedQueries(env, ctx, makeJsonRequest({ ...makeSavedQueryBody(), projectId: null, scope: 'org' }), url);
    expect(response.status).toBe(201);
    const payload = (await response.json()) as { success: boolean; data: { id: string; scope: string } };
    expect(payload.data.scope).toBe('org');
    const rp = await getResourcePermission(env, 'saved_query', payload.data.id);
    expect(rp?.scope).toBe('org');
  });

  test('resolves data_connection_id from the org (project context ignored)', async () => {
    const dcId = await seedDataSource({ orgId: 'org-1', projectId: 'p-1', scope: 'org' });
    const ctx = makeIdentity({ sub: 'u-owner' });
    const url = new URL('https://gateway/api/saved-queries');
    const response = await handleSavedQueries(env, ctx, makeJsonRequest(makeSavedQueryBody()), url);
    const payload = (await response.json()) as { success: boolean; data: { id: string; data_connection_id: string | null } };
    expect(payload.data.data_connection_id).toBe(dcId);
  });

  test('a foreign-org projectId is ignored: the query lands in the caller\'s own org', async () => {
    // Workspace flattening (Batch 1): identity determines the org and
    // `projectId` is ignored, so there is no cross-org creation vector.
    const ctx = makeIdentity({ sub: 'u-foreign', orgId: 'org-2', organizationId: 'org-2', organizationRole: 'org:member' });
    const url = new URL('https://gateway/api/saved-queries');
    const response = await handleSavedQueries(env, ctx, makeJsonRequest(makeSavedQueryBody()), url);
    expect(response.status).toBe(201);
    const payload = (await response.json()) as { success: boolean; data: { id: string } };
    const row = await env.DB.prepare('SELECT org_id AS orgId FROM saved_queries WHERE id = ?')
      .bind(payload.data.id)
      .first<{ orgId: string }>();
    expect(row?.orgId).toBe('org-2');
  });

  test('member can still create a saved query in the project (regression)', async () => {
    await seedMember({ projectId: 'p-1', userId: 'u-member', role: 'member' });
    const ctx = makeIdentity({ sub: 'u-member' });
    const url = new URL('https://gateway/api/saved-queries');
    const response = await handleSavedQueries(env, ctx, makeJsonRequest(makeSavedQueryBody()), url);
    expect(response.status).toBe(201);
  });
});

describe('GET /api/saved-queries — canView filter', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedProject({ orgId: 'org-1', projectId: 'p-2', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
    await seedMember({ projectId: 'p-2', userId: 'u-bystander', role: 'member' });
    await seedMember({ projectId: 'p-1', userId: 'u-other1', role: 'member' });
  });

  test('an org member sees an org-scoped saved query, regardless of which project it is filed under', async () => {
    // Batch 5 (docs §3.1/§7): `project` scope is retired -- filing a query
    // under project p-1 no longer has any bearing on who can see it, so
    // this now needs an explicit org-scope override to be visible to
    // u-other1 at all (the default is personal, owner-only). Needs an
    // org-scope data source too, since canPromoteScope refuses to raise a
    // saved query's scope above its underlying data source's.
    const dcId = await seedDataSource({ orgId: 'org-1', projectId: null, scope: 'org' });
    const create = await handleSavedQueries(env, makeIdentity({ sub: 'u-owner', organizationRole: 'org:admin' }), makeJsonRequest(makeSavedQueryBody({ scope: 'org', dataConnectionId: dcId })), new URL('https://gateway/api/saved-queries'));
    const { id } = ((await create.json()) as { data: { id: string } }).data;

    const list = await handleSavedQueries(env, makeIdentity({ sub: 'u-other1' }), new Request('https://gateway/api/saved-queries'), new URL('https://gateway/api/saved-queries'));
    const payload = (await list.json()) as { data: Array<{ id: string }> };
    expect(payload.data.map((r) => r.id)).toContain(id);
  });

  test('different-project member does not see the query', async () => {
    const create = await handleSavedQueries(env, makeIdentity({ sub: 'u-owner' }), makeJsonRequest(makeSavedQueryBody()), new URL('https://gateway/api/saved-queries'));
    const { id } = ((await create.json()) as { data: { id: string } }).data;

    const list = await handleSavedQueries(env, makeIdentity({ sub: 'u-bystander' }), new Request('https://gateway/api/saved-queries'), new URL('https://gateway/api/saved-queries'));
    const payload = (await list.json()) as { data: Array<{ id: string }> };
    expect(payload.data.map((r) => r.id)).not.toContain(id);
  });

  test('shared_with_users lets a non-member see the query', async () => {
    const create = await handleSavedQueries(env, makeIdentity({ sub: 'u-owner' }), makeJsonRequest(makeSavedQueryBody()), new URL('https://gateway/api/saved-queries'));
    const { id } = ((await create.json()) as { data: { id: string } }).data;

    await handleSavedQuerySharedWith(env, makeIdentity({ sub: 'u-owner' }), id, makeJsonRequest({ sharedWithUsers: ['u-bystander'] }, 'PATCH'));

    const list = await handleSavedQueries(env, makeIdentity({ sub: 'u-bystander' }), new Request('https://gateway/api/saved-queries'), new URL('https://gateway/api/saved-queries'));
    const payload = (await list.json()) as { data: Array<{ id: string }> };
    expect(payload.data.map((r) => r.id)).toContain(id);
  });
});

describe('canPromoteScope — derived-resource constraint', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
  });

  test('creating a saved query with scope above its data source is rejected (400)', async () => {
    // Org admin can pass the org gate, but canPromoteScope must still refuse
    // org scope when the base data source is only personal-scoped (the
    // closest surviving "lower than org" tier now that Batch 5 retired
    // `project` scope -- docs §3.1/§7).
    await seedMember({ projectId: 'p-1', userId: 'u-admin', role: 'member' });
    await seedDataSource({ orgId: 'org-1', projectId: 'p-1', scope: 'personal' });
    const ctx = makeIdentity({ sub: 'u-admin', organizationRole: 'org:admin' });
    const url = new URL('https://gateway/api/saved-queries');
    const response = await handleSavedQueries(env, ctx, makeJsonRequest({ ...makeSavedQueryBody(), scope: 'org' }), url);
    expect(response.status).toBe(400);
    const payload = (await response.json()) as { success: boolean; error: { message: string } };
    expect(payload.error.message).toMatch(/cannot be set to (Org|org) scope/);
  });

  test('promotion request to a scope above the data source is refused at create time', async () => {
    const dcId = await seedDataSource({ orgId: 'org-1', projectId: 'p-1', scope: 'personal' });
    const create = await handleSavedQueries(env, makeIdentity({ sub: 'u-owner' }), makeJsonRequest({ ...makeSavedQueryBody(), dataConnectionId: dcId }), new URL('https://gateway/api/saved-queries'));
    const { id } = ((await create.json()) as { data: { id: string } }).data;

    // Owner (not org admin) requests org promotion — guard must refuse because
    // the base data source is personal scope.
    await expect(
      createPromotionRequest(env, {
        resourceType: 'saved_query',
        resourceId: id,
        orgId: 'org-1',
        requestedBy: 'u-owner',
        requestedScope: 'org'
      })
    ).rejects.toThrow(/cannot be set to Org scope/);
  });

  test('promotion request to an acceptable scope succeeds, and approval updates scope', async () => {
    // Org-scoped data source → query may be promoted to org.
    await seedDataSource({ orgId: 'org-1', projectId: null, scope: 'org' });
    const create = await handleSavedQueries(env, makeIdentity({ sub: 'u-owner' }), makeJsonRequest(makeSavedQueryBody()), new URL('https://gateway/api/saved-queries'));
    const { id } = ((await create.json()) as { data: { id: string } }).data;

    const request = await createPromotionRequest(env, {
      resourceType: 'saved_query',
      resourceId: id,
      orgId: 'org-1',
      requestedBy: 'u-owner',
      requestedScope: 'org'
    });
    expect(request.status).toBe('pending');

    await approvePromotionRequest(env, request.id, 'u-admin', 'ok');
    const rp = await getResourcePermission(env, 'saved_query', id);
    expect(rp?.scope).toBe('org');
  });

  test('approval is refused when the base data source was demoted after the request', async () => {
    const dcId = await seedDataSource({ orgId: 'org-1', projectId: 'p-1', scope: 'org' });
    const create = await handleSavedQueries(env, makeIdentity({ sub: 'u-owner' }), makeJsonRequest({ ...makeSavedQueryBody(), dataConnectionId: dcId }), new URL('https://gateway/api/saved-queries'));
    const { id } = ((await create.json()) as { data: { id: string } }).data;

    // Request org promotion while the data source is org-scoped — passes.
    const request = await createPromotionRequest(env, {
      resourceType: 'saved_query',
      resourceId: id,
      orgId: 'org-1',
      requestedBy: 'u-owner',
      requestedScope: 'org'
    });

    // Now demote the base data source to personal scope (the closest
    // surviving "below org" tier now that Batch 5 retired `project` scope
    // -- docs §3.1/§7).
    await env.DB.prepare(
      "UPDATE resource_permissions SET scope = 'personal' WHERE resource_type = 'data_source' AND resource_id = ?"
    ).bind(dcId).run();

    // Approval must now be refused by the guard.
    await expect(approvePromotionRequest(env, request.id, 'u-admin', 'ok')).rejects.toThrow(/cannot be set to Org scope/);
    const rp = await getResourcePermission(env, 'saved_query', id);
    expect(rp?.scope).toBe('personal');
  });
});

describe('project admin cannot bypass org approval', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-pa', role: 'admin' });
  });

  test('project admin creating org scope directly is rejected with 403', async () => {
    const ctx = makeIdentity({ sub: 'u-pa' });
    const url = new URL('https://gateway/api/saved-queries');
    const response = await handleSavedQueries(env, ctx, makeJsonRequest({ ...makeSavedQueryBody(), scope: 'org' }), url);
    expect(response.status).toBe(403);
  });

  test('project admin can PATCH scope only if they are org admin; otherwise 403', async () => {
    const create = await handleSavedQueries(env, makeIdentity({ sub: 'u-pa' }), makeJsonRequest(makeSavedQueryBody()), new URL('https://gateway/api/saved-queries'));
    const { id } = ((await create.json()) as { data: { id: string } }).data;

    // Project admin (not org admin) tries to set org scope via PATCH.
    const patch = await handleSavedQuery(env, makeIdentity({ sub: 'u-pa' }), id, makeJsonRequest({ scope: 'org' }, 'PATCH'));
    expect(patch.status).toBe(403);
  });
});

describe('single GET / PATCH / DELETE — auth + visibility', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedProject({ orgId: 'org-1', projectId: 'p-2', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
    await seedMember({ projectId: 'p-1', userId: 'u-other1', role: 'member' });
    await seedMember({ projectId: 'p-2', userId: 'u-bystander', role: 'member' });
  });

  test('an org member can GET an org-scoped query, regardless of which project it is filed under', async () => {
    const dcId = await seedDataSource({ orgId: 'org-1', projectId: null, scope: 'org' });
    const create = await handleSavedQueries(env, makeIdentity({ sub: 'u-owner', organizationRole: 'org:admin' }), makeJsonRequest(makeSavedQueryBody({ scope: 'org', dataConnectionId: dcId })), new URL('https://gateway/api/saved-queries'));
    const { id } = ((await create.json()) as { data: { id: string } }).data;
    const res = await handleSavedQuery(env, makeIdentity({ sub: 'u-other1' }), id, new Request('https://gateway/api/saved-queries'));
    expect(res.status).toBe(200);
  });

  test('non-owner org member cannot GET a personal query (404)', async () => {
    const create = await handleSavedQueries(env, makeIdentity({ sub: 'u-owner' }), makeJsonRequest(makeSavedQueryBody()), new URL('https://gateway/api/saved-queries'));
    const { id } = ((await create.json()) as { data: { id: string } }).data;
    const res = await handleSavedQuery(env, makeIdentity({ sub: 'u-bystander' }), id, new Request('https://gateway/api/saved-queries'));
    expect(res.status).toBe(404);
  });

  test('a plain org member (not owner, not admin) can edit an org-scoped query (§3.4)', async () => {
    // Batch 5 retired `project` scope -- team-editable now requires an
    // explicit org-scope query, not just "filed under a shared project."
    const dcId = await seedDataSource({ orgId: 'org-1', projectId: null, scope: 'org' });
    const create = await handleSavedQueries(env, makeIdentity({ sub: 'u-owner', organizationRole: 'org:admin' }), makeJsonRequest(makeSavedQueryBody({ scope: 'org', dataConnectionId: dcId })), new URL('https://gateway/api/saved-queries'));
    const { id } = ((await create.json()) as { data: { id: string } }).data;
    const res = await handleSavedQuery(env, makeIdentity({ sub: 'u-other1' }), id, makeJsonRequest({ title: 'Renamed by teammate' }, 'PATCH'));
    expect(res.status).toBe(200);
  });

  test('owner can PATCH and DELETE; DELETE removes the resource_permissions row', async () => {
    const create = await handleSavedQueries(env, makeIdentity({ sub: 'u-owner' }), makeJsonRequest(makeSavedQueryBody()), new URL('https://gateway/api/saved-queries'));
    const { id } = ((await create.json()) as { data: { id: string } }).data;

    const patch = await handleSavedQuery(env, makeIdentity({ sub: 'u-owner' }), id, makeJsonRequest({ title: 'Renamed' }, 'PATCH'));
    expect(patch.status).toBe(200);

    const del = await handleSavedQuery(env, makeIdentity({ sub: 'u-owner' }), id, new Request('https://gateway/api/saved-queries', { method: 'DELETE' }));
    expect(del.status).toBe(200);
    const rp = await getResourcePermission(env, 'saved_query', id);
    expect(rp).toBeNull();
  });

  // Note: the owner of a resource can always mutate it (subject to
  // the cross-org check in canMutateResource, which is covered
  // elsewhere). The cross-org denial for an owner is the same
  // outcome as for a non-owner in the new model (canMutateResource's
  // cross-org check fires before the ownership check), so this
  // scenario doesn't have a separate test of its own.
});

describe('backfilled personal queries remain owner-only', () => {
  test('migration backfills owner as personal, and canView is owner-only', async () => {
    // Simulate a pre-Batch-3 row (insert directly, no resource_permissions).
    const now = new Date().toISOString();
    await env.DB.prepare(
      'INSERT INTO saved_queries (id, org_id, user_id, title, description, database_name, sql_text, params_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
      .bind('sq-legacy', 'org-1', 'u-owner', 'Legacy', '', null, 'SELECT 1', null, now, now)
      .run();

    // Run only the backfill INSERT (the migration's ALTER TABLE already ran in
    // applyMigrations; re-running it would fail on the duplicate column). This
    // exercises the backfill's owner/scope mapping + idempotency.
    const backfillInsert = `INSERT INTO resource_permissions (
      id, resource_type, resource_id, org_id, owner_user_id,
      scope, shared_with_users,
      promoted_by, promoted_at, created_at, updated_at
    )
    SELECT
      lower(hex(randomblob(16)) || hex(randomblob(16))) AS id,
      'saved_query' AS resource_type,
      sq.id AS resource_id,
      sq.org_id,
      sq.user_id AS owner_user_id,
      'personal' AS scope,
      '[]' AS shared_with_users,
      NULL AS promoted_by,
      NULL AS promoted_at,
      COALESCE(sq.created_at, datetime('now')) AS created_at,
      COALESCE(sq.updated_at, datetime('now')) AS updated_at
    FROM saved_queries sq
    WHERE NOT EXISTS (
      SELECT 1 FROM resource_permissions rp
      WHERE rp.resource_type = 'saved_query' AND rp.resource_id = sq.id
    )`;
    sqlite.exec(backfillInsert);

    const rp = await getResourcePermission(env, 'saved_query', 'sq-legacy');
    expect(rp?.scope).toBe('personal');
    expect(rp?.ownerUserId).toBe('u-owner');

    // Owner sees it.
    const ownerView = {
      identity: { sub: 'u-owner', orgId: 'org-1', organizationRole: 'org:member', platformRole: 'user' as const }
    };
    expect(canView(ownerView, rp!)).toBe(true);

    // A different user does not.
    const otherView = {
      identity: { sub: 'u-other1', orgId: 'org-1', organizationRole: 'org:member', platformRole: 'user' as const }
    };
    expect(canView(otherView, rp!)).toBe(false);
  });
});
