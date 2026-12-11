// Integration tests for the data-connection API surface and the
// data_source scope-change hook. Uses bun:sqlite as a D1 stand-in
// (same harness style as src/permissions/integration.test.ts).
//
// What this covers for Batch 2 + Batch 5 + cleanup Batch 4:
//   - POST /api/data-connections writes the matching resource_permissions
//     row, always scope === 'org'. There is no `project_id` anywhere
//     (docs/chainlake-permission-model.md §3.1/§7). Part 2.1 invariant.
//   - POST /api/data-connections rejects (403) a non-admin trying to
//     create an org-level connection directly (Part 1).
//   - Batch 5 removed the data_source scope-change hook along with
//     data_connections.project_id: scope changes only touch
//     resource_permissions (Part 2.2 retired).
//   - GET /api/data-connections filters via canView. With project scope
//     retired, the visible-audience guarantee now lives in canView alone;
//     the integration tests pin the cross-cutting case where
//     shared_with_users is the only path to a personal-scope resource
//     (Part 2.5).
//   - PATCH shared-with updates the arrays, writes the audit row, and
//     honors the §3.4 "team-shared means team-editable" rule + the §4
//     viewer write-block (Part 2.4 + Batch 5).

import { Database } from 'bun:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import {
  handleDataConnections,
  handleDirectScopeChange,
  handleSharedWith,
  updateConnectionHandler,
  deleteConnectionHandler,
  registerDataConnectionDependentChecker,
  __resetDataConnectionDependentCheckersForTesting as _resetConnCheckers
} from './data-connections';
import { ensureSavedQueryConnectionDependencyRegistered } from './saved-queries';
import { __resetScopeChangeHooksForTesting as _reset } from '../permissions/scope-change-hooks';
import {
  getResourcePermission,
  updateScope,
  upsertResourcePermission,
  createPromotionRequest,
  approvePromotionRequest
} from '../permissions';
import type { Env, Identity } from '../types';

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
  // Re-register the hook for the fresh DB. The module-level singleton
  // would otherwise survive across tests and point at a stale DB.
  _reset();
});

afterEach(() => {
  _reset();
  sqlite.close();
});

async function seedProject(_opts: {
  orgId: string;
  projectId: string;
  createdBy: string;
}): Promise<void> {
  // No-op: `projects` table dropped by migrations/0055_workspace_flattening.sql.
}

async function seedMember(_opts: {
  projectId: string;
  userId: string;
  role: 'admin' | 'member' | 'viewer';
}): Promise<void> {
  // No-op: `project_members` table dropped by migrations/0055_workspace_flattening.sql.
}

function makeIdentity(overrides: Partial<Identity> = {}): Identity {
  return {
    sub: overrides.sub ?? 'u-actor',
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

function getListUrl(projectId?: string): URL {
  return new URL(
    `https://gateway/api/data-connections${projectId ? `?projectId=${projectId}` : ''}`
  );
}

describe('POST /api/data-connections — permission gating', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
  });

  test('create returns an org-level connection with no project key', async () => {
    // Cleanup Batch 4: `project_id` is gone from the request and the
    // response. Connections are org-level rows; resource_permissions.scope
    // is always 'org'.
    const ctx = makeIdentity({ sub: 'u-owner', organizationRole: 'org:admin' });
    const url = new URL('https://gateway/api/data-connections');
    const response = await handleDataConnections(
      env,
      ctx,
      makeJsonRequest({
        name: 'My DB',
        db_type: 'clickhouse',
        config: { host: 'localhost', port: 8123 }
      }),
      url
    );
    expect(response.status).toBe(201);

    const payload = (await (response as Response).json()) as {
      success: boolean;
      data: { id: string; scope: string; created_by: string };
    };
    expect(payload.data).not.toHaveProperty('project_id');
    expect(payload.data.scope).toBe('org');
    expect(payload.data.created_by).toBe('u-owner');

    // The matching resource_permissions row exists.
    const rp = await getResourcePermission(env, 'data_source', payload.data.id);
    expect(rp?.scope).toBe('org');
    expect(rp?.ownerUserId).toBe('u-owner');
    expect(rp?.sharedWithUsers).toEqual([]);
  });

  test('ordinary member (non-admin) cannot create a data source', async () => {
    // Tightened: creation is Org-Admin-only. A plain member cannot
    // self-serve a connection.
    const ctx = makeIdentity({ sub: 'u-owner' });
    const url = new URL('https://gateway/api/data-connections');
    const response = await handleDataConnections(
      env,
      ctx,
      makeJsonRequest({
        name: 'Sneaky DB',
        db_type: 'clickhouse',
        config: {}
      }),
      url
    );
    expect(response.status).toBe(403);
    const payload = (await response.json()) as { error: { message: string } };
    expect(payload.error.message).toMatch(/Only an Org Admin can create data sources/i);

    const rows = await env.DB.prepare(
      "SELECT id FROM data_connections WHERE name = 'Sneaky DB'"
    ).all<{ id: string }>();
    expect(rows.results.length).toBe(0);
  });

  test('non-org-admin cannot create a data source', async () => {
    const ctx = makeIdentity({ sub: 'u-pa' });
    const response = await handleDataConnections(
      env,
      ctx,
      makeJsonRequest({
        name: 'PA Sneaky DB',
        db_type: 'clickhouse',
        config: {}
      }),
      new URL('https://gateway/api/data-connections')
    );
    expect(response.status).toBe(403);
  });

  test('ordinary member creating org-level directly is rejected with 403', async () => {
    const ctx = makeIdentity({ sub: 'u-owner' });
    const url = new URL('https://gateway/api/data-connections');
    const response = await handleDataConnections(
      env,
      ctx,
      makeJsonRequest({
        name: 'Org DB',
        db_type: 'clickhouse',
        config: {}
      }),
      url
    );
    expect(response.status).toBe(403);

    // The 403 path must not have created a data_connections row.
    const rows = await env.DB.prepare("SELECT id FROM data_connections WHERE name = 'Org DB'").all<{
      id: string;
    }>();
    expect(rows.results.length).toBe(0);
  });

  test('org admin creating org-level succeeds and writes scope=org', async () => {
    const ctx = makeIdentity({ sub: 'u-admin', organizationRole: 'org:admin' });
    const url = new URL('https://gateway/api/data-connections');
    const response = await handleDataConnections(
      env,
      ctx,
      makeJsonRequest({
        name: 'Org DB',
        db_type: 'clickhouse',
        config: {}
      }),
      url
    );
    expect(response.status).toBe(201);

    const payload = (await response.json()) as {
      success: boolean;
      data: { id: string; scope: string };
    };
    expect(payload.data.scope).toBe('org');
    expect(payload.data).not.toHaveProperty('project_id');

    const rp = await getResourcePermission(env, 'data_source', payload.data.id);
    expect(rp?.scope).toBe('org');
  });

  test('project admin (not org admin) is denied org-level creation', async () => {
    // Tightened: creation is Org-Admin-only at any scope. A Project Admin
    // is treated like any other non-admin — they cannot create a data
    // source at all (neither project nor org scope). The gate aligns with
    // `canPromote` in src/permissions/can-promote.ts (targetScope === 'org'
    // requires `org:admin`).
    await seedMember({ projectId: 'p-1', userId: 'u-pa', role: 'admin' });
    const ctx = makeIdentity({ sub: 'u-pa' });
    const url = new URL('https://gateway/api/data-connections');
    const response = await handleDataConnections(
      env,
      ctx,
      makeJsonRequest({
        name: 'Cross-org DB',
        db_type: 'clickhouse',
        config: {}
      }),
      url
    );
    expect(response.status).toBe(403);
    const payload = (await response.json()) as { success: boolean; error: { message: string } };
    expect(payload.error.message).toMatch(/Org Admin/i);
    expect(payload.error.message).not.toMatch(/Project Admin/i);

    // And no data_connections row was created.
    const rows = await env.DB.prepare(
      "SELECT id FROM data_connections WHERE name = 'Cross-org DB'"
    ).all<{ id: string }>();
    expect(rows.results.length).toBe(0);
  });

  test('ordinary member (not org admin) is denied org-level creation', async () => {
    // Sanity check on the same gate: an unrelated user with no admin
    // role anywhere is obviously denied. Catches a future regression
    // where the gate is loosened the other way.
    await seedMember({ projectId: 'p-1', userId: 'u-mem', role: 'member' });
    const ctx = makeIdentity({ sub: 'u-mem' });
    const url = new URL('https://gateway/api/data-connections');
    const response = await handleDataConnections(
      env,
      ctx,
      makeJsonRequest({
        name: 'Member Sneak',
        db_type: 'clickhouse',
        config: {}
      }),
      url
    );
    expect(response.status).toBe(403);
  });

  test('viewer (non-admin) cannot create a data source (403)', async () => {
    // With the Org-Admin-only gate, a viewer is rejected before the
    // viewer-specific write check is ever reached.
    await seedProject({ orgId: 'org-1', projectId: 'p-viewer', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-viewer', userId: 'u-viewer', role: 'viewer' });
    const response = await handleDataConnections(
      env,
      makeIdentity({ sub: 'u-viewer' }),
      makeJsonRequest({
        name: 'Blocked DB',
        db_type: 'clickhouse',
        config: {}
      }),
      new URL('https://gateway/api/data-connections')
    );
    expect(response.status).toBe(403);
    const payload = (await response.json()) as { error: { message: string } };
    expect(payload.error.message).toMatch(/Only an Org Admin can create data sources/i);
  });

  test('ordinary member can no longer create a data source in the project (new rule — regression guard)', async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-m', createdBy: 'u-member' });
    await seedMember({ projectId: 'p-m', userId: 'u-member', role: 'member' });
    const response = await handleDataConnections(
      env,
      makeIdentity({ sub: 'u-member' }),
      makeJsonRequest({
        name: 'Member DB',
        db_type: 'clickhouse',
        config: {}
      }),
      new URL('https://gateway/api/data-connections')
    );
    expect(response.status).toBe(403);
  });
});

describe('data_source scope-change hook', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
  });

  test('promoting a legacy personal connection to org updates the permission row', async () => {
    // Batch 5 dropped data_connections.project_id and the data_source
    // scope-change hook with it: promotion only touches resource_permissions.
    // Seed a legacy personal-scoped row directly and promote it.
    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO data_connections (id, org_id, name, db_type, config_json, created_by, created_at, updated_at) VALUES (?, 'org-1', 'Legacy DB', 'clickhouse', '{}', 'u-owner', ?, ?)"
    )
      .bind(id, now, now)
      .run();
    await upsertResourcePermission(env, {
      resourceType: 'data_source',
      resourceId: id,
      orgId: 'org-1',
      ownerUserId: 'u-owner',
      scope: 'personal'
    });

    // Org admin promotes to org.
    await updateScope(env, 'data_source', id, { targetScope: 'org', actorUserId: 'u-admin' });

    const rp = await getResourcePermission(env, 'data_source', id);
    expect(rp?.scope).toBe('org');
  });

  test('downgrading an org connection to personal updates the permission row', async () => {
    // Create as org scope.
    const create = await handleDataConnections(
      env,
      makeIdentity({ sub: 'u-admin', organizationRole: 'org:admin' }),
      makeJsonRequest({
        name: 'Org DB',
        db_type: 'clickhouse',
        config: {}
      }),
      new URL('https://gateway/api/data-connections')
    );
    const { id } = ((await create.json()) as { data: { id: string } }).data;

    await updateScope(env, 'data_source', id, { targetScope: 'personal', actorUserId: 'u-admin' });
    const rp = await getResourcePermission(env, 'data_source', id);
    expect(rp?.scope).toBe('personal');
  });

  test('promotion-request approval chain also syncs the data_connections row', async () => {
    const create = await handleDataConnections(
      env,
      makeIdentity({ sub: 'u-owner', organizationRole: 'org:admin' }),
      makeJsonRequest({
        name: 'DB',
        db_type: 'clickhouse',
        config: {}
      }),
      new URL('https://gateway/api/data-connections')
    );
    const { id } = ((await create.json()) as { data: { id: string } }).data;

    // Owner requests org promotion.
    const request = await createPromotionRequest(env, {
      resourceType: 'data_source',
      resourceId: id,
      orgId: 'org-1',
      requestedBy: 'u-owner',
      requestedScope: 'org'
    });
    // Org admin approves.
    await approvePromotionRequest(env, request.id, 'u-admin', 'ok');

    const rp = await getResourcePermission(env, 'data_source', id);
    expect(rp?.scope).toBe('org');
  });

  test('scope change still lands when the data_connections row is missing (no sync hook)', async () => {
    // Batch 5 removed the data_source scope-change hook along with
    // data_connections.project_id, so the permission update is
    // self-contained: deleting the data_connections row no longer fails
    // the scope change.
    const create = await handleDataConnections(
      env,
      makeIdentity({ sub: 'u-owner', organizationRole: 'org:admin' }),
      makeJsonRequest({
        name: 'DB',
        db_type: 'clickhouse',
        config: {}
      }),
      new URL('https://gateway/api/data-connections')
    );
    const { id } = ((await create.json()) as { data: { id: string } }).data;

    // Remove the data_connections row but keep the resource_permissions row.
    await env.DB.prepare('DELETE FROM data_connections WHERE id = ?').bind(id).run();

    await updateScope(env, 'data_source', id, { targetScope: 'org', actorUserId: 'u-admin' });

    // resource_permissions was updated.
    const rp = await getResourcePermission(env, 'data_source', id);
    expect(rp?.scope).toBe('org');
  });
});

describe('GET /api/data-connections — canView filter', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedProject({ orgId: 'org-1', projectId: 'p-2', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
    await seedMember({ projectId: 'p-2', userId: 'u-bystander', role: 'member' });
  });

  test('org member sees org-level connections in the list', async () => {
    // Seed one project + one org-level.
    await handleDataConnections(
      env,
      makeIdentity({ sub: 'u-owner', organizationRole: 'org:admin' }),
      makeJsonRequest({
        name: 'Proj DB',
        db_type: 'clickhouse',
        config: { host: 'proj.example.com' }
      }),
      new URL('https://gateway/api/data-connections')
    );
    await handleDataConnections(
      env,
      makeIdentity({ sub: 'u-admin', organizationRole: 'org:admin' }),
      makeJsonRequest({
        name: 'Org DB',
        db_type: 'clickhouse',
        config: { host: 'org.example.com' }
      }),
      new URL('https://gateway/api/data-connections')
    );

    const list = await handleDataConnections(
      env,
      makeIdentity({ sub: 'u-owner' }),
      new Request('https://gateway/api/data-connections'),
      getListUrl('p-1')
    );
    const payload = (await list.json()) as { data: Array<{ name: string }> };
    const names = payload.data.map((r) => r.name).sort();
    expect(names).toEqual(['Org DB', 'Proj DB']);
  });

  test('shared_with_users lets an unrelated org member see a personal-scope connection (and is the only way to do so once project scope is gone)', async () => {
    // Batch 5 retired `project` scope (docs §3.1/§7), so "non-member of the
    // owning project" is no longer a meaningful visibility concept. The
    // analogous cross-cutting grant that survives is `shared_with_users` on
    // a personal-scope resource: a personal resource is only visible to its
    // owner, so the only path for another org member to see it is via
    // shared_with_users (can-view rule 1).
    //
    // We create a normal org-scope connection, then rewrite the permission
    // row to 'personal' (matching the legitimate scope a creator would have
    // chosen if they didn't intend it as org-wide). The owner can still
    // share it via handleSharedWith; that grant then opens visibility to
    // the sharee through the listing endpoint.
    const create = await handleDataConnections(
      env,
      makeIdentity({ sub: 'u-owner', organizationRole: 'org:admin' }),
      makeJsonRequest({
        name: 'Shared DB',
        db_type: 'clickhouse',
        config: {}
      }),
      new URL('https://gateway/api/data-connections')
    );
    const { id } = ((await create.json()) as { data: { id: string } }).data;
    await env.DB.prepare(
      "UPDATE resource_permissions SET scope = 'personal' WHERE resource_type = 'data_source' AND resource_id = ?"
    )
      .bind(id)
      .run();

    // u-bystander is in p-2 (and therefore in the same org as the connection)
    // but is neither the owner nor in shared_with_users yet. Personal scope
    // hides it from them entirely.
    const listBefore = await handleDataConnections(
      env,
      makeIdentity({ sub: 'u-bystander' }),
      new Request('https://gateway/api/data-connections'),
      new URL('https://gateway/api/data-connections')
    );
    const payloadBefore = (await listBefore.json()) as { data: Array<{ name: string }> };
    expect(payloadBefore.data.map((r) => r.name)).not.toContain('Shared DB');

    // Owner shares with u-bystander.
    await handleSharedWith(
      env,
      makeIdentity({ sub: 'u-owner', organizationRole: 'org:admin' }),
      id,
      makeJsonRequest({ sharedWithUsers: ['u-bystander'] }, 'PATCH')
    );

    // Now u-bystander lists and should see the share (can-view rule 1
    // beats the personal-scope "owner only" rule).
    const list = await handleDataConnections(
      env,
      makeIdentity({ sub: 'u-bystander' }),
      new Request('https://gateway/api/data-connections'),
      new URL('https://gateway/api/data-connections')
    );
    const payload = (await list.json()) as { data: Array<{ name: string; id: string }> };
    expect(payload.data.map((r) => r.name)).toContain('Shared DB');

    // A user in the same org who is NOT in shared_with_users still does NOT
    // see the personal-scope connection (the personal rule denies them).
    const outsider = makeIdentity({ sub: 'u-stranger' });
    const list2 = await handleDataConnections(
      env,
      outsider,
      new Request('https://gateway/api/data-connections'),
      new URL('https://gateway/api/data-connections')
    );
    const payload2 = (await list2.json()) as { data: Array<{ name: string }> };
    expect(payload2.data.map((r) => r.name)).not.toContain('Shared DB');
  });

  test('an org admin can promote to platform (top of the hierarchy)', async () => {
    // No platform tier anymore: org admins promote to platform scope
    // directly.
    const create = await handleDataConnections(
      env,
      makeIdentity({ sub: 'u-admin', organizationRole: 'org:admin', platformRole: 'user' }),
      makeJsonRequest({
        name: 'Org DB',
        db_type: 'clickhouse',
        config: {}
      }),
      new URL('https://gateway/api/data-connections')
    );
    const { id } = ((await create.json()) as { data: { id: string } }).data;

    const orgAdminPromote = await handleDirectScopeChange(
      env,
      makeIdentity({ sub: 'u-admin', organizationRole: 'org:admin', platformRole: 'user' }),
      id,
      makeJsonRequest({ targetScope: 'platform' })
    );
    expect(orgAdminPromote.status).toBe(200);

    const rp = await getResourcePermission(env, 'data_source', id);
    expect(rp?.scope).toBe('platform');
  });

  test('an org member cannot promote to platform (403)', async () => {
    const create = await handleDataConnections(
      env,
      makeIdentity({ sub: 'u-admin', organizationRole: 'org:admin', platformRole: 'user' }),
      makeJsonRequest({
        name: 'Member DB',
        db_type: 'clickhouse',
        config: {}
      }),
      new URL('https://gateway/api/data-connections')
    );
    const { id } = ((await create.json()) as { data: { id: string } }).data;

    const promote = await handleDirectScopeChange(
      env,
      makeIdentity({ sub: 'u-member', organizationRole: 'org:member', platformRole: 'user' }),
      id,
      makeJsonRequest({ targetScope: 'platform' })
    );
    expect(promote.status).toBe(403);

    const rp = await getResourcePermission(env, 'data_source', id);
    expect(rp?.scope).not.toBe('platform');
  });

  test('platform-scoped data source (created outside the API) is visible to every authenticated user', async () => {
    // Platform-scoped resources cannot be produced through any product UI —
    // they are created via migration / manual ops only. Simulate that by
    // inserting a data_connections row and its platform-scoped permission
    // record directly.
    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO data_connections (id, org_id, name, db_type, config_json, created_by, created_at, updated_at) VALUES (?, 'org-1', 'Platform DB', 'clickhouse', '{}', 'u-platform', ?, ?)"
    )
      .bind(id, now, now)
      .run();
    await upsertResourcePermission(env, {
      resourceType: 'data_source',
      resourceId: id,
      orgId: 'org-1',
      ownerUserId: 'u-platform',
      scope: 'platform'
    });

    // A user from a completely different org still sees the platform-scoped
    // row (platform scope is universally visible).
    const cross = makeIdentity({ sub: 'u-cross', orgId: 'org-2', organizationId: 'org-2' });
    const list = await handleDataConnections(
      env,
      cross,
      new Request('https://gateway/api/data-connections'),
      new URL('https://gateway/api/data-connections')
    );
    const payload = (await list.json()) as { data: Array<{ name: string }> };
    expect(payload.data.map((r) => r.name)).toContain('Platform DB');
  });
});

describe('PATCH /api/permissions/resources/data_source/:id/shared-with', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
  });

  test('owner can set shared_with_users; non-owner without admin role gets 403', async () => {
    const create = await handleDataConnections(
      env,
      makeIdentity({ sub: 'u-owner', organizationRole: 'org:admin' }),
      makeJsonRequest({
        name: 'DB',
        db_type: 'clickhouse',
        config: {}
      }),
      new URL('https://gateway/api/data-connections')
    );
    const { id } = ((await create.json()) as { data: { id: string } }).data;

    const response = await handleSharedWith(
      env,
      makeIdentity({ sub: 'u-owner', organizationRole: 'org:admin' }),
      id,
      makeJsonRequest({ sharedWithUsers: ['u-x', 'u-y'] }, 'PATCH')
    );
    expect(response.status).toBe(200);

    const rp = await getResourcePermission(env, 'data_source', id);
    expect(rp?.sharedWithUsers).toEqual(['u-x', 'u-y']);

    // Audit row written.
    const audit = await env.DB.prepare(
      "SELECT COUNT(*) AS c FROM permission_audit_log WHERE resource_id = ? AND action = 'shared_with_changed'"
    )
      .bind(id)
      .first<{ c: number }>();
    expect(audit?.c).toBe(1);
  });

  test('cross-org actor (no grant in the owning org) cannot edit shared-with (404)', async () => {
    // docs §3.4: the denial invariant is the cross-org check -- an actor with
    // NO grant in the resource's owning org never gets to mutate it,
    // no matter what role they hold in some other org. The shared-with
    // handler returns 404 from its resource-scoping check (same
    // shape as `loadVisibleDashboard` in dashboard.ts) -- a foreign
    // org actor cannot tell whether the resource exists, by design.
    const create = await handleDataConnections(
      env,
      makeIdentity({ sub: 'u-owner', organizationRole: 'org:admin' }),
      makeJsonRequest({
        name: 'DB',
        db_type: 'clickhouse',
        config: {}
      }),
      new URL('https://gateway/api/data-connections')
    );
    const { id } = ((await create.json()) as { data: { id: string } }).data;

    const outsider = makeIdentity({
      sub: 'u-foreign',
      orgId: 'org-2',
      organizationId: 'org-2',
      organizationRole: 'org:admin'
    });
    const response = await handleSharedWith(
      env,
      outsider,
      id,
      makeJsonRequest({ sharedWithUsers: ['u-x'] }, 'PATCH')
    );
    expect(response.status).toBe(404);
  });

  test('non-owner org member can edit shared-with on a team-shared resource (§3.4 "team-shared means team-editable")', async () => {
    // docs §3.4 + §1: an `org:member` of the owning org can edit
    // shared-with on an org-scoped resource. The meaningful split is
    // "same-org member (allowed)" vs "cross-org actor (denied)".
    const create = await handleDataConnections(
      env,
      makeIdentity({ sub: 'u-owner', organizationRole: 'org:admin' }),
      makeJsonRequest({
        name: 'DB',
        db_type: 'clickhouse',
        config: {}
      }),
      new URL('https://gateway/api/data-connections')
    );
    const { id } = ((await create.json()) as { data: { id: string } }).data;

    const member = makeIdentity({ sub: 'u-stranger', organizationRole: 'org:member' });
    const response = await handleSharedWith(
      env,
      member,
      id,
      makeJsonRequest({ sharedWithUsers: ['u-x'] }, 'PATCH')
    );
    expect(response.status).toBe(200);

    const rp = await getResourcePermission(env, 'data_source', id);
    expect(rp?.sharedWithUsers).toEqual(['u-x']);
  });

  test('org admin can edit sharing without being the owner', async () => {
    const create = await handleDataConnections(
      env,
      makeIdentity({ sub: 'u-owner', organizationRole: 'org:admin' }),
      makeJsonRequest({
        name: 'DB',
        db_type: 'clickhouse',
        config: {}
      }),
      new URL('https://gateway/api/data-connections')
    );
    const { id } = ((await create.json()) as { data: { id: string } }).data;

    const response = await handleSharedWith(
      env,
      makeIdentity({ sub: 'u-admin', organizationRole: 'org:admin' }),
      id,
      makeJsonRequest({ sharedWithUsers: ['u-x'] }, 'PATCH')
    );
    expect(response.status).toBe(200);
  });
});

async function getLastConnectionId(env: Env): Promise<{ id: string } | undefined> {
  const row = await env.DB.prepare(
    'SELECT id FROM data_connections ORDER BY created_at DESC LIMIT 1'
  ).first<{ id: string }>();
  return row ?? undefined;
}

describe('PATCH /api/data-connections/:id — Org-Admin-only edit', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
  });

  async function createOrgConnection(
    overrides: Partial<{ name: string; db_type: string; config: Record<string, unknown> }> = {}
  ): Promise<string> {
    const create = await handleDataConnections(
      env,
      makeIdentity({ sub: 'u-admin', organizationRole: 'org:admin' }),
      makeJsonRequest({
        name: overrides.name ?? 'Org DB',
        db_type: overrides.db_type ?? 'clickhouse',
        config: overrides.config ?? { host: 'localhost', port: 8123 }
      }),
      new URL('https://gateway/api/data-connections')
    );
    expect(create.status).toBe(201);
    return ((await create.json()) as { data: { id: string } }).data.id;
  }

  test('org admin can edit name, db_type, and config', async () => {
    const id = await createOrgConnection({ name: 'Before', config: { host: 'old', port: 8123 } });
    // Backdate updated_at so the subsequent PATCH deterministically advances it
    // (create and PATCH otherwise land in the same millisecond).
    await env.DB.prepare(
      "UPDATE data_connections SET updated_at = '2000-01-01T00:00:00Z' WHERE id = ?"
    )
      .bind(id)
      .run();

    const response = await updateConnectionHandler(
      env,
      makeIdentity({ sub: 'u-admin', organizationRole: 'org:admin' }),
      id,
      makeJsonRequest(
        { name: 'After', db_type: 'postgres', config: { host: 'new', port: 5432 } },
        'PATCH'
      )
    );
    expect(response.status).toBe(200);

    const payload = (await response.json()) as {
      data: {
        id: string;
        name: string;
        db_type: string;
        config: Record<string, unknown>;
        scope: string;
        created_by: string;
        created_at: string;
        updated_at: string;
      };
    };
    // Response shape matches the GET list item (rowToResponse).
    expect(payload.data.id).toBe(id);
    expect(payload.data.name).toBe('After');
    expect(payload.data.db_type).toBe('postgres');
    expect(payload.data.config).toEqual({ host: 'new', port: 5432 });
    expect(payload.data.created_by).toBe('u-admin');
    expect(payload.data.scope).toBe('org');
    expect(payload.data).not.toHaveProperty('project_id');
    // updated_at advanced past the backdated value; created_at / id / org_id untouched.
    expect(payload.data.updated_at > '2000-01-01T00:00:00Z').toBe(true);
    expect(payload.data.created_at).toBeTruthy();

    const row = await env.DB.prepare(
      'SELECT name, db_type, config_json AS configJson FROM data_connections WHERE id = ?'
    )
      .bind(id)
      .first<{ name: string; db_type: string; configJson: string }>();
    expect(row?.name).toBe('After');
    expect(row?.db_type).toBe('postgres');
    expect(row?.configJson).toBe(JSON.stringify({ host: 'new', port: 5432 }));
  });

  test('ordinary member (non-admin) is rejected with 403', async () => {
    const id = await createOrgConnection();
    const response = await updateConnectionHandler(
      env,
      makeIdentity({ sub: 'u-owner' }),
      id,
      makeJsonRequest({ name: 'Hacked' }, 'PATCH')
    );
    expect(response.status).toBe(403);
    const payload = (await response.json()) as { error: { message: string } };
    expect(payload.error.message).toMatch(/Only an Org Admin can edit data sources/i);

    // Name was NOT changed.
    const row = await env.DB.prepare('SELECT name FROM data_connections WHERE id = ?')
      .bind(id)
      .first<{ name: string }>();
    expect(row?.name).toBe('Org DB');
  });

  test('historical connection created by a non-admin can no longer be edited by that creator (§3)', async () => {
    // Simulate a pre-tightening connection owned by a plain member.
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    await env.DB.prepare(
      "INSERT INTO data_connections (id, org_id, name, db_type, config_json, created_by, created_at, updated_at) VALUES (?, 'org-1', 'Legacy DB', 'clickhouse', '{}', 'u-historical', ?, ?)"
    )
      .bind(id, now, now)
      .run();
    await upsertResourcePermission(env, {
      resourceType: 'data_source',
      resourceId: id,
      orgId: 'org-1',
      ownerUserId: 'u-historical',
      scope: 'org'
    });

    // The original (non-admin) creator is now denied.
    const denied = await updateConnectionHandler(
      env,
      makeIdentity({ sub: 'u-historical' }),
      id,
      makeJsonRequest({ name: 'Legacy Renamed' }, 'PATCH')
    );
    expect(denied.status).toBe(403);

    // But an Org Admin can still edit it (read path unaffected).
    const allowed = await updateConnectionHandler(
      env,
      makeIdentity({ sub: 'u-admin', organizationRole: 'org:admin' }),
      id,
      makeJsonRequest({ name: 'Legacy Renamed' }, 'PATCH')
    );
    expect(allowed.status).toBe(200);
    const row = await env.DB.prepare('SELECT name FROM data_connections WHERE id = ?')
      .bind(id)
      .first<{ name: string }>();
    expect(row?.name).toBe('Legacy Renamed');
  });

  test('immutable columns (id/org_id/created_by/created_at) in the body are ignored', async () => {
    const id = await createOrgConnection();
    const orig = await env.DB.prepare(
      'SELECT org_id AS orgId, created_by AS createdBy, created_at AS createdAt FROM data_connections WHERE id = ?'
    )
      .bind(id)
      .first<{ orgId: string; createdBy: string | null; createdAt: string }>();

    // Attempt to reparent / re-scope / rewrite provenance via the edit body.
    const response = await updateConnectionHandler(
      env,
      makeIdentity({ sub: 'u-admin', organizationRole: 'org:admin' }),
      id,
      makeJsonRequest(
        {
          name: 'Reparented',
          id: 'evil-id',
          org_id: 'org-2',
          created_by: 'evil',
          created_at: '2000-01-01T00:00:00Z'
        },
        'PATCH'
      )
    );
    expect(response.status).toBe(200);

    const after = await env.DB.prepare(
      'SELECT org_id AS orgId, created_by AS createdBy, created_at AS createdAt, name FROM data_connections WHERE id = ?'
    )
      .bind(id)
      .first<{ orgId: string; createdBy: string | null; createdAt: string; name: string }>();
    // All provenance columns unchanged.
    expect(after?.orgId).toBe(orig?.orgId);
    expect(after?.createdBy).toBe(orig?.createdBy);
    expect(after?.createdAt).toBe(orig?.createdAt);
    // Only name was honored.
    expect(after?.name).toBe('Reparented');
  });

  test('PATCH on a non-existent connection returns 404', async () => {
    const response = await updateConnectionHandler(
      env,
      makeIdentity({ sub: 'u-admin', organizationRole: 'org:admin' }),
      'does-not-exist',
      makeJsonRequest({ name: 'X' }, 'PATCH')
    );
    expect(response.status).toBe(404);
  });

  test('PATCH with invalid JSON body returns 400', async () => {
    const id = await createOrgConnection();
    const bad = new Request('https://gateway/api/test', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: '{ not json'
    });
    const response = await updateConnectionHandler(
      env,
      makeIdentity({ sub: 'u-admin', organizationRole: 'org:admin' }),
      id,
      bad
    );
    expect(response.status).toBe(400);
  });

  test('partial update: providing only config leaves name and db_type unchanged', async () => {
    const id = await createOrgConnection({ name: 'Keep Name', db_type: 'mysql' });
    const response = await updateConnectionHandler(
      env,
      makeIdentity({ sub: 'u-admin', organizationRole: 'org:admin' }),
      id,
      makeJsonRequest({ config: { host: 'patched' } }, 'PATCH')
    );
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      data: { name: string; db_type: string; config: Record<string, unknown> };
    };
    expect(payload.data.name).toBe('Keep Name');
    expect(payload.data.db_type).toBe('mysql');
    expect(payload.data.config).toEqual({ host: 'patched' });
  });
});

describe('DELETE /api/data-connections/:id (with dependency check + same-org dedup)', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    _resetConnCheckers();
  });
  afterEach(() => {
    _resetConnCheckers();
  });

  async function createConnection(
    name: string,
    config: Record<string, unknown>,
    dbType = 'clickhouse'
  ): Promise<string> {
    const response = await handleDataConnections(
      env,
      makeIdentity({ sub: 'u-admin', organizationRole: 'org:admin' }),
      makeJsonRequest({ name, db_type: dbType, config }),
      new URL('https://gateway/api/data-connections')
    );
    expect(response.status).toBe(201);
    return ((await response.json()) as { data: { id: string } }).data.id;
  }

  test('Org Admin deletes a connection with no dependents and its permission row', async () => {
    const id = await createConnection('To Delete', { host: 'delete.example.com' });
    const response = await deleteConnectionHandler(
      env,
      makeIdentity({ sub: 'u-admin', organizationRole: 'org:admin' }),
      id
    );
    expect(response.status).toBe(200);

    const row = await env.DB.prepare('SELECT id FROM data_connections WHERE id = ?')
      .bind(id)
      .first<{ id: string }>();
    expect(row).toBeNull();
    const rp = await getResourcePermission(env, 'data_source', id);
    expect(rp).toBeNull();
  });

  test('non-Org-Admin (member) is refused with 403', async () => {
    const id = await createConnection('Protected', { host: 'protected.example.com' });
    const response = await deleteConnectionHandler(
      env,
      makeIdentity({ sub: 'u-member', organizationRole: 'org:member' }),
      id
    );
    expect(response.status).toBe(403);
    const payload = (await response.json()) as { error: { message: string } };
    expect(payload.error.message).toMatch(/Only an Org Admin/i);
    const row = await env.DB.prepare('SELECT id FROM data_connections WHERE id = ?')
      .bind(id)
      .first<{ id: string }>();
    expect(row).not.toBeNull();
  });

  test('deletion is refused (409) when a registered dependent checker reports a reference', async () => {
    const id = await createConnection('Referenced', { host: 'referenced.example.com' });
    registerDataConnectionDependentChecker(async () => ({ resourceType: 'saved_query', count: 2 }));

    const response = await deleteConnectionHandler(
      env,
      makeIdentity({ sub: 'u-admin', organizationRole: 'org:admin' }),
      id
    );
    expect(response.status).toBe(409);
    const payload = (await response.json()) as { error: { message: string } };
    expect(payload.error.message).toMatch(/referenced by 2 saved_query/i);

    const row = await env.DB.prepare('SELECT id FROM data_connections WHERE id = ?')
      .bind(id)
      .first<{ id: string }>();
    expect(row).not.toBeNull();
  });

  test('deletion is refused (409) when a real saved_query references the connection', async () => {
    const id = await createConnection('Really Referenced', { host: 'really.example.com' });
    const now = new Date().toISOString();
    await env.DB.prepare(
      'INSERT INTO saved_queries (id, org_id, user_id, data_connection_id, title, description, database_name, sql_text, params_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
      .bind('sq-1', 'org-1', 'u-admin', id, 'Q', '', null, 'SELECT 1', null, now, now)
      .run();
    ensureSavedQueryConnectionDependencyRegistered();

    const response = await deleteConnectionHandler(
      env,
      makeIdentity({ sub: 'u-admin', organizationRole: 'org:admin' }),
      id
    );
    expect(response.status).toBe(409);
    const payload = (await response.json()) as { error: { message: string } };
    expect(payload.error.message).toMatch(/referenced by 1 saved_query/i);
  });

  test('creating a duplicate connection (same host + account + db_type) is refused (409) with the existing name', async () => {
    await createConnection('Clickhouse Dev', {
      host: 'db.example.com',
      port: '9000',
      database: 'default',
      user: 'admin'
    });
    const dup = await handleDataConnections(
      env,
      makeIdentity({ sub: 'u-admin', organizationRole: 'org:admin' }),
      makeJsonRequest({
        name: 'Clickhouse Dev 2',
        db_type: 'clickhouse',
        config: { host: 'db.example.com', port: '9000', database: 'default', user: 'admin' }
      }),
      new URL('https://gateway/api/data-connections')
    );
    expect(dup.status).toBe(409);
    const payload = (await dup.json()) as { error: { message: string } };
    expect(payload.error.message).toMatch(/Clickhouse Dev/);
  });

  test('two connections with different db_type but identical host/account are both allowed', async () => {
    await createConnection(
      'Postgres Src',
      { host: 'db.example.com', port: '5432', database: 'app', user: 'admin' },
      'postgres'
    );
    const other = await handleDataConnections(
      env,
      makeIdentity({ sub: 'u-admin', organizationRole: 'org:admin' }),
      makeJsonRequest({
        name: 'Mysql Src',
        db_type: 'mysql',
        config: { host: 'db.example.com', port: '5432', database: 'app', user: 'admin' }
      }),
      new URL('https://gateway/api/data-connections')
    );
    expect(other.status).toBe(201);
  });

  test('editing a connection without changing its fingerprint saves cleanly (no self-collision)', async () => {
    const id = await createConnection('Editable', { host: 'edit.example.com' });
    const response = await updateConnectionHandler(
      env,
      makeIdentity({ sub: 'u-admin', organizationRole: 'org:admin' }),
      id,
      makeJsonRequest({ name: 'Editable Renamed' }, 'PATCH')
    );
    expect(response.status).toBe(200);
  });
});
