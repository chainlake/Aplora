// Tests for the SLayer BFF (Phase 2b): permission-gated discovery served
// from ChainLake tables, compilation forwarded to the sidecar (mocked
// fetch). The sidecar itself is never required: all Sidecar I/O goes
// through global fetch, stubbed per test.

import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { upsertResourcePermission } from '../permissions';
import type { Env, Identity } from '../types';

// The connector module is imported through a query-busted specifier and the
// plain specifier is re-registered to that real implementation (same pattern
// as tools.test.ts): other suites poison the connector module
// process-globally, and importing through a query-busted specifier is the
// only way to get an un-mocked instance. `./slayer` is imported AFTER the
// re-registration so it binds the real implementation.
const realConnector = await import('../connectors/connector.ts?slayer-test-real');
mock.module('../connectors/connector', () => realConnector);
const {
  handleSlayerModel,
  handleSlayerModels,
  handleSlayerQuery,
  handleSlayerSearch,
  handleSlayerValidate,
  loadSlayerBundle,
  translateSlayerQueryNames
} = await import('./slayer.ts?slayer-test-real');

const HERE = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(HERE, '..', '..', 'migrations');

function buildD1(sqlite: Database) {
  const wrap = (sql: string) => ({
    bind(...args: unknown[]) {
      return {
        async first<T>(): Promise<T | null> {
          const row = sqlite.query(sql).get(...(args as never[]));
          return (row ?? null) as T | null;
        },
        async all<T>(): Promise<{ results: T[] }> {
          return { results: sqlite.query(sql).all(...(args as never[])) as T[] };
        },
        async run() {
          const info = sqlite.query(sql).run(...(args as never[]));
          return { meta: { changes: Number(info.changes) } };
        }
      };
    },
    async first<T>(): Promise<T | null> {
      const row = sqlite.query(sql).get();
      return (row ?? null) as T | null;
    },
    async all<T>(): Promise<{ results: T[] }> {
      return { results: sqlite.query(sql).all() as T[] };
    },
    async run() {
      sqlite.query(sql).run();
      return { meta: { changes: 0 } };
    }
  });
  return {
    async batch(): Promise<void> {},
    prepare: (sql: string) => wrap(sql)
  } as unknown as Env['DB'];
}

let sqlite: Database;
let env: Env;
const ctx = { orgId: 'org-1', organizationId: 'org-1', sub: 'u-1' } as unknown as Identity;

function applyMigrations(): void {
  for (const file of readdirSync(MIGRATIONS_DIR).filter((n) => n.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf-8'));
  }
}

async function seed(): Promise<void> {
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO data_connections (id, org_id, name, db_type, config_json, created_by, created_at, updated_at)
     VALUES ('dc-1', 'org-1', 'Warehouse', 'clickhouse', '{}', 'u-1', ?, ?)`
  ).bind(now, now).run();
  await env.DB.prepare(
    `INSERT INTO semantic_models (id, org_id, data_connection_id, name, base_table, primary_key, time_column, dimensions_json, source, created_by, created_at, updated_at)
     VALUES ('m-1', 'org-1', 'dc-1', 'orders', 'public.orders', 'id',
             NULL, '[{"name":"status","column":"status","type":"varchar"},{"name":"amount","column":"amount","type":"decimal(10,2)"}]',
             'manual', 'u-1', ?, ?)`
  ).bind(now, now).run();
  await env.DB.prepare(
    `INSERT INTO metrics (id, org_id, model_id, name, aggregation, expression, formula, filters_json, source, created_by, created_at, updated_at)
     VALUES ('met-1', 'org-1', 'm-1', 'rev', 'sum', 'amount', NULL, '[]', 'manual', 'u-1', ?, ?)`
  ).bind(now, now).run();
  await env.DB.prepare(
    `INSERT INTO metrics (id, org_id, model_id, name, aggregation, expression, formula, filters_json, source, created_by, created_at, updated_at)
     VALUES ('met-2', 'org-1', 'm-1', 'aov', 'avg', 'amount', 'sum(amount) / count(*)', '[]', 'manual', 'u-1', ?, ?)`
  ).bind(now, now).run();
}

// --- sidecar stub -----------------------------------------------------------

type FetchCall = { url: string; method: string; body: unknown };
let fetchCalls: FetchCall[] = [];
let realFetch: typeof fetch | undefined;

function stubSidecar(handlers: Record<string, (body: unknown) => { status: number; data: unknown }>): void {
  realFetch = globalThis.fetch;
  fetchCalls = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    let body: unknown = null;
    try {
      body = init?.body ? JSON.parse(init.body as string) : null;
    } catch {
      body = null;
    }
    fetchCalls.push({ url, method, body });
    const path = url.replace(/^https?:\/\/[^/]+/, '');
    const key = `${method} ${path}`;
    const handler = handlers[key] ?? handlers['*'];
    if (!handler) return Response.json({ detail: 'not stubbed' }, { status: 500 });
    const { status, data } = handler(body);
    return Response.json(data, { status });
  }) as typeof fetch;
}

function sidecarCalls(path: string): FetchCall[] {
  return fetchCalls.filter((c) => c.url.endsWith(path));
}

beforeEach(() => {
  sqlite = new Database(':memory:');
  applyMigrations();
  env = { DB: buildD1(sqlite) } as Env;
});

afterEach(() => {
  if (realFetch) {
    globalThis.fetch = realFetch;
    realFetch = undefined;
  }
  sqlite.close();
});

function post(path: string, body: unknown): Request {
  return new Request(`https://gateway.internal${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

describe('slayer models discovery (DB-served, no sidecar)', () => {
  test('lists visible models with D0-1 measure kinds and slayer names', async () => {
    await seed();
    stubSidecar({});
    const res = await handleSlayerModels(env, ctx, new Request('https://gateway.internal/api/slayer/models'));
    expect(res.status).toBe(200);
    const json = (await res.json()) as { success: boolean; data: Array<{ slayerName: string; measures: Array<{ kind: string; formula: string }> }> };
    expect(json.success).toBe(true);
    expect(json.data).toHaveLength(1);
    expect(json.data[0].slayerName).toBe('org_org_1__orders');
    expect(json.data[0].measures).toEqual([
      { name: 'rev', slayerName: 'rev', formula: 'sum(amount)', kind: 'simple' },
      { name: 'aov', slayerName: 'aov', formula: 'sum(amount) / count(*)', kind: 'formula' }
    ]);
    expect(fetchCalls).toHaveLength(0);
  });

  test('model detail returns the converted SlayerModel document', async () => {
    await seed();
    stubSidecar({});
    const res = await handleSlayerModel(env, ctx, 'm-1', new Request('https://gateway.internal/api/slayer/models/m-1'));
    const json = (await res.json()) as {
      success: boolean;
      data: { chainlake: { modelId: string }; slayer: { name: string; data_source: string; sql_table: string; columns: unknown[]; measures: unknown[] } };
    };
    expect(json.data.chainlake.modelId).toBe('m-1');
    expect(json.data.slayer.name).toBe('org_org_1__orders');
    expect(json.data.slayer.data_source).toBe('org_org_1__Warehouse');
    expect(json.data.slayer.sql_table).toBe('public.orders');
    expect(json.data.slayer.columns).toHaveLength(2);
    expect(json.data.slayer.measures).toHaveLength(2);
  });

  test('model detail carries active relationship joins', async () => {
    await seed();
    stubSidecar({});
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO semantic_models
        (id, org_id, data_connection_id, name, base_table, primary_key, time_column,
         dimensions_json, source, created_by, created_at, updated_at)
       VALUES ('m-2', 'org-1', 'dc-1', 'customers', 'public.customers', 'id', NULL,
               ?, 'manual', 'u-1', ?, ?)`
    )
      .bind(JSON.stringify([{ name: 'id', column: 'id' }, { name: 'region', column: 'region' }]), now, now)
      .run();
    await upsertResourcePermission(env, {
      resourceType: 'semantic_model',
      resourceId: 'm-2',
      orgId: 'org-1',
      ownerUserId: 'u-1',
      scope: 'org'
    });
    await env.DB.prepare(
      `INSERT INTO semantic_model_relationships
        (id, org_id, source_model_id, target_model_id, source_columns_json, target_columns_json,
         cardinality, cross_filter_direction, join_type, is_active, name, description, source,
         created_by, created_at, updated_at)
       VALUES ('rel-1', 'org-1', 'm-1', 'm-2', '["customer_id"]', '["id"]',
               'many_to_one', 'single', 'left', 1, 'orders_customers', NULL, 'manual', 'u-1', ?, ?)`
    )
      .bind(now, now)
      .run();

    const res = await handleSlayerModel(env, ctx, 'm-1', new Request('https://gateway.internal/api/slayer/models/m-1'));
    const json = (await res.json()) as {
      data: {
        slayer: { joins: Array<Record<string, unknown>> };
        joinedFields: Array<Record<string, unknown>>;
      };
    };
    expect(json.data.slayer.joins).toEqual([
      {
        target_model: 'org_org_1__customers',
        join_pairs: [['customer_id', 'id']],
        join_type: 'left',
        cardinality: 'many_to_one',
        name: 'orders_customers'
      }
    ]);
    expect(json.data.joinedFields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: 'org_org_1__customers.region',
          label: 'customers.region',
          modelName: 'customers',
          kind: 'dimension'
        })
      ])
    );

    // If the target becomes invisible, the edge must not leak its name.
    await env.DB.prepare(
      `UPDATE resource_permissions SET owner_user_id = 'u-other', scope = 'personal',
              shared_with_users = '[]'
        WHERE resource_type = 'semantic_model' AND resource_id = 'm-2'`
    ).run();
    const hidden = await handleSlayerModel(env, ctx, 'm-1', new Request('https://gateway.internal/api/slayer/models/m-1'));
    const hiddenJson = (await hidden.json()) as {
      data: {
        slayer: { joins?: Array<Record<string, unknown>> };
        joinedFields: Array<Record<string, unknown>>;
      };
    };
    expect(hiddenJson.data.slayer.joins).toBeUndefined();
    expect(hiddenJson.data.joinedFields).toEqual([]);
  });

  test('other-org models are invisible', async () => {
    await seed();
    stubSidecar({});
    const other = { ...ctx, organizationId: 'org-2', orgId: 'org-2' } as unknown as Identity;
    const res = await handleSlayerModel(env, ctx, 'nope', new Request('https://gateway.internal/api/slayer/models/nope'));
    expect(res.status).toBe(404);
    const res2 = await handleSlayerModels(env, other, new Request('https://gateway.internal/api/slayer/models'));
    const json = (await res2.json()) as { data: unknown[] };
    expect(json.data).toHaveLength(0);
  });
});

describe('slayer search (gateway keyword index)', () => {
  test('matches models, dimensions and measures with canonical slayer ids', async () => {
    await seed();
    stubSidecar({});
    const res = await handleSlayerSearch(env, ctx, post('/api/slayer/search', { q: 'ord' }));
    const json = (await res.json()) as { data: Array<{ kind: string; slayerId: string }> };
    expect(json.data.some((h) => h.kind === 'model')).toBe(true);
    for (const hit of json.data) {
      expect(hit.slayerId.startsWith('org_org_1__Warehouse.org_org_1__orders')).toBe(true);
    }
    const res2 = await handleSlayerSearch(env, ctx, post('/api/slayer/search', { q: 'aov' }));
    const json2 = (await res2.json()) as { data: Array<{ kind: string }> };
    expect(json2.data.some((h) => h.kind === 'measure')).toBe(true);
    expect(fetchCalls).toHaveLength(0);
  });
});

describe('slayer query compilation', () => {
  function compileStubs() {
    return {
      'GET /datasources/org_org_1__Warehouse': () => ({ status: 404, data: { detail: 'nope' } }),
      'POST /datasources': () => ({ status: 200, data: { status: 'created' } }),
      'POST /query': (body: unknown) => {
        const b = body as Record<string, unknown>;
        expect(b.dry_run).toBe(true);
        expect((b.source_model as Record<string, unknown>).name).toBe('org_org_1__orders');
        return { status: 200, data: { data: [], row_count: 0, columns: ['status'], sql: 'SELECT status FROM public.orders GROUP BY status LIMIT 100' } };
      }
    };
  }

  test('ensures the datasource stub then compiles inline with dry_run', async () => {
    await seed();
    stubSidecar(compileStubs());
    const res = await handleSlayerQuery(
      env,
      ctx,
      post('/api/slayer/query', { modelId: 'm-1', measures: ['sum(amount)'], dimensions: ['status'] })
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as { success: boolean; data: { sql: string } };
    expect(json.success).toBe(true);
    expect(json.data.sql).toContain('SELECT');
    // ensure-then-compile order: datasource lookup, registration, query.
    expect(sidecarCalls('/datasources/org_org_1__Warehouse')).toHaveLength(1);
    expect(sidecarCalls('/datasources')).toHaveLength(1);
    expect(sidecarCalls('/query')).toHaveLength(1);
    // compiler mode: stub carries type only, never credentials.
    const dsPost = sidecarCalls('/datasources')[0];
    expect(dsPost.body).toEqual({ name: 'org_org_1__Warehouse', type: 'clickhouse' });
  });

  test('compiles with referenced_models when the root has an active relationship', async () => {
    await seed();
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO semantic_models
        (id, org_id, data_connection_id, name, base_table, primary_key, time_column,
         dimensions_json, source, created_by, created_at, updated_at)
       VALUES ('m-2', 'org-1', 'dc-1', 'customers', 'public.customers', 'id', NULL,
               ?, 'manual', 'u-1', ?, ?)`
    )
      .bind(JSON.stringify([{ name: 'id', column: 'id' }, { name: 'region', column: 'region' }]), now, now)
      .run();
    await upsertResourcePermission(env, {
      resourceType: 'semantic_model',
      resourceId: 'm-2',
      orgId: 'org-1',
      ownerUserId: 'u-1',
      scope: 'org'
    });
    await env.DB.prepare(
      `INSERT INTO semantic_model_relationships
        (id, org_id, source_model_id, target_model_id, source_columns_json, target_columns_json,
         cardinality, cross_filter_direction, join_type, is_active, name, description, source,
         created_by, created_at, updated_at)
       VALUES ('rel-1', 'org-1', 'm-1', 'm-2', '["customer_id"]', '["id"]',
               'many_to_one', 'single', 'left', 1, 'orders_customers', NULL, 'manual', 'u-1', ?, ?)`
    )
      .bind(now, now)
      .run();
    stubSidecar({
      'GET /datasources/org_org_1__Warehouse': () => ({ status: 404, data: { detail: 'nope' } }),
      'POST /datasources': () => ({ status: 200, data: { status: 'created' } }),
      'POST /query': (body: unknown) => {
        const b = body as Record<string, unknown>;
        const referenced = b.referenced_models as Array<Record<string, unknown>>;
        expect(referenced).toHaveLength(1);
        expect(referenced[0].name).toBe('org_org_1__customers');
        expect((b.source_model as Record<string, unknown>).joins).toEqual([
          expect.objectContaining({ target_model: 'org_org_1__customers' })
        ]);
        return { status: 200, data: { data: [], row_count: 0, columns: ['customers_bundle.region'], sql: 'SELECT 1' } };
      }
    });
    const res = await handleSlayerQuery(
      env,
      ctx,
      post('/api/slayer/query', {
        modelId: 'm-1',
        measures: ['sum(amount)'],
        dimensions: ['customers.region']
      })
    );
    expect(res.status).toBe(200);
    expect(sidecarCalls('/query')).toHaveLength(1);
  });

  test('translates display measure/column names and joined paths to SLayer spellings', async () => {
    await seed();
    const now = new Date().toISOString();
    await env.DB.prepare(
      `UPDATE semantic_models SET dimensions_json = ? WHERE id = 'm-1'`
    )
      .bind(JSON.stringify([
        { name: 'Customer ID', column: 'customer_id' },
        { name: 'Amount', column: 'amount' }
      ]))
      .run();
    await env.DB.prepare(
      `INSERT INTO metrics
        (id, org_id, model_id, name, aggregation, expression, formula, filters_json, source, created_by, created_at, updated_at)
       VALUES ('met-space', 'org-1', 'm-1', 'Total Revenue', 'sum', 'amount', NULL, '[]', 'manual', 'u-1', ?, ?)`
    )
      .bind(now, now)
      .run();
    await env.DB.prepare(
      `INSERT INTO semantic_models
        (id, org_id, data_connection_id, name, base_table, primary_key, time_column,
         dimensions_json, source, created_by, created_at, updated_at)
       VALUES ('m-2', 'org-1', 'dc-1', 'customers', 'public.customers', 'id', NULL,
               ?, 'manual', 'u-1', ?, ?)`
    )
      .bind(JSON.stringify([{ name: 'id', column: 'id' }, { name: 'region', column: 'region' }]), now, now)
      .run();
    await upsertResourcePermission(env, {
      resourceType: 'semantic_model',
      resourceId: 'm-2',
      orgId: 'org-1',
      ownerUserId: 'u-1',
      scope: 'org'
    });
    await env.DB.prepare(
      `INSERT INTO semantic_model_relationships
        (id, org_id, source_model_id, target_model_id, source_columns_json, target_columns_json,
         cardinality, cross_filter_direction, join_type, is_active, name, description, source,
         created_by, created_at, updated_at)
       VALUES ('rel-space', 'org-1', 'm-1', 'm-2', '["Customer ID"]', '["id"]',
               'many_to_one', 'single', 'left', 1, 'orders_customers', NULL, 'manual', 'u-1', ?, ?)`
    )
      .bind(now, now)
      .run();

    const bundle = await loadSlayerBundle(env, ctx, 'm-1');
    expect(bundle.rootDoc.measures).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'Total_Revenue', label: 'Total Revenue' })
      ])
    );
    expect(bundle.rootDoc.joins?.[0].join_pairs).toEqual([['Customer_ID', 'id']]);
    expect(
      translateSlayerQueryNames(bundle, {
        measures: ['Total Revenue'],
        dimensions: ['customers.region'],
        filters: []
      })
    ).toEqual({
      measures: ['Total_Revenue'],
      dimensions: ['org_org_1__customers.region'],
      filters: []
    });
  });

  test('unmapped engine fails loudly before touching the sidecar', async () => {
    await seed();
    await env.DB.prepare(`UPDATE data_connections SET db_type = 'fakedb' WHERE id = 'dc-1'`).run();
    stubSidecar({
      '*': () => {
        throw new Error('sidecar must not be called');
      }
    });
    const res = await handleSlayerQuery(
      env,
      ctx,
      post('/api/slayer/query', { modelId: 'm-1', measures: ['sum(amount)'], dimensions: [] })
    );
    expect(res.status).toBe(400);
    expect(fetchCalls).toHaveLength(0);
  });

  test('execute:true runs the governed connector path and audits the query', async () => {
    await seed();
    stubSidecar({
      ...compileStubs(),
      // NOTE: the connector module itself is process-globally mocked by
      // other suites (see tools.test.ts), so this test must not assert the
      // exact row shape — whichever implementation runs, one row comes back.
      // Wire-format mapping is covered by the connector's own tests.
      'POST /connectors/execute': () => ({
        status: 200,
        data: { rows: [['x']], columns: ['status'], column_types: ['String'], row_count: 1 }
      })
    });
    const res = await handleSlayerQuery(
      env,
      ctx,
      post('/api/slayer/query', { modelId: 'm-1', measures: ['sum(amount)'], dimensions: ['status'], execute: true })
    );
    const json = (await res.json()) as { success: boolean; data: { status: string; rows: unknown[]; sql: string; queryId: string } };
    expect(json.success).toBe(true);
    expect(json.data.status).toBe('success');
    // Row content depends on whichever connector mock won the
    // process-global registry (see note above) — only the execution
    // proof (audited query row) is asserted here.
    expect(Array.isArray(json.data.rows)).toBe(true);
    expect(json.data.sql).toContain('SELECT');
    expect(json.data.queryId).toBeTruthy();
    // The execution is audited as a metric-layer query.
    const audit = await env.DB.prepare(`SELECT source, status FROM queries WHERE id = ?`)
      .bind(json.data.queryId)
      .first<{ source: string; status: string }>();
    expect(audit?.source).toBe('metric_query');
    expect(audit?.status).toBe('success');
  });
});

describe('slayer validate', () => {
  test('validates the bundle via dry_run and reports ok', async () => {
    await seed();
    stubSidecar({
      'GET /datasources/org_org_1__Warehouse': () => ({ status: 200, data: { name: 'x', type: 'clickhouse' } }),
      'POST /query': (body: unknown) => {
        const b = body as Record<string, unknown>;
        expect((b.source_model as Record<string, unknown>).name).toBe('org_org_1__orders');
        expect(b.dry_run).toBe(true);
        expect(b.measures).toEqual(['count(*)']);
        return { status: 200, data: { data: [], row_count: 0, columns: ['x'], sql: 'SELECT 1' } };
      }
    });
    const res = await handleSlayerValidate(env, ctx, post('/api/slayer/validate', { modelId: 'm-1' }));
    const json = (await res.json()) as { success: boolean; data: Array<{ ok: boolean; issues: string[] }> };
    expect(json.data).toHaveLength(1);
    expect(json.data[0]).toMatchObject({ modelId: 'm-1', ok: true, issues: [] });
  });

  test('sidecar 400 surfaces as issues, not a throw', async () => {
    await seed();
    stubSidecar({
      'GET /datasources/org_org_1__Warehouse': () => ({ status: 200, data: { name: 'x', type: 'clickhouse' } }),
      'POST /query': () => ({ status: 400, data: { detail: 'bad formula' } })
    });
    const res = await handleSlayerValidate(env, ctx, post('/api/slayer/validate', { modelId: 'm-1' }));
    const json = (await res.json()) as { success: boolean; data: Array<{ ok: boolean; issues: string[] }> };
    expect(json.data[0]).toMatchObject({ ok: false, issues: ['bad formula'] });
  });
});

describe('slayer query timeDimensions (validated time bucketing)', () => {
  async function seedTimeModel(): Promise<void> {
    await seed();
    await env.DB.prepare(`UPDATE semantic_models SET time_column = ?, dimensions_json = ? WHERE id = 'm-1'`)
      .bind(
        'created_at',
        JSON.stringify([
          { name: 'day', column: 'created_at', type: 'timestamp' },
          { name: 'status', column: 'status', type: 'varchar' },
          { name: 'amount', column: 'amount', type: 'decimal(10,2)' }
        ])
      )
      .run();
  }

  function timeStubs() {
    return {
      'GET /datasources/org_org_1__Warehouse': () => ({ status: 404, data: { detail: 'nope' } }),
      'POST /datasources': () => ({ status: 200, data: { status: 'created' } }),
      'POST /query': (body: unknown) => {
        const b = body as Record<string, unknown>;
        expect(b.dry_run).toBe(true);
        return { status: 200, data: { data: [], row_count: 0, columns: ['status'], sql: 'SELECT status FROM public.orders GROUP BY status LIMIT 100' } };
      }
    };
  }

  test('valid time dimension compiles with the expected time_dimensions entry', async () => {
    await seedTimeModel();
    stubSidecar({
      ...timeStubs(),
      'POST /query': (body: unknown) => {
        const b = body as Record<string, unknown>;
        expect(b.time_dimensions).toEqual([{ dimension: 'day', granularity: 'month' }]);
        expect(b.dimensions).toEqual(['status']);
        return { status: 200, data: { data: [], row_count: 0, columns: ['status'], sql: 'SELECT 1' } };
      }
    });
    const res = await handleSlayerQuery(
      env,
      ctx,
      post('/api/slayer/query', {
        modelId: 'm-1',
        measures: ['sum(amount)'],
        dimensions: ['status'],
        timeDimensions: [{ dimension: 'day', granularity: 'month' }]
      })
    );
    expect(res.status).toBe(200);
    expect(sidecarCalls('/query')).toHaveLength(1);
  });

  test('undeclared time dimension is rejected before any sidecar call', async () => {
    await seedTimeModel();
    stubSidecar(timeStubs());
    const res = await handleSlayerQuery(
      env,
      ctx,
      post('/api/slayer/query', {
        modelId: 'm-1',
        measures: ['sum(amount)'],
        dimensions: [],
        timeDimensions: [{ dimension: 'status', granularity: 'month' }]
      })
    );
    expect(res.status).toBe(400);
    const payload = (await res.json()) as { error: { message: string } };
    expect(payload.error.message).toMatch(/declared time column/);
    expect(fetchCalls).toHaveLength(0);
  });

  test('unknown time dimension is rejected before any sidecar call', async () => {
    await seedTimeModel();
    stubSidecar(timeStubs());
    const res = await handleSlayerQuery(
      env,
      ctx,
      post('/api/slayer/query', {
        modelId: 'm-1',
        measures: ['sum(amount)'],
        dimensions: [],
        timeDimensions: [{ dimension: 'nope', granularity: 'month' }]
      })
    );
    expect(res.status).toBe(400);
    expect(fetchCalls).toHaveLength(0);
  });

  test('unsupported granularity is rejected before any sidecar call', async () => {
    await seedTimeModel();
    stubSidecar(timeStubs());
    const res = await handleSlayerQuery(
      env,
      ctx,
      post('/api/slayer/query', {
        modelId: 'm-1',
        measures: ['sum(amount)'],
        dimensions: [],
        timeDimensions: [{ dimension: 'day', granularity: 'fortnight' }]
      })
    );
    expect(res.status).toBe(400);
    const payload = (await res.json()) as { error: { message: string } };
    expect(payload.error.message).toMatch(/Unsupported time granularity/);
    expect(fetchCalls).toHaveLength(0);
  });

  test('missing model time_column is rejected before any sidecar call', async () => {
    await seed();
    stubSidecar(timeStubs());
    const res = await handleSlayerQuery(
      env,
      ctx,
      post('/api/slayer/query', {
        modelId: 'm-1',
        measures: ['sum(amount)'],
        dimensions: [],
        timeDimensions: [{ dimension: 'status', granularity: 'month' }]
      })
    );
    expect(res.status).toBe(400);
    expect(fetchCalls).toHaveLength(0);
  });

  test('non-array timeDimensions is rejected before any sidecar call', async () => {
    await seedTimeModel();
    stubSidecar(timeStubs());
    const res = await handleSlayerQuery(
      env,
      ctx,
      post('/api/slayer/query', {
        modelId: 'm-1',
        measures: ['sum(amount)'],
        dimensions: [],
        timeDimensions: { dimension: 'day', granularity: 'month' }
      })
    );
    expect(res.status).toBe(400);
    expect(fetchCalls).toHaveLength(0);
  });

  test('conflicting granularities on one column are rejected before any sidecar call', async () => {
    await seedTimeModel();
    stubSidecar(timeStubs());
    const res = await handleSlayerQuery(
      env,
      ctx,
      post('/api/slayer/query', {
        modelId: 'm-1',
        measures: ['sum(amount)'],
        dimensions: [],
        timeDimensions: [
          { dimension: 'day', granularity: 'month' },
          { dimension: 'day', granularity: 'year' }
        ]
      })
    );
    expect(res.status).toBe(400);
    const payload = (await res.json()) as { error: { message: string } };
    expect(payload.error.message).toMatch(/Conflicting time granularities/);
    expect(fetchCalls).toHaveLength(0);
  });
});
