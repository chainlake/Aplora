// Integration tests for the Dashboard Filter / Variable DSL — Batch 4.
//
// Covers the acceptance criteria (§6):
//   - A `dimension_filter` variable bound to TWO metric-backed charts causes
//     BOTH charts to refresh (re-executed against their metric), with no
//     charts reported skipped.
//   - A subscribed chart that is NOT metric-backed (legacy query_id snapshot,
//     i.e. no `metric_refs_json`) is left UNCHANGED and reported under
//     `skipped` with reason `legacy_query_id`.
//   - Creating two variables with the same name on one dashboard fails with 409.
//   - Applying a variable only re-executes the charts BOUND to it; an unbound
//     metric-backed chart is left untouched.
//
// The connector is mocked so the metric re-execution hits no live ClickHouse.

import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import * as connector from '../connectors/connector';
import { DataSourceAccessDeniedError } from '../connectors/connector';
import { upsertResourcePermission } from '../permissions';
import type { ResourceType, Scope } from '../permissions/types';
import {
  handleDashboardVariableCreate,
  listDashboardVariables,
  handleDashboardVariableApply,
  handleChartBindingsUpdate
} from './dashboard-variables';
import type { Env, Identity } from '../types';

const MIGRATIONS_DIR = join(import.meta.dir, '..', '..', 'migrations');

const queryConnectorSpy = mock(
  (_env: unknown, _conn: unknown, _sql: string, _params?: unknown): Promise<{ data: Record<string, unknown>[]; meta: { name: string; type: string }[]; rows: number; stats: object }> =>
    Promise.resolve({
      data: [{ chain: 'eth', metric_value: 1 }],
      meta: [{ name: 'chain', type: 'String' }, { name: 'metric_value', type: 'UInt64' }],
      rows: 1,
      stats: {}
    })
);
// Mutable impl so individual tests can force an access-denied outcome from the
// connection layer (see the `data_source_not_visible` apply test below).
let getDefaultConnectionImpl: (
  env: Env,
  ctx: Identity,
  scope: { orgId: string; projectId?: string | null }
) => Promise<{ id: string; db_type: string; config: Record<string, unknown> }> = async () => ({
  id: 'test-conn-id',
  db_type: 'clickhouse',
  config: {}
});
// Metric execution resolves the MODEL's own connection (getConnectionById),
// so the mock covers both resolvers; individual tests can deny either one.
let getConnectionByIdImpl: (
  env: Env,
  ctx: Identity,
  connectionId: string
) => Promise<{ id: string; db_type: string; config: Record<string, unknown> }> = async () => ({
  id: 'test-conn-id',
  db_type: 'clickhouse',
  config: {}
});
mock.module('../connectors/connector', () => ({
  ...connector,
  getDefaultConnection: (env, ctx, scope) => getDefaultConnectionImpl(env, ctx, scope),
  getConnectionById: (env, ctx, connectionId) => getConnectionByIdImpl(env, ctx, connectionId),
  queryConnector: queryConnectorSpy
}));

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
    sqlite.transaction(() => {
      sqlite.exec(sql);
    })();
  }
}

let sqlite: Database;
let env: Env;

const testConn = () => ({ id: 'test-conn-id', db_type: 'clickhouse', config: {} });

beforeEach(() => {
  sqlite = new Database(':memory:');
  applyMigrations(sqlite);
  env = { DB: buildD1(sqlite) } as Env;
  queryConnectorSpy.mockClear();
  getDefaultConnectionImpl = testConn;
  getConnectionByIdImpl = testConn;
});

afterEach(() => {
  // Restore the connection-layer mock so the throw-impl forced by a specific
  // test never leaks to test files that run after this one in the shared
  // module registry.
  getDefaultConnectionImpl = testConn;
  getConnectionByIdImpl = testConn;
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
  return new Request('https://gateway/api/test', {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

async function seedProject(_opts: { orgId: string; projectId: string; createdBy: string }): Promise<void> {
  // Batch 5 (migration 0055): `projects` is dropped. No-op so existing call
  // sites still compile.
}

async function seedMember(_opts: { projectId: string; userId: string; role: 'admin' | 'member' | 'viewer' }): Promise<void> {
  // Batch 5 (migration 0055): `project_members` is dropped. No-op so existing
  // call sites still compile.
}

async function seedResourcePermission(opts: { type: ResourceType; id: string; orgId: string; ownerUserId: string; scope: Scope }): Promise<void> {
  // Batch 5: `owner_project_id` / `shared_with_projects` are dropped; route
  // through the real upsert so seeds track the production schema.
  await upsertResourcePermission(env, {
    resourceType: opts.type,
    resourceId: opts.id,
    orgId: opts.orgId,
    ownerUserId: opts.ownerUserId,
    scope: opts.scope
  });
}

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
  await seedResourcePermission({ type: 'semantic_model', id: opts.modelId, orgId: opts.orgId, ownerUserId: opts.createdBy, scope: 'org' });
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
  await seedResourcePermission({ type: 'dashboard', id: opts.dashboardId, orgId: opts.orgId, ownerUserId: opts.createdBy, scope: 'org' });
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

async function seedDashboardChart(opts: { instanceId: string; dashboardId: string; chartId: string | null; spec: object; boundVariables: string[] | null }): Promise<void> {
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO dashboard_charts (id, dashboard_id, title, chart_spec_json, position, created_at, chart_id, bound_variables_json)
     VALUES (?, ?, 'Chart', ?, 0, ?, ?, ?)`
  )
    .bind(opts.instanceId, opts.dashboardId, JSON.stringify(opts.spec), now, opts.chartId, opts.boundVariables ? JSON.stringify(opts.boundVariables) : null)
    .run();
}

async function getChartSpec(instanceId: string): Promise<{ rows: unknown[]; refreshedAt?: string }> {
  const row = await env.DB.prepare('SELECT chart_spec_json AS s FROM dashboard_charts WHERE id = ?').bind(instanceId).first<{ s: string }>();
  const parsed = JSON.parse(row?.s ?? '{}');
  return { rows: parsed.rows ?? [], refreshedAt: parsed.refreshedAt };
}

describe('Batch 4 — Dashboard Filter / Variable DSL', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
  });

  test('duplicate variable name on a dashboard returns 409', async () => {
    const ctx = makeIdentity();
    await seedDashboard({ dashboardId: 'd-1', orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });

    const first = await handleDashboardVariableCreate(
      env,
      ctx,
      'd-1',
      makeJsonRequest({ name: 'chain', type: 'dimension_filter', config: { dimension: 'chain' } })
    );
    expect(first.status).toBe(201);

    const dup = await handleDashboardVariableCreate(
      env,
      ctx,
      'd-1',
      makeJsonRequest({ name: 'chain', type: 'dimension_filter', config: { dimension: 'chain' } })
    );
    expect(dup.status).toBe(409);

    const listed = await listDashboardVariables(env, ctx, 'd-1');
    const body = (await listed.json()).data as Array<{ name: string }>;
    expect(body).toHaveLength(1);
  });

  test('dimension_filter bound to two metric-backed charts refreshes both, nothing skipped', async () => {
    const ctx = makeIdentity();
    await seedModel({ modelId: 'm-1', orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMetric({ metricId: 'metric-1', orgId: 'org-1', modelId: 'm-1', projectId: 'p-1' });
    await seedDashboard({ dashboardId: 'd-1', orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMetricChart({ chartId: 'chart-a', orgId: 'org-1', projectId: 'p-1', metricId: 'metric-1', spec: { chartType: 'bar', xAxis: 'chain', yAxis: 'metric_value', rows: [] } });
    await seedMetricChart({ chartId: 'chart-b', orgId: 'org-1', projectId: 'p-1', metricId: 'metric-1', spec: { chartType: 'bar', xAxis: 'chain', yAxis: 'metric_value', rows: [] } });
    await seedDashboardChart({ instanceId: 'dc-a', dashboardId: 'd-1', chartId: 'chart-a', spec: { chartType: 'bar', xAxis: 'chain', yAxis: 'metric_value', rows: [] }, boundVariables: ['chain'] });
    await seedDashboardChart({ instanceId: 'dc-b', dashboardId: 'd-1', chartId: 'chart-b', spec: { chartType: 'bar', xAxis: 'chain', yAxis: 'metric_value', rows: [] }, boundVariables: ['chain'] });

    const created = await handleDashboardVariableCreate(
      env,
      ctx,
      'd-1',
      makeJsonRequest({ name: 'chain', type: 'dimension_filter', config: { dimension: 'chain' } })
    );
    expect(created.status).toBe(201);

    queryConnectorSpy.mockClear();

    const apply = await handleDashboardVariableApply(env, ctx, 'd-1', 'chain', makeJsonRequest({ value: 'eth' }));
    expect(apply.status).toBe(200);
    const result = (await apply.json()).data as { refreshed: Array<{ chartId: string }>; skipped: Array<unknown> };
    expect(result.skipped).toHaveLength(0);
    expect(result.refreshed.map((r) => r.chartId).sort()).toEqual(['dc-a', 'dc-b']);
    // Each subscribed chart was re-executed against the connector exactly once.
    expect(queryConnectorSpy.mock.calls.length).toBe(2);

    const specA = await getChartSpec('dc-a');
    const specB = await getChartSpec('dc-b');
    expect(specA.rows).toHaveLength(1);
    expect(specB.rows).toHaveLength(1);
  });

  test('a chart whose data source is not visible is skipped with data_source_not_visible, spec untouched', async () => {
    const ctx = makeIdentity();
    await seedModel({ modelId: 'm-1', orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMetric({ metricId: 'metric-1', orgId: 'org-1', modelId: 'm-1', projectId: 'p-1' });
    await seedDashboard({ dashboardId: 'd-1', orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMetricChart({ chartId: 'chart-a', orgId: 'org-1', projectId: 'p-1', metricId: 'metric-1', spec: { chartType: 'bar', xAxis: 'chain', yAxis: 'metric_value', rows: [{ chain: 'eth' }] } });
    await seedDashboardChart({ instanceId: 'dc-a', dashboardId: 'd-1', chartId: 'chart-a', spec: { chartType: 'bar', xAxis: 'chain', yAxis: 'metric_value', rows: [{ chain: 'eth' }] }, boundVariables: ['chain'] });

    const created = await handleDashboardVariableCreate(
      env,
      ctx,
      'd-1',
      makeJsonRequest({ name: 'chain', type: 'dimension_filter', config: { dimension: 'chain' } })
    );
    expect(created.status).toBe(201);

    // Force the connection layer to deny visibility of the model's own
    // source, as getConnectionById does for a caller with no visibility
    // over it.
    getConnectionByIdImpl = async () => {
      throw new DataSourceAccessDeniedError();
    };

    const apply = await handleDashboardVariableApply(env, ctx, 'd-1', 'chain', makeJsonRequest({ value: 'eth' }));
    expect(apply.status).toBe(200);
    const result = (await apply.json()).data as { refreshed: Array<unknown>; skipped: Array<{ chartId: string; reason: string }> };
    // The chart is reported skipped with the permission-specific reason, not
    // conflated with dimension_not_supported / legacy_query_id.
    expect(result.refreshed).toHaveLength(0);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0].chartId).toBe('dc-a');
    expect(result.skipped[0].reason).toBe('data_source_not_visible');

    // The chart's cached snapshot is NOT overwritten with empty rows.
    const spec = await getChartSpec('dc-a');
    expect(spec.rows).toEqual([{ chain: 'eth' }]);
  });

  test('a subscribed non-metric-backed chart is unchanged and reported skipped (legacy_query_id)', async () => {
    const ctx = makeIdentity();
    await seedModel({ modelId: 'm-1', orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMetric({ metricId: 'metric-1', orgId: 'org-1', modelId: 'm-1', projectId: 'p-1' });
    await seedDashboard({ dashboardId: 'd-1', orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMetricChart({ chartId: 'chart-a', orgId: 'org-1', projectId: 'p-1', metricId: 'metric-1', spec: { chartType: 'bar', xAxis: 'chain', yAxis: 'metric_value', rows: [] } });
    // Legacy chart instance: chart_id NULL → no metric_refs_json → not metric-backed.
    await seedDashboardChart({ instanceId: 'dc-legacy', dashboardId: 'd-1', chartId: null, spec: { chartType: 'line', xAxis: 'x', yAxis: 'y', rows: [{ x: 1, y: 2 }] }, boundVariables: ['chain'] });

    const created = await handleDashboardVariableCreate(
      env,
      ctx,
      'd-1',
      makeJsonRequest({ name: 'chain', type: 'dimension_filter', config: { dimension: 'chain' } })
    );
    expect(created.status).toBe(201);

    const before = await getChartSpec('dc-legacy');
    const apply = await handleDashboardVariableApply(env, ctx, 'd-1', 'chain', makeJsonRequest({ value: 'eth' }));
    expect(apply.status).toBe(200);
    const result = (await apply.json()).data as { refreshed: Array<unknown>; skipped: Array<{ chartId: string; reason: string }> };
    expect(result.refreshed).toHaveLength(0);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0].chartId).toBe('dc-legacy');
    expect(result.skipped[0].reason).toBe('legacy_query_id');

    const after = await getChartSpec('dc-legacy');
    expect(after.rows).toEqual(before.rows);
  });

  test('applying a variable only refreshes charts bound to it (unbound chart untouched)', async () => {
    const ctx = makeIdentity();
    await seedModel({ modelId: 'm-1', orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMetric({ metricId: 'metric-1', orgId: 'org-1', modelId: 'm-1', projectId: 'p-1' });
    await seedDashboard({ dashboardId: 'd-1', orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMetricChart({ chartId: 'chart-a', orgId: 'org-1', projectId: 'p-1', metricId: 'metric-1', spec: { chartType: 'bar', xAxis: 'chain', yAxis: 'metric_value', rows: [] } });
    await seedMetricChart({ chartId: 'chart-b', orgId: 'org-1', projectId: 'p-1', metricId: 'metric-1', spec: { chartType: 'bar', xAxis: 'chain', yAxis: 'metric_value', rows: [] } });
    // Only chart A is bound to 'chain'. Chart B is intentionally unbound.
    await seedDashboardChart({ instanceId: 'dc-a', dashboardId: 'd-1', chartId: 'chart-a', spec: { chartType: 'bar', xAxis: 'chain', yAxis: 'metric_value', rows: [] }, boundVariables: ['chain'] });
    await seedDashboardChart({ instanceId: 'dc-b', dashboardId: 'd-1', chartId: 'chart-b', spec: { chartType: 'bar', xAxis: 'chain', yAxis: 'metric_value', rows: [{ stale: true }] }, boundVariables: null });

    const created = await handleDashboardVariableCreate(
      env,
      ctx,
      'd-1',
      makeJsonRequest({ name: 'chain', type: 'dimension_filter', config: { dimension: 'chain' } })
    );
    expect(created.status).toBe(201);

    const apply = await handleDashboardVariableApply(env, ctx, 'd-1', 'chain', makeJsonRequest({ value: 'eth' }));
    expect(apply.status).toBe(200);
    const result = (await apply.json()).data as { refreshed: Array<{ chartId: string }>; skipped: Array<unknown> };
    expect(result.refreshed.map((r) => r.chartId)).toEqual(['dc-a']);

    const specA = await getChartSpec('dc-a');
    const specB = await getChartSpec('dc-b');
    expect(specA.rows).toHaveLength(1);
    expect(specB.rows).toEqual([{ stale: true }]); // untouched
  });

  test('date_range applies a time_column filter to metric-backed charts', async () => {
    const ctx = makeIdentity();
    await seedModel({ modelId: 'm-1', orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner', timeColumn: 'created_at' });
    await seedMetric({ metricId: 'metric-1', orgId: 'org-1', modelId: 'm-1', projectId: 'p-1' });
    await seedDashboard({ dashboardId: 'd-1', orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMetricChart({ chartId: 'chart-a', orgId: 'org-1', projectId: 'p-1', metricId: 'metric-1', spec: { chartType: 'bar', xAxis: 'chain', yAxis: 'metric_value', rows: [] } });
    await seedDashboardChart({ instanceId: 'dc-a', dashboardId: 'd-1', chartId: 'chart-a', spec: { chartType: 'bar', xAxis: 'chain', yAxis: 'metric_value', rows: [] }, boundVariables: ['period'] });

    const created = await handleDashboardVariableCreate(
      env,
      ctx,
      'd-1',
      makeJsonRequest({ name: 'period', type: 'date_range', config: { modelId: 'm-1' } })
    );
    expect(created.status).toBe(201);

    queryConnectorSpy.mockClear();
    const apply = await handleDashboardVariableApply(
      env,
      ctx,
      'd-1',
      'period',
      makeJsonRequest({ value: { from: '2024-01-01', to: '2024-12-31' } })
    );
    expect(apply.status).toBe(200);
    const result = (await apply.json()).data as { refreshed: Array<{ chartId: string }>; skipped: Array<unknown> };
    expect(result.skipped).toHaveLength(0);
    expect(result.refreshed.map((r) => r.chartId)).toEqual(['dc-a']);
    // The generated SQL should carry two time_column binds, each wrapped in an
    // explicit toDateTime64(?, 3) cast so the comparison against the native
    // DateTime/DateTime64 column actually takes effect.
    const sql = queryConnectorSpy.mock.calls[0]?.[2] as string;
    expect(sql).toMatch(/created_at\s*>=\s*toDateTime64\(\?,\s*3\)/i);
    expect(sql).toMatch(/created_at\s*<=\s*toDateTime64\(\?,\s*3\)/i);
    const params = queryConnectorSpy.mock.calls[0]?.[3] as unknown[];
    expect(params).toContain('2024-01-01');
    expect(params).toContain('2024-12-31');
  });

  test('date_range apply rejects a malformed date string with invalid_value (no 500)', async () => {
    const ctx = makeIdentity();
    await seedModel({ modelId: 'm-1', orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner', timeColumn: 'created_at' });
    await seedMetric({ metricId: 'metric-1', orgId: 'org-1', modelId: 'm-1', projectId: 'p-1' });
    await seedDashboard({ dashboardId: 'd-1', orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMetricChart({ chartId: 'chart-a', orgId: 'org-1', projectId: 'p-1', metricId: 'metric-1', spec: { chartType: 'bar', xAxis: 'chain', yAxis: 'metric_value', rows: [] } });
    await seedDashboardChart({ instanceId: 'dc-a', dashboardId: 'd-1', chartId: 'chart-a', spec: { chartType: 'bar', xAxis: 'chain', yAxis: 'metric_value', rows: [] }, boundVariables: ['period'] });

    const created = await handleDashboardVariableCreate(
      env,
      ctx,
      'd-1',
      makeJsonRequest({ name: 'period', type: 'date_range', config: { modelId: 'm-1' } })
    );
    expect(created.status).toBe(201);

    queryConnectorSpy.mockClear();
    const apply = await handleDashboardVariableApply(
      env,
      ctx,
      'd-1',
      'period',
      makeJsonRequest({ value: { from: 'not-a-date', to: '2024-12-31' } })
    );
    expect(apply.status).toBe(200);
    const result = (await apply.json()).data as { refreshed: unknown[]; skipped: Array<{ chartId: string; reason: string }> };
    // The bad date must be rejected at the validation boundary, the chart left
    // untouched, and the connector never called.
    expect(result.refreshed).toHaveLength(0);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0].chartId).toBe('dc-a');
    expect(result.skipped[0].reason).toBe('invalid_value');
    expect(queryConnectorSpy).not.toHaveBeenCalled();
  });

  test('binding update persists the variable list on a chart instance', async () => {
    const ctx = makeIdentity();
    await seedModel({ modelId: 'm-1', orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMetric({ metricId: 'metric-1', orgId: 'org-1', modelId: 'm-1', projectId: 'p-1' });
    await seedDashboard({ dashboardId: 'd-1', orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMetricChart({ chartId: 'chart-a', orgId: 'org-1', projectId: 'p-1', metricId: 'metric-1', spec: { chartType: 'bar', xAxis: 'chain', yAxis: 'metric_value', rows: [] } });
    await seedDashboardChart({ instanceId: 'dc-a', dashboardId: 'd-1', chartId: 'chart-a', spec: { chartType: 'bar', xAxis: 'chain', yAxis: 'metric_value', rows: [] }, boundVariables: null });
    await handleDashboardVariableCreate(
      env,
      ctx,
      'd-1',
      makeJsonRequest({ name: 'chain', type: 'dimension_filter', config: { dimension: 'chain' } })
    );

    const patch = await handleChartBindingsUpdate(env, ctx, 'd-1', 'dc-a', makeJsonRequest({ boundVariables: ['chain'] }));
    expect(patch.status).toBe(200);
    const row = await env.DB.prepare('SELECT bound_variables_json AS b FROM dashboard_charts WHERE id = ?').bind('dc-a').first<{ b: string | null }>();
    expect(JSON.parse(row?.b ?? 'null')).toEqual(['chain']);
  });
});
