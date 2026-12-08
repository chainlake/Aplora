// Integration tests for semantic model relationships (Model view Phase 1).
//
// Covers: CRUD, derived visibility/mutation (both endpoints), same-data-source
// enforcement, column whitelist, duplicate/active/name conflicts, model-delete
// cascade, dimension-removal guard, and the new model response fields
// (`canMutate`, `baseTableKind`).

import { Database } from 'bun:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { handleModels, handleModel } from './semantic-models';
import { handleRelationship, handleRelationships } from './semantic-relationships';
import { upsertResourcePermission } from '../permissions';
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

beforeEach(async () => {
  sqlite = new Database(':memory:');
  applyMigrations(sqlite);
  env = { DB: buildD1(sqlite) } as Env;
  await seed();
});

afterEach(() => {
  sqlite.close();
});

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
  return new Request('https://gateway/api/relationships', {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

function listRequest(query = ''): Request {
  return new Request(`https://gateway/api/relationships${query}`);
}

function listUrl(query = ''): URL {
  return new URL(`https://gateway/api/relationships${query}`);
}

async function seedConnection(id: string, orgId: string, name: string): Promise<void> {
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO data_connections (id, org_id, name, db_type, config_json, created_by, created_at, updated_at)
     VALUES (?, ?, ?, 'clickhouse', '{}', 'u-owner', ?, ?)`
  )
    .bind(id, orgId, name, now, now)
    .run();
  await upsertResourcePermission(env, {
    resourceType: 'data_source',
    resourceId: id,
    orgId,
    ownerUserId: 'u-owner',
    scope: 'org'
  });
}

async function seedModel(opts: {
  id: string;
  orgId?: string;
  connectionId?: string;
  name: string;
  dimensions: Array<{ name: string; column: string; type?: string }>;
  primaryKey?: string | null;
}): Promise<void> {
  const orgId = opts.orgId ?? 'org-1';
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO semantic_models
      (id, org_id, data_connection_id, name, base_table, primary_key, time_column,
       dimensions_json, source, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?, 'manual', 'u-owner', ?, ?)`
  )
    .bind(
      opts.id,
      orgId,
      opts.connectionId ?? 'dc-1',
      opts.name,
      `public.${opts.name}`,
      opts.primaryKey ?? null,
      JSON.stringify(opts.dimensions),
      now,
      now
    )
    .run();
  await upsertResourcePermission(env, {
    resourceType: 'semantic_model',
    resourceId: opts.id,
    orgId,
    ownerUserId: 'u-owner',
    scope: 'org'
  });
}

async function seed(): Promise<void> {
  await seedConnection('dc-1', 'org-1', 'Warehouse');
  await seedConnection('dc-2', 'org-1', 'Other');
  await seedModel({
    id: 'm-orders',
    name: 'orders',
    primaryKey: 'id',
    dimensions: [
      { name: 'id', column: 'id', type: 'Int64' },
      { name: 'customer_id', column: 'customer_id', type: 'Int64' },
      { name: 'product_id', column: 'product_id', type: 'Int64' },
      { name: 'amount', column: 'amount', type: 'Decimal' }
    ]
  });
  await seedModel({
    id: 'm-customers',
    name: 'customers',
    primaryKey: 'id',
    dimensions: [
      { name: 'id', column: 'id', type: 'Int64' },
      { name: 'region', column: 'region', type: 'String' }
    ]
  });
  await seedModel({
    id: 'm-products',
    name: 'products',
    primaryKey: 'id',
    dimensions: [
      { name: 'id', column: 'id', type: 'Int64' },
      { name: 'category', column: 'category', type: 'String' }
    ]
  });
  await seedModel({
    id: 'm-other-source',
    name: 'other_source',
    connectionId: 'dc-2',
    primaryKey: 'id',
    dimensions: [{ name: 'id', column: 'id', type: 'Int64' }]
  });
}

async function createRelationship(
  body: Record<string, unknown>,
  ctx: Identity = makeIdentity()
): Promise<{ status: number; data: Record<string, unknown> }> {
  const response = await handleRelationships(
    env,
    ctx,
    makeJsonRequest({
      sourceModelId: 'm-orders',
      targetModelId: 'm-customers',
      sourceColumns: ['customer_id'],
      targetColumns: ['id'],
      cardinality: 'many_to_one',
      ...body
    }),
    listUrl()
  );
  const payload = (await response.json()) as {
    success?: boolean;
    data?: Record<string, unknown>;
    error?: { message?: string };
  };
  return {
    status: response.status,
    data: (payload.data ?? { error: payload.error?.message }) as Record<string, unknown>
  };
}

describe('relationships — create/list/detail', () => {
  test('creates a manual relationship, derives canMutate, and lists it for both endpoints', async () => {
    const created = await createRelationship({ source: 'manual', name: 'orders_customers' });
    expect(created.status).toBe(201);
    expect(created.data).toMatchObject({
      sourceModelId: 'm-orders',
      sourceModelName: 'orders',
      targetModelId: 'm-customers',
      targetModelName: 'customers',
      sourceColumns: ['customer_id'],
      targetColumns: ['id'],
      cardinality: 'many_to_one',
      crossFilterDirection: 'single',
      isActive: true,
      joinType: 'left',
      name: 'orders_customers',
      source: 'manual',
      canMutate: true
    });

    const list = await handleRelationships(
      env,
      makeIdentity(),
      listRequest(),
      listUrl()
    );
    expect(list.status).toBe(200);
    const payload = (await list.json()) as { data: Array<Record<string, unknown>> };
    expect(payload.data).toHaveLength(1);
    expect(payload.data[0].id).toBe(created.data.id);
  });

  test('agent-created relationships default to ai_agent provenance', async () => {
    const created = await createRelationship({});
    expect(created.status).toBe(201);
    expect(created.data.source).toBe('ai_agent');
  });

  test('infers many-to-one from the target primary key when cardinality is omitted', async () => {
    const created = await createRelationship({ cardinality: undefined });
    expect(created.status).toBe(201);
    expect(created.data.cardinality).toBe('many_to_one');
  });

  test('auto-generates a unique name for a parallel edge', async () => {
    const first = await createRelationship({ name: undefined });
    expect(first.status).toBe(201);
    const second = await createRelationship({
      sourceColumns: ['product_id'],
      targetColumns: ['id'],
      targetModelId: 'm-products',
      name: undefined
    });
    expect(second.status).toBe(201);
    expect(second.data.name).toBe('orders_products');
  });
});

describe('relationships — validation', () => {
  test('rejects self-relationships', async () => {
    const created = await createRelationship({ targetModelId: 'm-orders', targetColumns: ['id'] });
    expect(created.status).toBe(400);
  });

  test('rejects cross-data-source relationships', async () => {
    const created = await createRelationship({ targetModelId: 'm-other-source' });
    expect(created.status).toBe(400);
    expect(String(created.data.error)).toContain('same data source');
  });

  test('rejects an undeclared column with the available names', async () => {
    const created = await createRelationship({ sourceColumns: ['nope'] });
    expect(created.status).toBe(400);
    expect(String(created.data.error)).toContain('customer_id');
  });

  test('rejects mismatched column pair lengths', async () => {
    const created = await createRelationship({
      sourceColumns: ['customer_id', 'product_id'],
      targetColumns: ['id']
    });
    expect(created.status).toBe(400);
  });

  test('rejects duplicate column pairs (both orientations)', async () => {
    expect((await createRelationship({})).status).toBe(201);
    const duplicate = await createRelationship({ name: 'another' });
    expect(duplicate.status).toBe(409);
    expect(String(duplicate.data.error)).toContain('already exists');
  });

  test('rejects a second active relationship between the same pair', async () => {
    expect((await createRelationship({})).status).toBe(201);
    const conflict = await createRelationship({
      sourceColumns: ['product_id'],
      targetColumns: ['id'],
      targetModelId: 'm-customers',
      name: 'second'
    });
    expect(conflict.status).toBe(409);
    expect(String(conflict.data.error)).toContain('active relationship');
  });

  test('allows an inactive parallel relationship', async () => {
    expect((await createRelationship({})).status).toBe(201);
    const inactive = await createRelationship({
      sourceColumns: ['product_id'],
      targetColumns: ['id'],
      targetModelId: 'm-customers',
      name: 'second',
      isActive: false
    });
    expect(inactive.status).toBe(201);
    expect(inactive.data.isActive).toBe(false);
  });

  test('rejects an invalid relationship name', async () => {
    const created = await createRelationship({ name: 'bad.name' });
    expect(created.status).toBe(400);
  });

  test('rejects a relationship name colliding with a model name', async () => {
    const created = await createRelationship({ name: 'customers' });
    expect(created.status).toBe(409);
    expect(String(created.data.error)).toContain('model name');
  });
});

describe('relationships — visibility and mutation', () => {
  test('hides a relationship when either endpoint is invisible', async () => {
    const created = await createRelationship({});
    expect(created.status).toBe(201);
    const outsider = makeIdentity({ sub: 'u-outsider', orgId: 'org-2', organizationId: 'org-2' });
    const list = await handleRelationships(env, outsider, listRequest(), listUrl());
    const payload = (await list.json()) as { data: unknown[] };
    expect(payload.data).toEqual([]);
    const detail = await handleRelationship(
      env,
      outsider,
      String(created.data.id),
      new Request(`https://gateway/api/relationships/${created.data.id}`)
    );
    expect(detail.status).toBe(404);
  });

  test('a viewer who cannot mutate either model gets canMutate=false and 403 on write', async () => {
    const created = await createRelationship({});
    expect(created.status).toBe(201);
    // Personal models shared with the viewer: canView=true, canMutate=false.
    await env.DB.prepare(
      `UPDATE resource_permissions SET scope = 'personal', shared_with_users = ?
        WHERE resource_type = 'semantic_model' AND resource_id IN ('m-orders', 'm-customers')`
    )
      .bind(JSON.stringify(['u-viewer']))
      .run();
    const viewer = makeIdentity({ sub: 'u-viewer', organizationRole: 'org:member' });
    const list = await handleRelationships(env, viewer, listRequest(), listUrl());
    const payload = (await list.json()) as { data: Array<{ canMutate: boolean }> };
    expect(payload.data[0].canMutate).toBe(false);

    const response = await handleRelationship(
      env,
      viewer,
      String(created.data.id),
      makeJsonRequest({ cardinality: 'one_to_many' }, 'PATCH')
    );
    expect(response.status).toBe(403);
  });
});

describe('relationships — update/delete', () => {
  test('updates cardinality and active state, and deletes', async () => {
    const created = await createRelationship({});
    const id = String(created.data.id);
    const updated = await handleRelationship(
      env,
      makeIdentity(),
      id,
      makeJsonRequest({ cardinality: 'one_to_many', isActive: false }, 'PATCH')
    );
    expect(updated.status).toBe(200);
    const updatedPayload = (await updated.json()) as { data: Record<string, unknown> };
    expect(updatedPayload.data.cardinality).toBe('one_to_many');
    expect(updatedPayload.data.isActive).toBe(false);

    const deleted = await handleRelationship(
      env,
      makeIdentity(),
      id,
      new Request(`https://gateway/api/relationships/${id}`, { method: 'DELETE' })
    );
    expect(deleted.status).toBe(200);
    const detail = await handleRelationship(
      env,
      makeIdentity(),
      id,
      new Request(`https://gateway/api/relationships/${id}`)
    );
    expect(detail.status).toBe(404);
  });
});

describe('model API hardening', () => {
  test('list/detail expose canMutate and baseTableKind', async () => {
    const list = await handleModels(
      env,
      makeIdentity(),
      new Request('https://gateway/api/models'),
      new URL('https://gateway/api/models')
    );
    const payload = (await list.json()) as {
      data: Array<{ id: string; canMutate: boolean; baseTableKind: string }>;
    };
    const orders = payload.data.find((row) => row.id === 'm-orders');
    expect(orders?.canMutate).toBe(true);
    expect(orders?.baseTableKind).toBe('table');

    const detail = await handleModel(
      env,
      makeIdentity(),
      'm-orders',
      new Request('https://gateway/api/models/m-orders')
    );
    const detailPayload = (await detail.json()) as { data: { canMutate: boolean } };
    expect(detailPayload.data.canMutate).toBe(true);
  });

  test('deleting a model cascades its relationships', async () => {
    const created = await createRelationship({});
    expect(created.status).toBe(201);
    const deleted = await handleModel(
      env,
      makeIdentity(),
      'm-orders',
      new Request('https://gateway/api/models/m-orders', { method: 'DELETE' })
    );
    expect(deleted.status).toBe(200);
    const rows = await env.DB.prepare(
      'SELECT COUNT(*) AS c FROM semantic_model_relationships WHERE source_model_id = ? OR target_model_id = ?'
    )
      .bind('m-orders', 'm-orders')
      .first<{ c: number }>();
    expect(rows?.c).toBe(0);
  });

  test('rejects removing a dimension referenced by a relationship', async () => {
    const created = await createRelationship({});
    expect(created.status).toBe(201);
    const response = await handleModel(
      env,
      makeIdentity(),
      'm-orders',
      makeJsonRequest(
        {
          dimensions: [
            { name: 'id', column: 'id', type: 'Int64' },
            { name: 'product_id', column: 'product_id', type: 'Int64' }
          ]
        },
        'PATCH'
      )
    );
    expect(response.status).toBe(409);
    const payload = (await response.json()) as { error?: { message?: string } };
    expect(payload.error?.message).toContain('customer_id');
  });
});
