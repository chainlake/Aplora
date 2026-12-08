// Integration tests for the Chart <-> Metric wiring — Batch 3.
//
// Covers the acceptance criteria (§6):
//   - POST /api/charts with metricRefs generates the metric query once, persists a
//     `queries` row (source 'metric_query'), links its query_id onto the chart, and
//     stores a render-ready snapshot (rows + columns + sourceMetric) in config_json.
//   - POST /api/charts/:id/refresh re-executes a metric-backed chart and updates its
//     snapshot + query_id.
//   - POST /api/charts/:id/refresh on a legacy query_id chart returns an explicit
//     409 "does not support refresh" error.
//   - POST /api/charts with BOTH metricRefs and queryId is rejected (400).
//
// The connector is mocked (as in metrics.test.ts) so we assert the generated SQL /
// bind params + persisted rows without a live ClickHouse.

import { Database } from 'bun:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';

import * as connector from '../connectors/connector';
import { handleChartCreate, handleChartRefresh, handleChartsList } from './charts';
import { handleModels } from './semantic-models';
import { ensureMetricModelDependencyRegistered, handleMetrics } from './metrics';
import { __resetModelDependentCheckersForTesting as _resetCheckers } from './semantic-models';
import { __resetPromotionRequestGuardsForTesting as _resetGuards, upsertResourcePermission } from '../permissions';
import type { Env, Identity } from '../types';

const MIGRATIONS_DIR = join(import.meta.dir, '..', '..', 'migrations');

const queryConnectorSpy = mock(
  (_env: unknown, _conn: unknown, _sql: string, _params?: unknown): Promise<{ data: Record<string, unknown>[]; meta: { name: string; type: string }[]; rows: number; stats: object }> =>
    Promise.resolve({ data: [], meta: [], rows: 0, stats: {} })
);
mock.module('../connectors/connector', () => ({ ...connector, queryConnector: queryConnectorSpy }));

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
  return {
    // Execute each bound statement in order so `env.DB.batch([...])` (used by
    // the dashboard-snapshot sync) actually persists rows in the mock.
    async batch(statements: D1PreparedStatement[]): Promise<unknown[]> {
      const results: unknown[] = [];
      for (const stmt of statements as unknown as Array<{ run: () => Promise<unknown> }>) {
        results.push(await stmt.run());
      }
      return results;
    },
    prepare
  } as unknown as D1Database;
}

function applyMigrations(sqlite: Database): void {
  const files = readdirSync(MIGRATIONS_DIR).filter((name) => name.endsWith('.sql')).sort();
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
  _resetGuards();
  _resetCheckers();
  ensureMetricModelDependencyRegistered();
  queryConnectorSpy.mockClear();
});

afterEach(() => {
  _resetGuards();
  _resetCheckers();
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

async function seedDataConnection(opts: { id: string; orgId: string; projectId: string | null; scope: 'personal' | 'org' | 'platform'; createdBy: string; dbType?: string; name?: string; createdAt?: string }): Promise<void> {
  const now = new Date().toISOString();
  await env.DB.prepare(
    'INSERT INTO data_connections (id, org_id, name, db_type, config_json, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  )
    .bind(opts.id, opts.orgId, opts.name ?? 'DB', opts.dbType ?? 'clickhouse', '{}', opts.createdBy, opts.createdAt ?? now, now)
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

async function seedModel(): Promise<{ modelId: string }> {
  const res = await handleModels(
    env,
    makeIdentity({ sub: 'u-owner' }),
    makeJsonRequest({
      name: 'Orders Model',
      baseTable: 'default.analytics.orders',
      dataConnectionId: 'dc-1',
      projectId: 'p-1',
      dimensions: [
        { name: 'chain', column: 'chain' },
        { name: 'status', column: 'status' },
        { name: 'amount', column: 'amount' }
      ]
    }),
    new URL('https://gateway/api/models')
  );
  const data = (await res.json()).data as { id: string };
  return { modelId: data.id };
}

async function seedMetric(modelId: string): Promise<{ metricId: string }> {
  const res = await handleMetrics(
    env,
    makeIdentity({ sub: 'u-owner' }),
    makeJsonRequest({ name: 'Revenue', modelId, aggregation: 'sum', expression: 'amount', filters: [{ dimension: 'status', op: '=', value: 'completed' }] }),
    new URL('https://gateway/api/metrics')
  );
  return { metricId: (await res.json()).data.id as string };
}

/**
 * Save an existing chart asset onto a (new) dashboard the way
 * `addChartToDashboard` / the agent's `save_chart_to_dashboard` do: one
 * `dashboard_charts` row carrying its own frozen spec snapshot plus the
 * `chart_id` link back to the shared asset.
 */
async function seedDashboardWithChart(opts: {
  dashboardId: string;
  instanceId: string;
  chartId: string;
  spec: Record<string, unknown>;
}): Promise<void> {
  const now = new Date().toISOString();
  await env.DB.prepare(
    'INSERT INTO dashboards (id, org_id, user_id, title, is_public, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)'
  )
    .bind(opts.dashboardId, 'org-1', 'u-owner', `Dashboard ${opts.dashboardId}`, now, now)
    .run();
  await env.DB.prepare(
    'INSERT INTO dashboard_charts (id, dashboard_id, chart_id, title, chart_spec_json, position, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)'
  )
    .bind(opts.instanceId, opts.dashboardId, opts.chartId, 'Revenue by chain', JSON.stringify(opts.spec), now)
    .run();
}

function readSpec(instanceId: string): Promise<Record<string, unknown>> {
  return env.DB.prepare('SELECT chart_spec_json AS s FROM dashboard_charts WHERE id = ?')
    .bind(instanceId)
    .first<{ s: string }>()
    .then((row) => JSON.parse(row?.s ?? '{}') as Record<string, unknown>);
}

describe('Batch 3 — Chart <-> Metric wiring', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
    await seedDataConnection({ id: 'dc-1', orgId: 'org-1', projectId: 'p-1', scope: 'org', createdBy: 'u-owner' });
    queryConnectorSpy.mockImplementation((_e, _c, _sql, _p) =>
      Promise.resolve({
        data: [{ chain: 'eth', metric_value: 100 }],
        meta: [{ name: 'chain', type: 'String' }, { name: 'metric_value', type: 'UInt64' }],
        rows: 1,
        stats: {}
      })
    );
  });

  test('create via metricRefs generates a metric_query row, links query_id, and stores a render snapshot', async () => {
    const { modelId } = await seedModel();
    const { metricId } = await seedMetric(modelId);
    const ctx = makeIdentity({ sub: 'u-owner' });

    const res = await handleChartCreate(
      env,
      ctx,
      makeJsonRequest({
        title: 'Revenue by chain',
        chartType: 'bar',
        metricRefs: { metricId, groupBy: ['chain'], filters: [{ dimension: 'amount', op: '>', value: 42 }] },
        config: { xAxis: 'chain', yAxis: 'metric_value' }
      })
    );
    expect(res.status).toBe(201);
    const body = (await res.json()).data as {
      id: string;
      queryId: string;
      status: string;
      config: { sourceMetric: { metricId: string; metricName: string }; rows: unknown[]; columns: { name: string }[] };
    };
    expect(body.status).toBe('success');
    expect(body.queryId).toBeTruthy();
    expect(body.config.sourceMetric.metricId).toBe(metricId);
    expect(body.config.rows).toHaveLength(1);

    // Whitelist-generated metric SQL runs under the wider metric budget
    // (5 GiB / 60 s — see METRIC_QUERY_* in src/sql/policy.ts), not the
    // 1 GiB / 30 s ad-hoc cap.
    const executedSql = queryConnectorSpy.mock.calls[0][2] as string;
    expect(executedSql).toContain('max_execution_time = 60');
    expect(executedSql).toContain('max_bytes_to_read = 5368709120');

    // A queries row was persisted with source = 'metric_query' and the bound
    // params (not inlined) — proving the Batch 2 safe-execution path is reused.
    const stored = await env.DB.prepare('SELECT source, status, params_json AS p, sql_text AS s FROM queries WHERE id = ?')
      .bind(body.queryId)
      .first<{ source: string; status: string; p: string; s: string }>();
    expect(stored?.source).toBe('metric_query');
    expect(stored?.status).toBe('success');
    expect(stored?.p).toContain('completed');
    expect(stored?.p).toContain('42');
    expect(stored?.s).not.toContain('completed');
    expect(stored?.s).not.toContain('42');

    // The chart row records the metric ref + linked query.
    const chart = await env.DB.prepare('SELECT source, query_id AS q, metric_refs_json AS r FROM charts WHERE id = ?')
      .bind(body.id)
      .first<{ source: string; q: string; r: string }>();
    expect(chart?.source).toBe('metric');
    expect(chart?.q).toBe(body.queryId);
    const refs = JSON.parse(chart?.r ?? '{}');
    expect(refs.metrics).toEqual([metricId]);
    expect(refs.groupBy).toEqual(['chain']);
  });

  test('metric executes on the model source, not the session default', async () => {
    // The model lives on dc-1 (clickhouse); a newer postgres source becomes
    // the session default. Executing on the default would run ClickHouse SQL
    // on PostgreSQL — the live multi-source failure.
    const { modelId } = await seedModel();
    const { metricId } = await seedMetric(modelId);
    await seedDataConnection({ id: 'dc-pg', orgId: 'org-1', projectId: 'p-1', scope: 'org', createdBy: 'u-owner', dbType: 'postgres', name: 'Warehouse PG', createdAt: '2026-06-01T00:00:00.000Z' });
    await env.DB.prepare("UPDATE data_connections SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = 'dc-1'").run();
    const res = await handleChartCreate(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({
        title: 'Revenue by chain',
        chartType: 'bar',
        metricRefs: { metricId, groupBy: ['chain'], filters: [] },
        config: {}
      })
    );
    expect(res.status).toBe(201);
    const calls = queryConnectorSpy.mock.calls as unknown[][];
    expect(calls.length).toBeGreaterThan(0);
    expect((calls[calls.length - 1]![1] as { id: string }).id).toBe('dc-1');
  });

  test('creation with no visible data source records the access-denied reason (status failed)', async () => {
    await seedMember({ projectId: 'p-1', userId: 'u-stranger', role: 'member' });
    const { modelId } = await seedModel();
    const { metricId } = await seedMetric(modelId);
    // Promote the model to org scope so u-stranger (an org member) can see it.
    // Without this, the new Batch 5 personal-by-default model scope would
    // hide the model from u-stranger, producing a 404 at the chart-create
    // gate rather than letting the no-visible-data-source branch fire.
    await env.DB.prepare(
      "UPDATE resource_permissions SET scope = 'org' WHERE resource_type = 'semantic_model' AND org_id = 'org-1'"
    ).run();
    // dc-1 becomes personal to u-other so even p-1 members cannot see it.
    // Seeded after model/metric creation because the creation gates validate
    // data-source visibility.
    await env.DB.prepare(
      "UPDATE resource_permissions SET scope = 'personal', owner_user_id = 'u-other' WHERE resource_type = 'data_source' AND resource_id = 'dc-1'"
    ).run();

    const res = await handleChartCreate(
      env,
      makeIdentity({ sub: 'u-stranger' }),
      makeJsonRequest({
        title: 'No access',
        chartType: 'bar',
        metricRefs: { metricId, groupBy: ['chain'] },
        config: { xAxis: 'chain', yAxis: 'metric_value' }
      })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()).data as { status: string; error: string; queryId: string };
    expect(body.status).toBe('failed');
    expect(body.error).toContain('do not have access to any data source');
    // The chart is still persisted, but the underlying query asset is failed —
    // not left running.
    const stored = await env.DB.prepare('SELECT status FROM queries WHERE id = ?').bind(body.queryId).first<{ status: string }>();
    expect(stored?.status).toBe('failed');
  });

  test('refresh re-executes a metric-backed chart and updates its snapshot + query_id', async () => {
    const { modelId } = await seedModel();
    const { metricId } = await seedMetric(modelId);
    const ctx = makeIdentity({ sub: 'u-owner' });

    const created = await handleChartCreate(
      env,
      ctx,
      makeJsonRequest({
        title: 'Revenue by chain',
        chartType: 'bar',
        metricRefs: { metricId, groupBy: ['chain'] },
        config: { xAxis: 'chain', yAxis: 'metric_value' }
      })
    );
    const createdBody = (await created.json()).data as { id: string; queryId: string; config: { rows: { metric_value: number }[] } };
    expect(createdBody.config.rows[0].metric_value).toBe(100);

    // New data on refresh.
    queryConnectorSpy.mockImplementation((_e, _c, _sql, _p) =>
      Promise.resolve({
        data: [{ chain: 'eth', metric_value: 250 }],
        meta: [{ name: 'chain', type: 'String' }, { name: 'metric_value', type: 'UInt64' }],
        rows: 1,
        stats: {}
      })
    );

    const refresh = await handleChartRefresh(env, ctx, createdBody.id, makeJsonRequest({}));
    expect(refresh.status).toBe(200);
    const refreshed = (await refresh.json()).data as { queryId: string; status: string; config: { rows: { metric_value: number }[] } };
    expect(refreshed.status).toBe('success');
    expect(refreshed.queryId).not.toBe(createdBody.queryId);
    expect(refreshed.config.rows[0].metric_value).toBe(250);

    const chart = await env.DB.prepare('SELECT query_id AS q FROM charts WHERE id = ?').bind(createdBody.id).first<{ q: string }>();
    expect(chart?.q).toBe(refreshed.queryId);
  });

  // Batch H: refreshing the shared asset must also refresh every dashboard
  // instance of it — otherwise the rebuilt data is invisible on the dashboards
  // the chart was saved to (each keeps its own frozen chart_spec_json).
  test('refresh syncs the chart_spec_json snapshot on every dashboard rendering the chart', async () => {
    const { modelId } = await seedModel();
    const { metricId } = await seedMetric(modelId);
    const ctx = makeIdentity({ sub: 'u-owner' });

    const created = await handleChartCreate(
      env,
      ctx,
      makeJsonRequest({
        title: 'Revenue by chain',
        chartType: 'bar',
        metricRefs: { metricId, groupBy: ['chain'] },
        config: { xAxis: 'chain', yAxis: 'metric_value' }
      })
    );
    const createdBody = (await created.json()).data as { id: string; config: Record<string, unknown> };

    // The same asset is saved onto two different dashboards.
    await seedDashboardWithChart({ dashboardId: 'd-1', instanceId: 'dc-inst-1', chartId: createdBody.id, spec: { ...createdBody.config, chartId: createdBody.id } });
    await seedDashboardWithChart({ dashboardId: 'd-2', instanceId: 'dc-inst-2', chartId: createdBody.id, spec: { ...createdBody.config, chartId: createdBody.id } });
    expect((await readSpec('dc-inst-1')).rows).toEqual([{ chain: 'eth', metric_value: 100 }]);

    queryConnectorSpy.mockImplementation((_e, _c, _sql, _p) =>
      Promise.resolve({
        data: [{ chain: 'eth', metric_value: 250 }],
        meta: [{ name: 'chain', type: 'String' }, { name: 'metric_value', type: 'UInt64' }],
        rows: 1,
        stats: {}
      })
    );

    const refresh = await handleChartRefresh(env, ctx, createdBody.id, makeJsonRequest({}));
    expect(refresh.status).toBe(200);
    const refreshed = (await refresh.json()).data as { sourceSql: string; config: { refreshedAt: string } };

    for (const instanceId of ['dc-inst-1', 'dc-inst-2']) {
      const spec = await readSpec(instanceId);
      expect(spec.rows).toEqual([{ chain: 'eth', metric_value: 250 }]);
      expect(spec.columns).toEqual([{ name: 'chain', type: 'String' }, { name: 'metric_value', type: 'UInt64' }]);
      expect(spec.sourceSql).toBe(refreshed.sourceSql);
      expect(spec.refreshedAt).toBe(refreshed.config.refreshedAt);
      // Display fields of the instance snapshot are preserved, not rewritten.
      expect(spec.chartType).toBe('bar');
      expect(spec.xAxis).toBe('chain');
      expect(spec.chartId).toBe(createdBody.id);
    }

    const dashboard = await env.DB.prepare('SELECT updated_at AS u FROM dashboards WHERE id = ?').bind('d-2').first<{ u: string }>();
    expect(dashboard?.u).toBe(refreshed.config.refreshedAt);
  });

  test('a failed refresh leaves the dashboard snapshots untouched', async () => {
    const { modelId } = await seedModel();
    const { metricId } = await seedMetric(modelId);
    const ctx = makeIdentity({ sub: 'u-owner' });

    const created = await handleChartCreate(
      env,
      ctx,
      makeJsonRequest({
        title: 'Revenue by chain',
        chartType: 'bar',
        metricRefs: { metricId, groupBy: ['chain'] },
        config: { xAxis: 'chain', yAxis: 'metric_value' }
      })
    );
    const createdBody = (await created.json()).data as { id: string; config: Record<string, unknown> };
    await seedDashboardWithChart({ dashboardId: 'd-1', instanceId: 'dc-inst-1', chartId: createdBody.id, spec: createdBody.config });

    queryConnectorSpy.mockImplementation(() => Promise.reject(new Error('ClickHouse is down')));
    const refresh = await handleChartRefresh(env, ctx, createdBody.id, makeJsonRequest({}));
    expect(refresh.status).toBe(200);
    expect((await refresh.json()).success).toBe(false);

    // The cached snapshot is still the last good result — not wiped to [].
    expect((await readSpec('dc-inst-1')).rows).toEqual([{ chain: 'eth', metric_value: 100 }]);
  });

  test('refresh on a legacy query_id chart returns explicit 409 "does not support refresh"', async () => {
    const ctx = makeIdentity({ sub: 'u-owner' });
    const now = new Date().toISOString();
    const queryId = 'q-legacy';
    await env.DB.prepare(
      `INSERT INTO queries (id, org_id, sql_text, params_json, source, session_id, executed_by, database_name, table_refs_json, status, row_count, duration_ms, bytes_scanned, error_message, result_schema_json, result_sample_json, created_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(queryId, 'org-1', 'SELECT 1', null, 'data_explorer', null, 'u-owner', null, '[]', 'success', 1, 5, null, null, '[]', '[]', now, now)
      .run();

    const created = await handleChartCreate(
      env,
      ctx,
      makeJsonRequest({ title: 'Legacy', chartType: 'line', queryId, config: { xAxis: 'x', yAxis: 'y' } })
    );
    expect(created.status).toBe(201);
    const chartId = (await created.json()).data.id as string;

    const refresh = await handleChartRefresh(env, ctx, chartId, makeJsonRequest({}));
    expect(refresh.status).toBe(409);
    const body = (await refresh.json()) as { success: false; error?: { message?: string } };
    expect(body.success).toBe(false);
    expect(body.error?.message ?? '').toMatch(/does not support refresh/i);
  });

  test('create with BOTH metricRefs and queryId is rejected (400)', async () => {
    const { modelId } = await seedModel();
    const { metricId } = await seedMetric(modelId);
    const ctx = makeIdentity({ sub: 'u-owner' });
    const res = await handleChartCreate(
      env,
      ctx,
      makeJsonRequest({
        chartType: 'bar',
        queryId: 'q-legacy',
        metricRefs: { metricId, groupBy: ['chain'] }
      })
    );
    expect(res.status).toBe(400);
  });
});

describe('Batch 1 unified spec — charts.config_json carries version + query/viz', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
    await seedDataConnection({ id: 'dc-1', orgId: 'org-1', projectId: 'p-1', scope: 'org', createdBy: 'u-owner' });
    queryConnectorSpy.mockImplementation(() =>
      Promise.resolve({
        data: [{ chain: 'eth', metric_value: 100 }],
        meta: [{ name: 'chain', type: 'String' }, { name: 'metric_value', type: 'UInt64' }],
        rows: 1,
        stats: {}
      })
    );
  });

  test('metric-backed create stores an executable v2 QuerySpec + VizSpec', async () => {
    const { modelId } = await seedModel();
    const { metricId } = await seedMetric(modelId);
    const res = await handleChartCreate(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({
        title: 'Revenue by chain',
        chartType: 'bar',
        metricRefs: { metricId, groupBy: ['chain'] },
        config: { xAxis: 'chain', yAxis: 'metric_value' }
      })
    );
    expect(res.status).toBe(201);
    const body = (await res.json()).data as { id: string; config: Record<string, unknown> };
    expect(body.config.version).toBe(2);
    expect(body.config.query).toMatchObject({
      kind: 'metric',
      metrics: [metricId],
      groupBy: ['chain']
    });
    expect(body.config.viz).toMatchObject({ type: 'bar', mapping: { x: 'chain', y: ['metric_value'] } });
    // Legacy consumers keep working: snapshot fields are unchanged.
    expect(body.config.chartType).toBe('bar');
    expect(body.config.rows).toHaveLength(1);
  });
});

describe('Batch 1 unified spec — multi-metric refs and query modifiers', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
    await seedDataConnection({ id: 'dc-1', orgId: 'org-1', projectId: 'p-1', scope: 'org', createdBy: 'u-owner' });
    queryConnectorSpy.mockImplementation(() =>
      Promise.resolve({
        data: [{ chain: 'eth', metric_value_0: 100, metric_value_1: 2 }],
        meta: [
          { name: 'chain', type: 'String' },
          { name: 'metric_value_0', type: 'UInt64' },
          { name: 'metric_value_1', type: 'UInt64' }
        ],
        rows: 1,
        stats: {}
      })
    );
  });

  async function seedMetricIn(modelId: string, overrides: Record<string, unknown>): Promise<{ metricId: string }> {
    const res = await handleMetrics(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({
        name: 'M',
        modelId,
        aggregation: 'sum',
        expression: 'amount',
        filters: [],
        ...overrides
      }),
      new URL('https://gateway/api/metrics')
    );
    return { metricId: ((await res.json()) as { data: { id: string } }).data.id };
  }

  test('create accepts metrics[] with orderBy/limit and stores them for refresh', async () => {
    const { modelId } = await seedModel();
    const second = await seedMetricIn(modelId, { name: 'Orders', aggregation: 'count', expression: null });
    const first = await seedMetricIn(modelId, { name: 'Revenue', aggregation: 'sum', expression: 'amount' });
    const res = await handleChartCreate(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({
        title: 'Multi',
        chartType: 'bar',
        metricRefs: {
          metrics: [first.metricId, second.metricId],
          groupBy: ['chain'],
          orderBy: [{ field: 'metric_value_0', direction: 'desc' }],
          limit: 50
        },
        config: {}
      })
    );
    expect(res.status).toBe(201);
    const body = (await res.json()).data as { id: string; config: Record<string, unknown> };
    expect(body.config.version).toBe(2);
    expect(body.config.query).toMatchObject({
      kind: 'metric',
      metrics: [first.metricId, second.metricId],
      limit: 50
    });
    const stored = await env.DB.prepare('SELECT metric_refs_json AS r FROM charts WHERE id = ?')
      .bind(body.id)
      .first<{ r: string }>();
    const storedRefs = JSON.parse(stored?.r ?? '{}');
    expect(storedRefs.metrics).toEqual([first.metricId, second.metricId]);
    expect(storedRefs.limit).toBe(50);
    const executed = queryConnectorSpy.mock.calls[0][2] as string;
    expect(executed).toContain('metric_value_0');
    expect(executed).toContain('metric_value_1');
    expect(executed).toContain('LIMIT 50');
  });

  test('refresh replays stored multi-metric refs; legacy single-metricId rows still refresh', async () => {
    const { modelId } = await seedModel();
    const { metricId } = await seedMetricIn(modelId, {});
    const created = await handleChartCreate(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ title: 'Legacy', chartType: 'bar', metricRefs: { metricId, groupBy: ['chain'] }, config: {} })
    );
    const createdId = ((await created.json()) as { data: { id: string } }).data.id;
    // Simulate a pre-Batch-1 row that only stored the singular shape.
    await env.DB.prepare('UPDATE charts SET metric_refs_json = ? WHERE id = ?')
      .bind(JSON.stringify({ metricId, groupBy: ['chain'], filters: [] }), createdId)
      .run();
    queryConnectorSpy.mockClear();
    const res = await handleChartRefresh(env, makeIdentity({ sub: 'u-owner' }), createdId, makeJsonRequest({}, 'POST'));
    expect(res.status).toBe(200);
    const body = (await res.json()).data as { status: string; rows: unknown[] };
    expect(body.status).toBe('success');
    expect(body.rows).toHaveLength(1);
    const executed = queryConnectorSpy.mock.calls[0][2] as string;
    expect(executed).toContain('AS metric_value');
  });

  test('invalid timeGrain/orderBy/limit are rejected with 400', async () => {
    const { modelId } = await seedModel();
    const { metricId } = await seedMetricIn(modelId, {});
    for (const metricRefs of [
      { metricId, groupBy: [], timeGrain: 'fortnight' },
      { metricId, groupBy: [], orderBy: [{ field: 'chain', direction: 'sideways' }] },
      { metricId, groupBy: [], limit: 0 },
      { metricRefs: undefined }
    ]) {
      const res = await handleChartCreate(
        env,
        makeIdentity({ sub: 'u-owner' }),
        makeJsonRequest({ title: 'Bad', chartType: 'bar', metricRefs, config: {} })
      );
      expect(res.status).toBe(400);
    }
  });
});

describe('GET /api/charts — Batch 3b asset picker', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
    await seedDataConnection({ id: 'dc-1', orgId: 'org-1', projectId: 'p-1', scope: 'org', createdBy: 'u-owner' });
    queryConnectorSpy.mockImplementation(() =>
      Promise.resolve({
        data: [{ chain: 'eth', metric_value: 1 }],
        meta: [{ name: 'chain', type: 'String' }, { name: 'metric_value', type: 'UInt64' }],
        rows: 1,
        stats: {}
      })
    );
  });

  async function makeChart(title: string, modelId?: string): Promise<string> {
    const mid = modelId ?? (await seedModel()).modelId;
    void mid;
    const { metricId } = await seedMetric(modelId);
    const res = await handleChartCreate(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ title, chartType: 'bar', metricRefs: { metricId, groupBy: ['chain'] }, config: {} })
    );
    expect(res.status).toBe(201);
    return ((await res.json()) as { data: { id: string } }).data.id;
  }

  test('lists only the callers own charts, newest first', async () => {
    const { modelId } = await seedModel();
    const first = await makeChart('First', modelId);
    const second = await makeChart('Second', modelId);
    // created_at has millisecond resolution: two charts minted in the same
    // millisecond tie on the newest-first ordering and the test flakes.
    // Pin distinct timestamps so the order is deterministic.
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    await env.DB.prepare('UPDATE charts SET created_at = ? WHERE id = ?')
      .bind(new Date(base).toISOString(), first).run();
    await env.DB.prepare('UPDATE charts SET created_at = ? WHERE id = ?')
      .bind(new Date(base + 1000).toISOString(), second).run();
    // Another user's chart must not leak into the list.
    // (D1 test migrations predate the `updated_at` column; omit it.)
    await env.DB.prepare(
      `INSERT INTO charts (id, org_id, query_id, chart_type, config_json, title, source, created_by, created_at)
       VALUES ('other-chart', 'org-1', NULL, 'bar', '{}', 'Other', 'metric', 'u-other', ?)`
    )
      .bind(new Date().toISOString())
      .run();
    const res = await handleChartsList(
      env,
      makeIdentity({ sub: 'u-owner' }),
      new Request('https://gateway/api/charts?limit=50', { method: 'GET' })
    );
    expect(res.status).toBe(200);
    const data = (await res.json()).data as Array<{ id: string; title: string; hasMetric: boolean }>;
    expect(data.map((c) => c.id)).toEqual([second, first]);
    expect(data[0]).toMatchObject({ title: 'Second', hasMetric: true });
  });

  test('rejects bad limits and requires auth context', async () => {
    for (const q of ['?limit=0', '?limit=99999', '?limit=abc']) {
      const res = await handleChartsList(
        env,
        makeIdentity({ sub: 'u-owner' }),
        new Request(`https://gateway/api/charts${q}`, { method: 'GET' })
      );
      expect(res.status).toBe(400);
    }
  });
});
