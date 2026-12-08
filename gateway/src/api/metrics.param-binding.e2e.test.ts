// End-to-end test for the cross-repository parameter-binding contract — Hotfix
// (inserted between Batch 2 and Batch 3).
//
// Root cause this closes: the gateway emits positional `?` placeholders plus an
// ordered `query_params` bag in the POST body to /connectors/execute, but the
// connector used to (a) silently drop `query_params` (Pydantic field not
// declared) and (b) never bind it. The gateway test suite passed only because
// it mocked `queryConnector` — the actual cross-service contract was never
// exercised. This file deliberately does NOT mock `queryConnector`: it stands up
// a real local HTTP stub that mimics chainlake-connector's /connectors/execute
// and asserts the `query_params` bag arrives intact and in order.
//
// It also locks the gateway-side invariant the connector depends on: every `?`
// placeholder in the generated SQL corresponds positionally to `params[i]`, so
// the connector's left-to-right `?` -> driver-syntax rewrite preserves order.

import { Database } from 'bun:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, mock } from 'bun:test';
import type { Server } from 'bun';

import type { Env, Identity } from '../types';

const MIGRATIONS_DIR = join(import.meta.dir, '..', '..', 'migrations');

// The gateway's metrics/dashboard suites mock `../connectors/connector` via
// bun's `mock.module`. bun shares a single module registry across test files in
// one process, so that mock leaks into this file and makes `queryConnector` a
// spy — which would mean our stub is never reached and the cross-service
// contract is never actually exercised. To keep this test a genuine end-to-end
// (real `queryConnector` -> real fetch to a local stub), we:
//   1. import the connector module via a query-busted specifier so we get a
//      FRESH, un-mocked instance of the real code (the mock keyed on the plain
//      specifier does not apply to it);
//   2. override the plain-specifier mock with that real implementation, so the
//      `metrics` module (imported below, after this) binds the real
//      `queryConnector`. Other suites re-register their own mock before they
//      run, so this override does not disturb them.
const realConnector = await import('../connectors/connector.ts?e2e-real');
mock.module('../connectors/connector', () => ({ ...realConnector }));

const {
  handleMetricQuery,
  handleMetrics,
  ensureMetricModelDependencyRegistered,
  buildMetricSql
} = await import('./metrics');
const {
  handleModels,
  __resetModelDependentCheckersForTesting: _resetCheckers
} = await import('./semantic-models');
const {
  __resetPromotionRequestGuardsForTesting: _resetGuards,
  upsertResourcePermission
} = await import('../permissions');

// ---------------------------------------------------------------------------
// In-memory D1 harness (same shape as metrics.test.ts, no connector mock)
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Local stub that mimics chainlake-connector's /connectors/execute
// ---------------------------------------------------------------------------

let server: Server;
let capturedBodies: Record<string, unknown>[] = [];

const STUB_RESPONSE = {
  columns: ['chain', 'metric_value'],
  column_types: ['String', 'UInt64'],
  rows: [['eth', 100]],
  row_count: 1,
  stats: {}
};

beforeEach(async () => {
  sqlite = new Database(':memory:');
  applyMigrations(sqlite);
  capturedBodies = [];

  server = Bun.serve({
    port: 0,
    fetch(req: Request) {
      const url = new URL(req.url);
      if (url.pathname === '/connectors/execute') {
        return req.json().then((body: Record<string, unknown>) => {
          capturedBodies.push(body);
          return new Response(JSON.stringify(STUB_RESPONSE), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        });
      }
      return new Response('not found', { status: 404 });
    }
  });

  env = {
    DB: buildD1(sqlite),
    CONNECTOR_ORIGIN: server.url.origin
  } as Env;

  _resetGuards();
  _resetCheckers();
  ensureMetricModelDependencyRegistered();
});

afterEach(() => {
  _resetGuards();
  _resetCheckers();
  sqlite.close();
  server.stop(true);
});

// ---------------------------------------------------------------------------
// Seeders (mirrors metrics.test.ts; no connector mock involved here)
// ---------------------------------------------------------------------------

async function seedProject(opts: { orgId: string; projectId: string; createdBy: string }): Promise<void> {
  // No-op: `projects` table dropped by migrations/0055_workspace_flattening.sql.
  void opts;
}

async function seedMember(opts: { projectId: string; userId: string; role: 'admin' | 'member' | 'viewer' }): Promise<void> {
  // No-op: `project_members` table dropped by migrations/0055_workspace_flattening.sql.
  void opts;
}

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

function makeJsonRequest(body: unknown, method = 'POST'): Request {
  return new Request('https://gateway/api/test', {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

async function seedModel(overrides: { owner?: string; name?: string; projectId?: string } = {}): Promise<{ modelId: string }> {
  const res = await handleModels(
    env,
    makeIdentity({ sub: overrides.owner ?? 'u-owner' }),
    makeJsonRequest({
      name: overrides.name ?? 'Orders Model',
      baseTable: 'default.analytics.orders',
      dataConnectionId: 'dc-1',
      projectId: overrides.projectId ?? 'p-1',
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

async function createMetric(overrides: Record<string, unknown> = {}): Promise<{ metricId: string }> {
  const { modelId } = await seedModel();
  const res = await handleMetrics(
    env,
    makeIdentity({ sub: 'u-owner' }),
    makeJsonRequest({
      name: 'Revenue',
      modelId,
      aggregation: 'sum',
      expression: 'amount',
      // Fixed (metric-level) filter bound first.
      filters: [{ dimension: 'status', op: '=', value: 'completed' }],
      ...overrides
    }),
    new URL('https://gateway/api/metrics')
  );
  return { metricId: (await res.json()).data.id as string };
}

// ---------------------------------------------------------------------------
// Gateway-side ordering invariant (what the connector relies on)
// ---------------------------------------------------------------------------

const SAMPLE_MODEL = {
  baseTable: 'default.analytics.orders',
  dimensions: [
    { name: 'chain', column: 'chain' },
    { name: 'status', column: 'status' },
    { name: 'amount', column: 'amount' }
  ]
};

describe('buildMetricSql — ?/params ordering invariant (gateway contract)', () => {
  test('every ? in the SQL corresponds positionally to params[i]', () => {
    const { sql, params } = buildMetricSql(
      SAMPLE_MODEL,
      {
        aggregation: 'sum',
        expression: 'amount',
        fixedFilters: [{ dimension: 'status', op: '=', value: 'completed' }]
      },
      ['chain', 'status'],
      [
        { dimension: 'chain', op: 'in', value: ['eth', 'btc'] },
        { dimension: 'amount', op: '>', value: 42 }
      ]
    );

    // The connector rewrites `?` left-to-right into its driver syntax, so the
    // gateway MUST guarantee a 1:1 positional match between placeholders and
    // params. This is the invariant the whole cross-repo binding rests on.
    const placeholders = sql.match(/\?/g) ?? [];
    expect(placeholders.length).toBe(params.length);
    expect(params).toEqual(['completed', 'eth', 'btc', 42]);

    // Reconstruct by substituting params in order; the result must read back as
    // the intended comparisons, proving alignment is exact.
    let i = 0;
    const reconstructed = sql.replace(/\?/g, () => {
      const v = params[i++];
      return typeof v === 'number' ? String(v) : `'${String(v)}'`;
    });
    expect(reconstructed).toContain("status = 'completed'");
    expect(reconstructed).toContain("chain IN ('eth', 'btc')");
    expect(reconstructed).toContain('amount > 42');
  });
});

// ---------------------------------------------------------------------------
// Cross-repo e2e: real queryConnector -> local stub (no mock)
// ---------------------------------------------------------------------------

describe('POST /api/metrics/:id/query — query_params reaches the connector', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
    await seedDataConnection({ id: 'dc-1', orgId: 'org-1', projectId: 'p-1', scope: 'org', createdBy: 'u-owner' });
  });

  test('forwards filter values as query_params to /connectors/execute, in order', async () => {
    const { metricId } = await createMetric();
    const res = await handleMetricQuery(
      env,
      makeIdentity({ sub: 'u-owner' }),
      metricId,
      makeJsonRequest({ groupBy: ['chain'], filters: [{ dimension: 'amount', op: '>', value: 42 }] })
    );
    expect(res.status).toBe(200);

    // The stub must have been hit exactly once with the real request body.
    expect(capturedBodies).toHaveLength(1);
    const body = capturedBodies[0];

    // db_type tells the connector which driver to use.
    expect(body.type).toBe('clickhouse');
    // The bind bag survived the crossing (the old bug: Pydantic dropped it).
    expect(Array.isArray(body.query_params)).toBe(true);
    // Fixed filter "completed" is bound first, request filter 42 second — order
    // preserved end-to-end so the connector's positional rewrite lines up.
    expect(body.query_params).toEqual(['completed', 42]);
    // The gateway sends `?` placeholders, never the literal values.
    expect(String(body.sql)).toContain('status = ?');
    expect(String(body.sql)).toContain('amount > ?');
    expect(String(body.sql)).not.toContain('completed');
    expect(String(body.sql)).not.toContain('42');
  });

  test('user input is bound, never concatenated, even with SQL in the value', async () => {
    const { metricId } = await createMetric();
    const injection = "' OR '1'='1";
    const res = await handleMetricQuery(
      env,
      makeIdentity({ sub: 'u-owner' }),
      metricId,
      makeJsonRequest({ groupBy: ['chain'], filters: [{ dimension: 'status', op: '=', value: injection }] })
    );
    expect(res.status).toBe(200);

    const body = capturedBodies[0];
    // The request filter replaces the fixed "completed" position? No — both the
    // fixed filter and the request filter are bound: [completed, injection].
    expect(body.query_params).toEqual(['completed', injection]);
    expect(String(body.sql)).not.toContain(injection);
    expect(String(body.sql)).toContain('status = ?');
    expect(String(body.sql)).toContain('status = ?');
  });
});
