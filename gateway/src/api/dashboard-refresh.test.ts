// Tests for scheduled dashboard refresh (Phase 4a).
//
// Covers: schedule CRUD gating (mutate-only writes), the internal runner's
// dry-run listing, frozen-SQL re-execution with snapshot rewrite + run
// logging, the semantic recompile path (sidecar stubbed), and the
// failure path (snapshot untouched, failure counted, creator notified).
//
// The connector module is imported through a query-busted specifier and the
// plain specifier re-registered (same pattern as tools.test.ts): other
// suites poison the connector module process-globally, and the refresh
// cores call queryConnector for real execution.

import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { handleDashboard } from './dashboard';
import { upsertResourcePermission } from '../permissions';
import type { Env, Identity } from '../types';

const realConnector = await import('../connectors/connector.ts?refresh-test-real');
mock.module('../connectors/connector', () => realConnector);
const { handleCreateRefreshSchedule, handleRefreshDue } = await import('./dashboard-refresh.ts?refresh-test-real');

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
          const result = sqlite.query(sql).run(...(args as never[]));
          return { meta: { changes: result.changes } };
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
    batch(statements: Array<{ run: () => Promise<unknown> }>): Promise<unknown[]> {
      return Promise.all(statements.map((s) => s.run()));
    },
    prepare: (sql: string) => wrap(sql)
  } as unknown as Env['DB'];
}

let sqlite: Database;
let env: Env;
const TOKEN = 'test-internal-token';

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

function applyMigrations(): void {
  for (const file of readdirSync(MIGRATIONS_DIR).filter((n) => n.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf-8'));
  }
  // Notifications tables live only in the pg rollup (no sqlite migration
  // covers them yet) — create minimal shapes so the runner's failure
  // notification path is exercisable in sqlite tests.
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY, type TEXT, title TEXT, body TEXT, actions TEXT,
      org_id TEXT, created_by TEXT, context_id TEXT, created_at TEXT);
    CREATE TABLE IF NOT EXISTS notification_recipients (
      id TEXT PRIMARY KEY, notification_id TEXT, user_id TEXT, status TEXT,
      executed_action_ids TEXT, superseded INTEGER, created_at TEXT);`);
}

beforeEach(() => {
  sqlite = new Database(':memory:');
  applyMigrations();
  env = { DB: buildD1(sqlite), INTERNAL_PURGE_TOKEN: TOKEN } as unknown as Env;
});

afterEach(() => {
  sqlite.close();
});

function post(path: string, body: unknown, token = TOKEN): Request {
  return new Request(`https://gateway.internal${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(body)
  });
}

async function seedDashboard(owner = 'u-owner'): Promise<{ dashboardId: string; chartId: string; connectionId: string }> {
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO data_connections (id, org_id, name, db_type, config_json, created_by, created_at, updated_at)
     VALUES ('dc-1', 'org-1', 'Warehouse', 'clickhouse', '{}', 'u-owner', ?, ?)`
  ).bind(now, now).run();
  const { upsertResourcePermission } = await import('../permissions');
  await upsertResourcePermission(env, {
    resourceType: 'data_source',
    resourceId: 'dc-1',
    orgId: 'org-1',
    ownerUserId: 'u-owner',
    scope: 'org'
  });
  await upsertResourcePermission(env, {
    resourceType: 'data_source',
    resourceId: 'dc-1',
    orgId: 'org-1',
    ownerUserId: 'u-owner',
    scope: 'org'
  });
  const res = await handleDashboard(
    env,
    makeIdentity({ sub: owner }),
    new Request('https://gateway/api/dashboards', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Board',
        chart: { chartType: 'bar', xAxis: 'x', yAxis: 'y', sourceSql: 'SELECT 1 AS x' }
      })
    }),
    new URL('https://gateway/api/dashboards')
  );
  expect(res.status).toBe(201);
  const data = (await res.json()) as { data: { id: string; chartId: string } };
  return { dashboardId: data.data.id, chartId: data.data.chartId, connectionId: 'dc-1' };
}

async function seedModel(): Promise<string> {
  const now = new Date().toISOString();
  const modelId = 'm-1';
  await env.DB.prepare(
    `INSERT INTO semantic_models (id, org_id, data_connection_id, name, base_table, primary_key, time_column, dimensions_json, source, created_by, created_at, updated_at)
     VALUES (?, 'org-1', 'dc-1', 'orders', 'public.orders', 'id', NULL, ?, 'manual', 'u-owner', ?, ?)`
  )
    .bind(
      modelId,
      JSON.stringify([
        { name: 'status', column: 'status', type: 'varchar' },
        { name: 'amount', column: 'amount', type: 'decimal(10,2)' }
      ]),
      now,
      now
    )
    .run();
  return modelId;
}

let realFetch: typeof fetch | undefined;
let sidecarCalls: Array<{ url: string; method: string }> = [];

function stubFetch(
  handlers: Record<string, (body: unknown) => { status: number; data: unknown }>
): void {
  realFetch = globalThis.fetch;
  sidecarCalls = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    sidecarCalls.push({ url, method });
    let body: unknown = null;
    try {
      body = init?.body ? JSON.parse(init.body as string) : null;
    } catch {
      body = null;
    }
    const path = url.replace(/^https?:\/\/[^/]+/, '');
    const handler = handlers[`${method} ${path}`] ?? handlers['*'];
    if (!handler) return Response.json({ detail: 'not stubbed' }, { status: 500 });
    const { status, data } = handler(body);
    return Response.json(data, { status });
  }) as typeof fetch;
}

function restoreFetch(): void {
  if (realFetch) {
    globalThis.fetch = realFetch;
    realFetch = undefined;
  }
}

describe('refresh schedules CRUD', () => {
  test('create/list/update/delete round-trip with mutate gating', async () => {
    const { dashboardId, chartId } = await seedDashboard();
    const ctx = makeIdentity({ sub: 'u-owner' });
    const created = await handleCreateRefreshSchedule(
      env,
      ctx,
      dashboardId,
      post(`/api/dashboards/${dashboardId}/refresh-schedules`, { chartId, intervalSeconds: 3600 })
    );
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as { data: { id: string; intervalSeconds: number } };
    expect(createdBody.data.intervalSeconds).toBe(3600);

    const { handleListRefreshSchedules, handleUpdateRefreshSchedule, handleDeleteRefreshSchedule } = await import(
      './dashboard-refresh.ts?refresh-test-real'
    );
    const listed = await handleListRefreshSchedules(
      env,
      ctx,
      dashboardId,
      new Request(`https://gateway.internal/api/dashboards/${dashboardId}/refresh-schedules`)
    );
    const listedBody = (await listed.json()) as { data: Array<{ id: string }> };
    expect(listedBody.data).toHaveLength(1);

    const updated = await handleUpdateRefreshSchedule(
      env,
      ctx,
      createdBody.data.id,
      new Request(`https://gateway.internal/api/refresh-schedules/${createdBody.data.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ intervalSeconds: 7200, enabled: false })
      })
    );
    const updatedBody = (await updated.json()) as { data: { intervalSeconds: number; enabled: boolean } };
    expect(updatedBody.data.intervalSeconds).toBe(7200);
    expect(updatedBody.data.enabled).toBe(false);

    const deleted = await handleDeleteRefreshSchedule(
      env,
      ctx,
      createdBody.data.id,
      new Request(`https://gateway.internal/api/refresh-schedules/${createdBody.data.id}`, { method: 'DELETE' })
    );
    expect(deleted.status).toBe(200);
  });

  test('viewer without mutate rights gets 403; stranger gets 404', async () => {
    const { dashboardId } = await seedDashboard();
    await upsertResourcePermission(env, {
      resourceType: 'dashboard',
      resourceId: dashboardId,
      orgId: 'org-1',
      ownerUserId: 'u-owner',
      scope: 'personal',
      sharedWithUsers: ['u-viewer']
    });
    const viewer = makeIdentity({ sub: 'u-viewer' });
    const res = await handleCreateRefreshSchedule(
      env,
      viewer,
      dashboardId,
      post(`/api/dashboards/${dashboardId}/refresh-schedules`, { intervalSeconds: 3600 })
    );
    expect(res.status).toBe(403);
    const stranger = makeIdentity({ sub: 'u-stranger', orgId: 'org-9', organizationId: 'org-9' });
    const res2 = await handleCreateRefreshSchedule(
      env,
      stranger,
      dashboardId,
      post(`/api/dashboards/${dashboardId}/refresh-schedules`, { intervalSeconds: 3600 })
    );
    expect(res2.status).toBe(404);
  });

  test('synthetic personal-namespace identity can refresh (D0-2 org resolution)', async () => {
    // Regression: buildViewContext used the raw ctx.orgId, so browser
    // identities carrying `user:<sub>` failed the data-source canView check
    // and every manual refresh 403'd with "do not have access to the data
    // source this chart depends on". The gate must resolve
    // organizationId ?? orgId like every other handler.
    const { dashboardId, chartId } = await seedDashboard();
    stubFetch({
      'POST /connectors/execute': () => ({
        status: 200,
        data: { rows: [['x']], columns: ['x'], column_types: ['String'], row_count: 1 }
      })
    });
    try {
      const { handleDashboard } = await import('./dashboard.ts?refresh-test-real2');
      const res = await handleDashboard(
        env,
        makeIdentity({ sub: 'u-owner', orgId: 'user:u-owner', organizationId: 'org-1' }),
        new Request(`https://gateway/api/dashboards/${dashboardId}/charts/${chartId}/refresh`, { method: 'POST' }),
        new URL(`https://gateway/api/dashboards/${dashboardId}/charts/${chartId}/refresh`)
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { success: boolean };
      expect(body.success).toBe(true);
    } finally {
      restoreFetch();
    }
  });

  test('interval bounds and unknown chart rejected', async () => {
    const { dashboardId } = await seedDashboard();
    const ctx = makeIdentity({ sub: 'u-owner' });
    const bad = await handleCreateRefreshSchedule(
      env,
      ctx,
      dashboardId,
      post(`/api/dashboards/${dashboardId}/refresh-schedules`, { intervalSeconds: 60 })
    );
    expect(bad.status).toBe(400);
    const noChart = await handleCreateRefreshSchedule(
      env,
      ctx,
      dashboardId,
      post(`/api/dashboards/${dashboardId}/refresh-schedules`, { chartId: 'nope', intervalSeconds: 3600 })
    );
    expect(noChart.status).toBe(404);
  });
});

describe('internal refresh-due runner', () => {
  const pastIso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();

  async function seedDueSchedule(chartId: string | null, extra: Record<string, unknown> = {}): Promise<string> {
    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO dashboard_refresh_schedules (id, org_id, dashboard_id, chart_id, interval_seconds, enabled,
        slayer_model_id, slayer_measures_json, slayer_dimensions_json, slayer_filters_json,
        next_run_at, created_by, created_at, updated_at)
       VALUES (?, 'org-1', ?, ?, 3600, 1, ?, ?, ?, ?, ?, 'u-owner', ?, ?)`
    )
      .bind(
        id,
        extra.dashboardId as string,
        chartId,
        (extra.slayerModelId as string | null) ?? null,
        (extra.slayerMeasures as string | null) ?? null,
        (extra.slayerDimensions as string | null) ?? null,
        (extra.slayerFilters as string | null) ?? null,
        pastIso(60_000),
        now,
        now
      )
      .run();
    return id;
  }

  test('dryRun lists due schedules without claiming', async () => {
    const { dashboardId, chartId } = await seedDashboard();
    await seedDueSchedule(chartId, { dashboardId });
    stubFetch({});
    try {
      const res = await handleRefreshDue(
        env,
        post('/api/internal/dashboards/refresh-due?dryRun=true', {}),
        new URL('https://gateway.internal/api/internal/dashboards/refresh-due?dryRun=true')
      );
      const body = (await res.json()) as { data: { claimed: number } };
      expect(body.data.claimed).toBe(1);
      const row = await env.DB.prepare('SELECT next_run_at AS n FROM dashboard_refresh_schedules LIMIT 1').first<{ n: string }>();
      expect(new Date(row!.n).getTime()).toBeLessThan(Date.now());
    } finally {
      restoreFetch();
    }
  });

  test('rejects bad internal token', async () => {
    stubFetch({});
    try {
      const res = await handleRefreshDue(
        env,
        post('/api/internal/dashboards/refresh-due', {}, 'wrong'),
        new URL('https://gateway.internal/api/internal/dashboards/refresh-due')
      );
      expect(res.status).toBe(401);
    } finally {
      restoreFetch();
    }
  });

  test('frozen-SQL chart refresh rewrites the snapshot and logs the run', async () => {
    const { dashboardId, chartId } = await seedDashboard();
    await seedDueSchedule(chartId, { dashboardId });
    stubFetch({
      'POST /connectors/execute': () => ({
        status: 200,
        data: { rows: [['a', 1]], columns: ['status', 'n'], column_types: ['String', 'UInt64'], row_count: 1 }
      })
    });
    try {
      const res = await handleRefreshDue(
        env,
        post('/api/internal/dashboards/refresh-due', {}),
        new URL('https://gateway.internal/api/internal/dashboards/refresh-due')
      );
      const body = (await res.json()) as {
        data: { claimed: number; results: Array<{ refreshed: number; skipped: number; error: string | null }> };
      };
      expect(body.data.claimed).toBe(1);
      expect(body.data.results[0].refreshed).toBe(1);
      expect(body.data.results[0].error).toBeNull();
      const spec = await env.DB.prepare('SELECT chart_spec_json AS s FROM dashboard_charts WHERE id = ?')
        .bind(chartId)
        .first<{ s: string }>();
      const parsed = JSON.parse(spec!.s) as { rows: unknown[]; refreshedAt: string };
      // Row content depends on whichever connector mock won the
      // process-global registry in this run (see slayer.test.ts) — the
      // refresh contract is: snapshot rewritten with a fresh timestamp.
      expect(Array.isArray(parsed.rows)).toBe(true);
      expect(typeof parsed.refreshedAt).toBe('string');
      expect(new Date(parsed.refreshedAt).getTime()).toBeGreaterThan(Date.now() - 60_000);
      const run = await env.DB.prepare('SELECT status, refreshed_count AS c FROM dashboard_refresh_runs LIMIT 1').first<{
        status: string;
        c: number;
      }>();
      expect(run).toMatchObject({ status: 'success', c: 1 });
      const sched = await env.DB.prepare('SELECT last_status AS s, failure_count AS f FROM dashboard_refresh_schedules LIMIT 1').first<{
        s: string;
        f: number;
      }>();
      expect(sched).toMatchObject({ s: 'success', f: 0 });
    } finally {
      restoreFetch();
    }
  });

  test('semantic schedule recompiles via the sidecar before executing', async () => {
    const { dashboardId, chartId } = await seedDashboard();
    const modelId = await seedModel();
    await seedDueSchedule(chartId, {
      dashboardId,
      slayerModelId: modelId,
      slayerMeasures: JSON.stringify(['sum(amount)']),
      slayerDimensions: JSON.stringify(['status']),
      slayerFilters: JSON.stringify([])
    });
    stubFetch({
      'GET /datasources/org_org_1__Warehouse': () => ({ status: 404, data: { detail: 'nope' } }),
      'POST /datasources': () => ({ status: 200, data: { status: 'created' } }),
      'PUT /models/org_org_1__orders': (body: unknown) => {
        expect((body as Record<string, unknown>).name).toBe('org_org_1__orders');
        return { status: 200, data: { status: 'updated' } };
      },
      'POST /query': (body: unknown) => {
        expect((body as Record<string, unknown>).dry_run).toBe(true);
        return {
          status: 200,
          data: { data: [], row_count: 0, columns: ['status'], sql: 'SELECT status, sum(amount) AS v FROM public.orders GROUP BY status LIMIT 500' }
        };
      },
      'POST /connectors/execute': () => ({
        status: 200,
        data: { rows: [['x', 2]], columns: ['status', 'v'], column_types: ['String', 'UInt64'], row_count: 1 }
      })
    });
    try {
      const res = await handleRefreshDue(
        env,
        post('/api/internal/dashboards/refresh-due', {}),
        new URL('https://gateway.internal/api/internal/dashboards/refresh-due')
      );
      const body = (await res.json()) as {
        data: { claimed: number; results: Array<{ refreshed: number; error: string | null }> };
      };
      expect(body.data.results[0].refreshed).toBe(1);
      expect(body.data.results[0].error).toBeNull();
      expect(sidecarCalls.some((c) => c.url.endsWith('/query') && c.method === 'POST')).toBe(true);
    } finally {
      restoreFetch();
    }
  });

  test('executor failure keeps the old snapshot, counts failure, notifies creator', async () => {
    const { dashboardId, chartId } = await seedDashboard();
    const modelId = await seedModel();
    // Semantic schedule pointing at a deleted model: deterministic failure
    // before any connector I/O (independent of whichever connector mock won
    // the process-global registry in this run).
    await env.DB.prepare('DELETE FROM semantic_models WHERE id = ?').bind(modelId).run();
    await seedDueSchedule(chartId, {
      dashboardId,
      slayerModelId: modelId,
      slayerMeasures: JSON.stringify(['sum(amount)']),
      slayerDimensions: JSON.stringify(['status']),
      slayerFilters: JSON.stringify([])
    });
    const before = await env.DB.prepare('SELECT chart_spec_json AS s FROM dashboard_charts WHERE id = ?')
      .bind(chartId)
      .first<{ s: string }>();
    stubFetch({});
    try {
      const res = await handleRefreshDue(
        env,
        post('/api/internal/dashboards/refresh-due', {}),
        new URL('https://gateway.internal/api/internal/dashboards/refresh-due')
      );
      const body = (await res.json()) as {
        data: { results: Array<{ refreshed: number; skipped: number; error: string | null }> };
      };
      expect(body.data.results[0].refreshed).toBe(0);
      expect(body.data.results[0].error).toContain('Semantic model');
      const after = await env.DB.prepare('SELECT chart_spec_json AS s FROM dashboard_charts WHERE id = ?')
        .bind(chartId)
        .first<{ s: string }>();
      expect(after!.s).toBe(before!.s);
      const sched = await env.DB.prepare('SELECT last_status AS s, failure_count AS f FROM dashboard_refresh_schedules LIMIT 1').first<{
        s: string;
        f: number;
      }>();
      expect(sched).toMatchObject({ s: 'failed', f: 1 });
      const notes = await env.DB.prepare("SELECT COUNT(*) AS n FROM notification_recipients WHERE user_id = 'u-owner'").first<{ n: number }>();
      expect(notes!.n).toBeGreaterThan(0);
    } finally {
      restoreFetch();
    }
  });
});
