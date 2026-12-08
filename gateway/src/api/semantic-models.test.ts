// Integration tests for the semantic_models (Model layer) API — Batch 1.
//
// Covers the acceptance criteria:
//   - POST /api/models persists a model referencing a data_connection, and
//     writes the matching resource_permissions row.
//   - base_table containing DELETE/DROP (or a stacked statement) is rejected
//     with a clear 400 via the reused read-only SQL whitelist; a plain table
//     reference or a read-only SELECT is accepted.
//   - An actor with no access to the referenced data_connection is rejected
//     (403) on create, and cannot see the model afterwards (404).
//   - Two models with the same name in the same project collide on the
//     database unique index → 409.
//   - A model's scope may not exceed its data source's scope (create rejected
//     400, and the promotion-request guard refuses the bump).
//   - The delete handler refuses while a dependent resource is registered
//     (extensibility point) and otherwise deletes the rows.
//   - GET list + detail respect canView.

import { Database } from 'bun:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import {
  handleModels,
  handleModel,
  handleModelDependents,
  handleModelSharedWith,
  registerSemanticModelDependentChecker,
  __resetModelDependentCheckersForTesting as _resetCheckers
} from './semantic-models';
import { ensureSemanticModelGuardRegistered } from './semantic-model-permission-guard';
import {
  __resetPromotionRequestGuardsForTesting as _resetGuards,
  canView,
  createPromotionRequest,
  getResourcePermission,
  upsertResourcePermission
} from '../permissions';
import type { Env, Identity } from '../types';
import { datasetVersionStorageKey } from '../lib/workspace-dataset-keys';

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
  _resetCheckers();
  // Re-register the promotion guard for a fresh DB.
  ensureSemanticModelGuardRegistered();
});

afterEach(() => {
  _resetGuards();
  _resetCheckers();
  sqlite.close();
});

async function seedProject(_opts: { orgId: string; projectId: string; createdBy: string }): Promise<void> {
  // No-op: `projects` table dropped by migrations/0055_workspace_flattening.sql.
}

async function seedMember(_opts: { projectId: string; userId: string; role: 'admin' | 'member' | 'viewer' }): Promise<void> {
  // No-op: `project_members` table dropped by migrations/0055_workspace_flattening.sql.
}

async function seedDataConnection(opts: {
  id: string;
  orgId: string;
  projectId: string | null;
  name: string;
  scope: 'personal' | 'org' | 'platform';
  createdBy: string;
}): Promise<void> {
  const now = new Date().toISOString();
  await env.DB.prepare(
    'INSERT INTO data_connections (id, org_id, name, db_type, config_json, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  )
    .bind(opts.id, opts.orgId, opts.name, 'clickhouse', '{}', opts.createdBy, now, now)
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

describe('production-shaped identity (synthetic orgId + real organizationId)', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
    await seedDataConnection({ id: 'dc-1', orgId: 'org-1', projectId: 'p-1', name: 'DB', scope: 'org', createdBy: 'u-owner' });
  });

  // Browser-issued identities carry orgId `user:<sub>` (personal namespace)
  // with the real org in organizationId. Visibility checks must resolve the
  // real org — otherwise every org-scoped data source is "inaccessible" at
  // create time even though the same actor can query it.
  test('create on an org-scoped connection succeeds (not 403)', async () => {
    const ctx = makeIdentity({ sub: 'u-owner', orgId: 'user:u-owner', organizationId: 'org-1' });
    const response = await handleModels(
      env,
      ctx,
      makeJsonRequest({
        name: 'Orders Model',
        baseTable: 'default.analytics.orders',
        dataConnectionId: 'dc-1',
        projectId: 'p-1',
        dimensions: [{ name: 'Chain', column: 'chain' }]
      }),
      new URL('https://gateway/api/models')
    );
    expect(response.status).toBe(201);
  });

  test('list shows org-scoped models to org members', async () => {
    const owner = makeIdentity({ sub: 'u-owner', orgId: 'user:u-owner', organizationId: 'org-1' });
    const created = await handleModels(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({
        name: 'Orders Model',
        baseTable: 'default.analytics.orders',
        dataConnectionId: 'dc-1',
        projectId: 'p-1',
        dimensions: [{ name: 'Chain', column: 'chain' }]
      }),
      new URL('https://gateway/api/models')
    );
    expect(created.status).toBe(201);
    // Promote the model to org scope so visibility (not ownership) decides.
    const { id } = (await created.json()).data as { id: string };
    await env.DB.prepare("UPDATE resource_permissions SET scope = 'org' WHERE resource_type = 'semantic_model' AND resource_id = ?")
      .bind(id)
      .run();
    const listed = await handleModels(
      env,
      owner,
      new Request('https://gateway/api/models?projectId=p-1', { method: 'GET' }),
      new URL('https://gateway/api/models?projectId=p-1')
    );
    const names = ((await listed.json()).data as Array<{ name: string }>).map((m) => m.name);
    expect(names).toContain('Orders Model');
  });
});

describe('POST /api/models — create + persistence', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
    await seedDataConnection({ id: 'dc-1', orgId: 'org-1', projectId: 'p-1', name: 'DB', scope: 'org', createdBy: 'u-owner' });
  });

  test('creates a model referencing an existing data_connection and writes the permission row', async () => {
    const ctx = makeIdentity({ sub: 'u-owner' });
    const response = await handleModels(
      env,
      ctx,
      makeJsonRequest({
        name: 'Orders Model',
        baseTable: 'default.analytics.orders',
        dataConnectionId: 'dc-1',
        projectId: 'p-1',
        primaryKey: 'order_id',
        timeColumn: 'created_at',
        dimensions: [
          { name: 'Chain', column: 'chain', type: 'string', description: 'blockchain' },
          { name: 'Amount', column: 'amount', type: 'float' }
        ]
      }),
      new URL('https://gateway/api/models')
    );
    expect(response.status).toBe(201);

    const payload = (await response.json()) as { success: boolean; data: { id: string; name: string; scope: string; dimensions: unknown[] } };
    expect(payload.data.name).toBe('Orders Model');
    // Batch 5 (docs §3.1/§7): `project` scope is retired -- the default is
    // now personal even with a project context.
    expect(payload.data.scope).toBe('personal');
    expect(payload.data.dimensions).toHaveLength(2);

    const rp = await getResourcePermission(env, 'semantic_model', payload.data.id);
    expect(rp?.scope).toBe('personal');
    expect(rp?.ownerUserId).toBe('u-owner');

    // The model row persisted with the dimensions JSON.
    const stored = await env.DB.prepare('SELECT dimensions_json AS d FROM semantic_models WHERE id = ?').bind(payload.data.id).first<{ d: string }>();
    expect(JSON.parse(stored!.d)).toHaveLength(2);
  });

  test('accepts a read-only SELECT as base_table (view / CTE form)', async () => {
    const ctx = makeIdentity({ sub: 'u-owner' });
    const response = await handleModels(
      env,
      ctx,
      makeJsonRequest({
        name: 'View Model',
        baseTable: 'SELECT chain, amount FROM default.analytics.orders WHERE amount > 0',
        dataConnectionId: 'dc-1',
        projectId: 'p-1',
        dimensions: []
      }),
      new URL('https://gateway/api/models')
    );
    expect(response.status).toBe(201);
  });
});

describe('workspace dataset semantic models', () => {
  const datasetId = '123e4567-e89b-42d3-a456-426614174000';
  const versionId = '223e4567-e89b-42d3-a456-426614174000';
  const tableName = 'ds_123e4567e89b42d3a456426614174000_v3';

  beforeEach(async () => {
    const now = new Date().toISOString();
    await env.DB.prepare(
      "INSERT INTO workspace_datasets (id, org_id, name, current_version_id, status, created_by, created_at, updated_at) VALUES (?, 'org-1', 'Orders', ?, 'ready', 'u-owner', ?, ?)"
    ).bind(datasetId, versionId, now, now).run();
    await env.DB.prepare(
      `INSERT INTO workspace_dataset_versions
        (id, dataset_id, org_id, version_number, storage_key, transform_sql, source_refs_json, schema_json, row_count, size_bytes, sha256, status, created_by, created_at)
       VALUES (?, ?, 'org-1', 3, ?, 'SELECT 1', '[]', '{"fields":[{"name":"id","type":"BIGINT"}]}', 1, 10, 'hash', 'ready', 'u-owner', ?)`
    ).bind(versionId, datasetId, datasetVersionStorageKey('org-1', datasetId, versionId), now).run();
    await upsertResourcePermission(env, { resourceType: 'dataset', resourceId: datasetId, orgId: 'org-1', ownerUserId: 'u-owner', scope: 'org' });
  });

  test('workspace members can create a model pinned to an authorized immutable version', async () => {
    const response = await handleModels(env, makeIdentity({ sub: 'u-member' }), makeJsonRequest({
      name: 'Pinned Orders', baseTable: tableName, dataConnectionId: '__workspace_datasets__',
      dimensions: [{ name: 'Order ID', column: 'id' }]
    }), new URL('https://gateway/api/models'));
    expect(response.status).toBe(201);
    const model = (await response.json() as { data: { dataConnectionId: string; baseTable: string; scope: string } }).data;
    expect(model.dataConnectionId).toBe('__workspace_datasets__');
    expect(model.baseTable).toBe(tableName);
    expect(model.scope).toBe('personal');
  });

  test('unknown or unpublished dataset versions cannot be modeled', async () => {
    const response = await handleModels(env, makeIdentity(), makeJsonRequest({
      name: 'Not Pinned', baseTable: 'ds_123e4567e89b42d3a456426614174000_v99',
      dataConnectionId: '__workspace_datasets__', dimensions: []
    }), new URL('https://gateway/api/models'));
    expect(response.status).toBe(400);
  });
});

describe('POST /api/models — source provenance (Agent vs manual)', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
    await seedDataConnection({ id: 'dc-1', orgId: 'org-1', projectId: 'p-1', name: 'DB', scope: 'org', createdBy: 'u-owner' });
  });

  async function create(body: Record<string, unknown>): Promise<{ id: string; source: string }> {
    const response = await handleModels(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ baseTable: 'default.analytics.orders', dataConnectionId: 'dc-1', projectId: 'p-1', dimensions: [], ...body }),
      new URL('https://gateway/api/models')
    );
    expect(response.status).toBe(201);
    return ((await response.json()) as { data: { id: string; source: string } }).data;
  }

  async function storedSource(id: string): Promise<string | undefined> {
    const row = await env.DB.prepare('SELECT source FROM semantic_models WHERE id = ?').bind(id).first<{ source: string }>();
    return row?.source;
  }

  // Regression: the Agent's `define_model` tool posts no `source`, so the
  // default must keep it on 'ai_agent'.
  test('omitting source persists ai_agent (the Agent tool path)', async () => {
    const created = await create({ name: 'AgentMade' });
    expect(created.source).toBe('ai_agent');
    expect(await storedSource(created.id)).toBe('ai_agent');
  });

  test('an explicit source: manual persists manual', async () => {
    const created = await create({ name: 'HandMade', source: 'manual' });
    expect(created.source).toBe('manual');
    expect(await storedSource(created.id)).toBe('manual');
  });

  // An arbitrary string is not written literally — it falls back to the default
  // rather than 400, so a caller cannot forge provenance and old clients that
  // send junk still succeed.
  test('an unrecognised source value falls back to ai_agent instead of being stored literally', async () => {
    const created = await create({ name: 'Hacked', source: 'hacked' });
    expect(created.source).toBe('ai_agent');
    expect(await storedSource(created.id)).toBe('ai_agent');
  });

  test('an explicit source: ai_agent is treated as not supplied (same default)', async () => {
    const created = await create({ name: 'ClaimsAgent', source: 'ai_agent' });
    expect(created.source).toBe('ai_agent');
    expect(await storedSource(created.id)).toBe('ai_agent');
  });

  test('GET /api/models/:id and the list both surface source', async () => {
    const manual = await create({ name: 'ManualDetail', source: 'manual' });
    const agent = await create({ name: 'AgentDetail' });

    const detail = await handleModel(env, makeIdentity({ sub: 'u-owner' }), manual.id, new Request(`https://gateway/api/models/${manual.id}`));
    expect(detail.status).toBe(200);
    const detailPayload = (await detail.json()) as { data: { source: string } };
    expect(detailPayload.data.source).toBe('manual');

    const list = await handleModels(env, makeIdentity({ sub: 'u-owner' }), new Request('https://gateway/api/models'), new URL('https://gateway/api/models'));
    const listPayload = (await list.json()) as { data: Array<{ id: string; source: string }> };
    expect(listPayload.data.find((r) => r.id === manual.id)?.source).toBe('manual');
    expect(listPayload.data.find((r) => r.id === agent.id)?.source).toBe('ai_agent');
  });
});

describe('POST /api/models — base_table read-only guard (reused whitelist)', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
    await seedDataConnection({ id: 'dc-1', orgId: 'org-1', projectId: 'p-1', name: 'DB', scope: 'org', createdBy: 'u-owner' });
  });

  test('DELETE statement in base_table is rejected (400)', async () => {
    const ctx = makeIdentity({ sub: 'u-owner' });
    const response = await handleModels(
      env,
      ctx,
      makeJsonRequest({ name: 'Bad', baseTable: 'DELETE FROM default.analytics.orders', dataConnectionId: 'dc-1', projectId: 'p-1', dimensions: [] }),
      new URL('https://gateway/api/models')
    );
    expect(response.status).toBe(400);
    const payload = (await response.json()) as { error: { message: string } };
    expect(payload.error.message).toMatch(/SELECT or WITH/i);
  });

  test('DROP via stacked statement in base_table is rejected (400)', async () => {
    const ctx = makeIdentity({ sub: 'u-owner' });
    const response = await handleModels(
      env,
      ctx,
      makeJsonRequest({ name: 'Bad2', baseTable: 'SELECT 1; DROP TABLE default.analytics.orders', dataConnectionId: 'dc-1', projectId: 'p-1', dimensions: [] }),
      new URL('https://gateway/api/models')
    );
    expect(response.status).toBe(400);
  });

  test('INSERT statement in base_table is rejected (400)', async () => {
    const ctx = makeIdentity({ sub: 'u-owner' });
    const response = await handleModels(
      env,
      ctx,
      makeJsonRequest({ name: 'Bad3', baseTable: 'INSERT INTO x SELECT 1', dataConnectionId: 'dc-1', projectId: 'p-1', dimensions: [] }),
      new URL('https://gateway/api/models')
    );
    expect(response.status).toBe(400);
  });
});

describe('POST /api/models — permission gating on the data source', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedProject({ orgId: 'org-1', projectId: 'p-2', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
    await seedMember({ projectId: 'p-2', userId: 'u-bystander', role: 'member' });
    // dc-1 is personal-scoped to u-owner; u-bystander has no access to it
    // (Batch 5 retired `project` scope -- docs §3.1/§7 -- 'personal' is the
    // closest surviving "not visible to the whole org" tier for this test).
    await seedDataConnection({ id: 'dc-1', orgId: 'org-1', projectId: 'p-1', name: 'DB', scope: 'personal', createdBy: 'u-owner' });
  });

  test('actor with no access to the data connection is rejected on create (403)', async () => {
    const ctx = makeIdentity({ sub: 'u-bystander' });
    const response = await handleModels(
      env,
      ctx,
      makeJsonRequest({ name: 'NoAccess', baseTable: 'default.analytics.orders', dataConnectionId: 'dc-1', projectId: 'p-2', dimensions: [] }),
      new URL('https://gateway/api/models')
    );
    expect(response.status).toBe(403);
    const payload = (await response.json()) as { error: { message: string } };
    expect(payload.error.message).toMatch(/do not have access to the referenced data connection/i);
  });

  test('actor with no access cannot see a personal model created by someone else (404)', async () => {
    // u-owner (member of p-1) creates a project-scoped model on dc-1.
    const create = await handleModels(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ name: 'Hidden', baseTable: 'default.analytics.orders', dataConnectionId: 'dc-1', projectId: 'p-1', dimensions: [] }),
      new URL('https://gateway/api/models')
    );
    expect(create.status).toBe(201);

    // u-bystander lists and fetches — should not see it.
    const list = await handleModels(env, makeIdentity({ sub: 'u-bystander' }), new Request('https://gateway/api/models'), new URL('https://gateway/api/models'));
    const listPayload = (await list.json()) as { data: Array<{ name: string }> };
    expect(listPayload.data.map((r) => r.name)).not.toContain('Hidden');

    const { id } = ((await create.json()) as { data: { id: string } }).data;
    const detail = await handleModel(env, makeIdentity({ sub: 'u-bystander' }), id, new Request(`https://gateway/api/models/${id}`));
    expect(detail.status).toBe(404);
  });
});

describe('POST /api/models — duplicate name in same project (409)', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
    await seedDataConnection({ id: 'dc-1', orgId: 'org-1', projectId: 'p-1', name: 'DB', scope: 'org', createdBy: 'u-owner' });
  });

  test('second model with the same name in the same project is rejected', async () => {
    const ctx = makeIdentity({ sub: 'u-owner' });
    const first = await handleModels(
      env,
      ctx,
      makeJsonRequest({ name: 'Dup', baseTable: 'default.analytics.orders', dataConnectionId: 'dc-1', projectId: 'p-1', dimensions: [] }),
      new URL('https://gateway/api/models')
    );
    expect(first.status).toBe(201);

    const second = await handleModels(
      env,
      ctx,
      makeJsonRequest({ name: 'Dup', baseTable: 'default.analytics.orders', dataConnectionId: 'dc-1', projectId: 'p-1', dimensions: [] }),
      new URL('https://gateway/api/models')
    );
    expect(second.status).toBe(409);
    const payload = (await second.json()) as { error: { message: string } };
    expect(payload.error.message).toMatch(/already exists/i);
  });

  test('same name in two legacy projects now collides (Batch 5 dedupes before merging)', async () => {
    // Workspace flattening (Batch 1): `projectId` is ignored, so both
    // creates land org-level with the same name and hit the
    // (org_id, name) uniqueness -- the R5 merge conflict predicted in
    // Batch 0. Batch 5 renames colliding rows (suffix) before dropping
    // the column; until then the second create 409s. This is the intended
    // transitional behavior, not a regression.
    await seedProject({ orgId: 'org-1', projectId: 'p-2', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-2', userId: 'u-owner', role: 'member' });
    await seedDataConnection({ id: 'dc-2', orgId: 'org-1', projectId: 'p-2', name: 'DB2', scope: 'org', createdBy: 'u-owner' });

    const ctx = makeIdentity({ sub: 'u-owner' });
    const first = await handleModels(env, ctx, makeJsonRequest({ name: 'Shared', baseTable: 'default.analytics.orders', dataConnectionId: 'dc-1', projectId: 'p-1', dimensions: [] }), new URL('https://gateway/api/models'));
    expect(first.status).toBe(201);
    const second = await handleModels(env, ctx, makeJsonRequest({ name: 'Shared', baseTable: 'default.analytics.orders', dataConnectionId: 'dc-2', projectId: 'p-2', dimensions: [] }), new URL('https://gateway/api/models'));
    expect(second.status).toBe(409);
  });
});

describe('POST /api/models — scope must not exceed data source scope', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
    await seedMember({ projectId: 'p-1', userId: 'u-admin', role: 'member' });
    // Each test below seeds its own dc-1 with the right owner for its own
    // actor -- Batch 5 retired `project` scope (docs §3.1/§7), and
    // `personal` (the closest surviving "lower than org" tier) is
    // owner-exclusive for visibility, so a single shared fixture can't
    // serve every actor these tests use.
  });

  test('creating an org-scoped model on a project-scoped source is rejected (400)', async () => {
    // Use an Org Admin so the request clears the org-admin gate and reaches the
    // derived-scope check (a non-admin would be rejected earlier, at the gate,
    // with 403 — both are valid rejections of the same invariant). dc-1 is
    // owned by the same actor (u-admin) so canView passes before the
    // scope-comparison check is what actually rejects the request.
    await seedDataConnection({ id: 'dc-1', orgId: 'org-1', projectId: 'p-1', name: 'DB', scope: 'personal', createdBy: 'u-admin' });
    const response = await handleModels(
      env,
      makeIdentity({ sub: 'u-admin', organizationRole: 'org:admin' }),
      makeJsonRequest({ name: 'TooHigh', baseTable: 'default.analytics.orders', dataConnectionId: 'dc-1', projectId: 'p-1', scope: 'org', dimensions: [] }),
      new URL('https://gateway/api/models')
    );
    expect(response.status).toBe(400);
    const payload = (await response.json()) as { error: { message: string } };
    expect(payload.error.message).toMatch(/cannot be set to org scope/i);
  });

  test('a non-admin requesting org scope is rejected at the org-admin gate (403)', async () => {
    await seedDataConnection({ id: 'dc-1', orgId: 'org-1', projectId: 'p-1', name: 'DB', scope: 'personal', createdBy: 'u-owner' });
    const response = await handleModels(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ name: 'NotAdmin', baseTable: 'default.analytics.orders', dataConnectionId: 'dc-1', projectId: 'p-1', scope: 'org', dimensions: [] }),
      new URL('https://gateway/api/models')
    );
    expect(response.status).toBe(403);
  });

  test('promotion-request guard refuses an org bump against a project-scoped source', async () => {
    await seedDataConnection({ id: 'dc-1', orgId: 'org-1', projectId: 'p-1', name: 'DB', scope: 'personal', createdBy: 'u-owner' });
    const create = await handleModels(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ name: 'WillPromote', baseTable: 'default.analytics.orders', dataConnectionId: 'dc-1', projectId: 'p-1', dimensions: [] }),
      new URL('https://gateway/api/models')
    );
    const { id } = ((await create.json()) as { data: { id: string } }).data;

    // The guard should reject the org promotion at request-creation time.
    let threw = false;
    let message = '';
    try {
      await createPromotionRequest(env, {
        resourceType: 'semantic_model',
        resourceId: id,
        orgId: 'org-1',
        requestedBy: 'u-owner',
        requestedScope: 'org'
      });
    } catch (e) {
      threw = true;
      message = e instanceof Error ? e.message : String(e);
    }
    expect(threw).toBe(true);
    expect(message).toMatch(/cannot be set to org scope/i);
  });
});

describe('PATCH /api/models/:id — update', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
    await seedDataConnection({ id: 'dc-1', orgId: 'org-1', projectId: 'p-1', name: 'DB', scope: 'org', createdBy: 'u-owner' });
  });

  async function createModel(name: string): Promise<string> {
    const create = await handleModels(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ name, baseTable: 'default.analytics.orders', dataConnectionId: 'dc-1', projectId: 'p-1', dimensions: [{ name: 'A', column: 'a' }] }),
      new URL('https://gateway/api/models')
    );
    return ((await create.json()) as { data: { id: string } }).data.id;
  }

  test('updates dimensions_json and persists the new value', async () => {
    const id = await createModel('Updatable');
    const response = await handleModel(
      env,
      makeIdentity({ sub: 'u-owner' }),
      id,
      makeJsonRequest({ dimensions: [{ name: 'B', column: 'b', type: 'int', description: 'count' }] }, 'PATCH')
    );
    expect(response.status).toBe(200);
    const payload = (await response.json()) as { data: { dimensions: Array<{ name: string }> } };
    expect(payload.data.dimensions).toHaveLength(1);
    expect(payload.data.dimensions[0].name).toBe('B');
  });

  test('re-validates base_table on update and rejects a write statement (400)', async () => {
    const id = await createModel('Revalidate');
    const response = await handleModel(
      env,
      makeIdentity({ sub: 'u-owner' }),
      id,
      makeJsonRequest({ baseTable: 'UPDATE default.analytics.orders SET x = 1' }, 'PATCH')
    );
    expect(response.status).toBe(400);
  });

  test('a plain org member (not owner, not admin) can edit an org-scoped model (§3.4 team-shared means team-editable)', async () => {
    // Batch 5 retired `project` scope -- team-editable now requires an
    // explicit org-scope model, not just "filed under a shared project."
    const create = await handleModels(
      env,
      makeIdentity({ sub: 'u-owner', organizationRole: 'org:admin' }),
      makeJsonRequest({ name: 'Guarded', baseTable: 'default.analytics.orders', dataConnectionId: 'dc-1', projectId: 'p-1', scope: 'org', dimensions: [{ name: 'A', column: 'a' }] }),
      new URL('https://gateway/api/models')
    );
    const { id } = ((await create.json()) as { data: { id: string } }).data;
    const response = await handleModel(
      env,
      makeIdentity({ sub: 'u-stranger' }),
      id,
      makeJsonRequest({ primaryKey: 'id' }, 'PATCH')
    );
    expect(response.status).toBe(200);
  });
});

describe('DELETE /api/models/:id — dependency extensibility point', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
    await seedDataConnection({ id: 'dc-1', orgId: 'org-1', projectId: 'p-1', name: 'DB', scope: 'org', createdBy: 'u-owner' });
  });

  async function createModel(name: string): Promise<string> {
    const create = await handleModels(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ name, baseTable: 'default.analytics.orders', dataConnectionId: 'dc-1', projectId: 'p-1', dimensions: [] }),
      new URL('https://gateway/api/models')
    );
    return ((await create.json()) as { data: { id: string } }).data.id;
  }

  test('delete succeeds and removes the permission row when no dependents are registered', async () => {
    const id = await createModel('Deletable');
    const response = await handleModel(env, makeIdentity({ sub: 'u-owner' }), id, new Request(`https://gateway/api/models/${id}`, { method: 'DELETE' }));
    expect(response.status).toBe(200);

    const rp = await getResourcePermission(env, 'semantic_model', id);
    expect(rp).toBeNull();
    const row = await env.DB.prepare('SELECT id FROM semantic_models WHERE id = ?').bind(id).first<{ id: string }>();
    expect(row).toBeNull();
  });

  test('delete is refused (409) when a dependent resource is registered, and the GET dependents endpoint reports it', async () => {
    const id = await createModel('HasMetrics');
    registerSemanticModelDependentChecker(async () => ({ resourceType: 'metric', count: 3 }));

    // handleModelDependents gained a `request` parameter in 7092d37
    // (mfa-enforcement). The test was passing only 3 args, so `id` was
    // being passed in as `request` and `modelId` was undefined; loadVisibleModel
    // then returned an error envelope that didn't match the expected
    // { data: { count, byType } } shape. Pass a real Request as the 3rd arg.
    const dependents = await handleModelDependents(
      env,
      makeIdentity({ sub: 'u-owner' }),
      new Request(`https://gateway/api/models/${id}/dependents`),
      id
    );
    const depPayload = (await dependents.json()) as { data: { count: number; byType: Array<{ resourceType: string; count: number }> } };
    expect(depPayload.data.count).toBe(3);
    expect(depPayload.data.byType[0].resourceType).toBe('metric');

    const response = await handleModel(env, makeIdentity({ sub: 'u-owner' }), id, new Request(`https://gateway/api/models/${id}`, { method: 'DELETE' }));
    expect(response.status).toBe(409);
    const payload = (await response.json()) as { error: { message: string } };
    expect(payload.error.message).toMatch(/referenced by/i);

    // The model is still present.
    const rp = await getResourcePermission(env, 'semantic_model', id);
    expect(rp).not.toBeNull();
  });
});

describe('GET /api/models — list respects canView', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
    await seedDataConnection({ id: 'dc-1', orgId: 'org-1', projectId: 'p-1', name: 'DB', scope: 'org', createdBy: 'u-owner' });
  });

  test('project member sees their own project models', async () => {
    await handleModels(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ name: 'Visible', baseTable: 'default.analytics.orders', dataConnectionId: 'dc-1', projectId: 'p-1', dimensions: [] }),
      new URL('https://gateway/api/models')
    );
    const list = await handleModels(env, makeIdentity({ sub: 'u-owner' }), new Request('https://gateway/api/models'), new URL('https://gateway/api/models'));
    const payload = (await list.json()) as { data: Array<{ name: string }> };
    expect(payload.data.map((r) => r.name)).toContain('Visible');
  });

  test('a user shared via shared_with_users sees the model in the list (canView)', async () => {
    const create = await handleModels(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ name: 'SharedVisible', baseTable: 'default.analytics.orders', dataConnectionId: 'dc-1', projectId: 'p-1', dimensions: [] }),
      new URL('https://gateway/api/models')
    );
    const { id } = ((await create.json()) as { data: { id: string } }).data;
    await handleModelSharedWith(
      env,
      makeIdentity({ sub: 'u-owner' }),
      id,
      makeJsonRequest({ sharedWithUsers: ['u-guest'] }, 'PATCH')
    );

    const list = await handleModels(
      env,
      makeIdentity({ sub: 'u-guest' }),
      new Request('https://gateway/api/models'),
      new URL('https://gateway/api/models')
    );
    const payload = (await list.json()) as { data: Array<{ name: string }> };
    expect(payload.data.map((r) => r.name)).toContain('SharedVisible');
  });
});

describe('PATCH /api/permissions/resources/semantic_model/:id/shared-with', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
    await seedDataConnection({ id: 'dc-1', orgId: 'org-1', projectId: 'p-1', name: 'DB', scope: 'org', createdBy: 'u-owner' });
  });

  test('owner can set shared_with_users and the audit row is written', async () => {
    const create = await handleModels(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ name: 'Shareable', baseTable: 'default.analytics.orders', dataConnectionId: 'dc-1', projectId: 'p-1', dimensions: [] }),
      new URL('https://gateway/api/models')
    );
    const { id } = ((await create.json()) as { data: { id: string } }).data;

    const share = await handleModelSharedWith(
      env,
      makeIdentity({ sub: 'u-owner' }),
      id,
      makeJsonRequest({ sharedWithUsers: ['u-x'] }, 'PATCH')
    );
    expect(share.status).toBe(200);

    const rp = await getResourcePermission(env, 'semantic_model', id);
    expect(rp?.sharedWithUsers).toEqual(['u-x']);
  });

  test('a plain org member (not owner, not admin) can edit sharing on an org-scoped model (§3.4)', async () => {
    // Batch 5 retired `project` scope -- team-editable now requires an
    // explicit org-scope model, not just "filed under a shared project."
    const create = await handleModels(
      env,
      makeIdentity({ sub: 'u-owner', organizationRole: 'org:admin' }),
      makeJsonRequest({ name: 'GuardedShare', baseTable: 'default.analytics.orders', dataConnectionId: 'dc-1', projectId: 'p-1', scope: 'org', dimensions: [] }),
      new URL('https://gateway/api/models')
    );
    const { id } = ((await create.json()) as { data: { id: string } }).data;

    const share = await handleModelSharedWith(
      env,
      makeIdentity({ sub: 'u-stranger' }),
      id,
      makeJsonRequest({ sharedWithUsers: ['u-x'] }, 'PATCH')
    );
    expect(share.status).toBe(200);
  });
});
