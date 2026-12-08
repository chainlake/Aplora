// Integration + unit tests for the metrics (Metric layer) API and SQL generation
// engine — Batch 2.
//
// Covers the acceptance criteria:
//   - POST /api/metrics creates a metric on a visible model; POST /api/metrics/:id/query
//     generates parameterised SQL, executes via the existing safe path, and writes a
//     queries row with source = 'metric_query'.
//   - A group_by value not declared on the model is rejected (400).
//   - A filter value containing an SQL fragment (e.g. ' OR '1'='1') is bound as a
//     parameter — it never appears concatenated into the generated SQL string.
//   - A query that exceeds the timeout threshold is marked 'timeout' in queries
//     (reusing the existing finishQueryAsset timeout detection, not a new impl).
//   - A querying account's access to a metric mirrors its access to the model
//     (same derived-visibility gate the explorer's data-source access relies on).
//   - Deleting a model that a metric references is refused (409) — the Batch 1
//     registerSemanticModelDependentChecker hook now has a subscriber.
//
// The SQL generation core (buildMetricSql) is unit-tested directly (no DB, no
// connector) to lock down parameterisation + the dimension whitelist.

import { Database } from 'bun:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';

import * as connector from '../connectors/connector';
import {
  handleMetrics,
  handleMetric,
  handleMetricQuery,
  handleQuerySpecRun,
  ensureMetricModelDependencyRegistered,
  buildMetricSql,
  buildQuerySpec
} from './metrics';
import {
  handleModels,
  handleModel,
  handleModelDependents,
  __resetModelDependentCheckersForTesting as _resetCheckers
} from './semantic-models';
import { __resetPromotionRequestGuardsForTesting as _resetGuards, getResourcePermission, upsertResourcePermission } from '../permissions';
import type { Env, Identity } from '../types';

const MIGRATIONS_DIR = join(import.meta.dir, '..', '..', 'migrations');

// Mock the connector so we can assert the generated SQL + bind params without a
// real ClickHouse, and to force timeout behaviour. getDefaultConnection is kept
// real (it reads data_connections from the in-memory DB).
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

async function seedProject(opts: { orgId: string; projectId: string; createdBy: string }): Promise<void> {
  // No-op: `projects` table dropped by migrations/0055_workspace_flattening.sql.
  void opts;
}

async function seedMember(opts: { projectId: string; userId: string; role: 'admin' | 'member' | 'viewer' }): Promise<void> {
  // No-op: `project_members` table dropped by migrations/0055_workspace_flattening.sql.
  void opts;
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

// Create a project-scoped model with three declared dimensions via the real API.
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

// ---------------------------------------------------------------------------
// buildMetricSql — pure unit tests (no DB / connector)
// ---------------------------------------------------------------------------

const SAMPLE_MODEL = {
  baseTable: 'default.analytics.orders',
  dimensions: [
    { name: 'chain', column: 'chain' },
    { name: 'status', column: 'status' },
    { name: 'amount', column: 'amount' }
  ]
};

describe('buildMetricSql — parameterisation + dimension whitelist', () => {
  test('sum over a declared dimension with a filter produces ? binds, no concatenation', () => {
    const { sql, params } = buildMetricSql(
      SAMPLE_MODEL,
      { aggregation: 'sum', expression: 'amount', fixedFilters: [] },
      ['chain'],
      [{ dimension: 'status', op: '=', value: 'completed' }]
    );
    expect(sql).toContain('SUM(amount) AS metric_value');
    expect(sql).toContain('GROUP BY chain');
    expect(sql).toContain('status = ?');
    expect(sql).not.toContain('completed');
    expect(params).toEqual(['completed']);
  });

  test('unknown group_by dimension is rejected', () => {
    expect(() =>
      buildMetricSql(SAMPLE_MODEL, { aggregation: 'count', expression: null, fixedFilters: [] }, ['Ghost'], [])
    ).toThrow(/not declared/);
  });

  test('unknown filter dimension is rejected', () => {
    expect(() =>
      buildMetricSql(SAMPLE_MODEL, { aggregation: 'count', expression: null, fixedFilters: [] }, [], [{ dimension: 'ghost', op: '=', value: 1 }])
    ).toThrow(/not declared/);
  });

  test('count(*) with no expression and no group_by yields no params', () => {
    const { sql, params } = buildMetricSql(SAMPLE_MODEL, { aggregation: 'count', expression: null, fixedFilters: [] }, [], []);
    expect(sql).toContain('COUNT(*) AS metric_value');
    expect(params).toEqual([]);
  });

  test('count_distinct requires an expression', () => {
    expect(() => buildMetricSql(SAMPLE_MODEL, { aggregation: 'count_distinct', expression: null, fixedFilters: [] }, [], [])).toThrow(/requires an expression/);
  });

  test('in op expands to one ? per value', () => {
    const { sql, params } = buildMetricSql(
      SAMPLE_MODEL,
      { aggregation: 'count', expression: null, fixedFilters: [] },
      [],
      [{ dimension: 'status', op: 'in', value: ['a', 'b', 'c'] }]
    );
    expect(sql).toContain('status IN (?, ?, ?)');
    expect(params).toEqual(['a', 'b', 'c']);
  });

  test('SQL injection in a filter value stays a bind param, never in the SQL string', () => {
    const injection = "' OR '1'='1";
    const { sql, params } = buildMetricSql(
      SAMPLE_MODEL,
      { aggregation: 'sum', expression: 'amount', fixedFilters: [] },
      ['chain'],
      [{ dimension: 'status', op: '=', value: injection }]
    );
    expect(sql).not.toContain(injection);
    expect(sql).toContain('status = ?');
    expect(params).toEqual([injection]);
  });

  test('fixed (metric-level) filters and request filters are both bound, in order', () => {
    const { sql, params } = buildMetricSql(
      SAMPLE_MODEL,
      { aggregation: 'sum', expression: 'amount', fixedFilters: [{ dimension: 'status', op: '=', value: 'completed' }] },
      ['chain'],
      [{ dimension: 'amount', op: '>', value: 10 }]
    );
    expect(sql).toContain('status = ?');
    expect(sql).toContain('amount > ?');
    expect(params).toEqual(['completed', 10]);
  });

  test('a date_range filter with castAs wraps the bind in toDateTime64(?, 3)', () => {
    const { sql, params } = buildMetricSql(
      SAMPLE_MODEL,
      { aggregation: 'count', expression: null, fixedFilters: [] },
      [],
      [
        { dimension: 'status', op: '>=', value: '2026-06-15', castAs: 'datetime64_3' },
        { dimension: 'status', op: '<=', value: '2026-08-15', castAs: 'datetime64_3' }
      ]
    );
    // Reproduces the original bug fix: the comparison must carry an explicit
    // DateTime64(3) cast rather than a bare `col >= ?` (which the connector
    // would bind as a String param and silently fail to match).
    expect(sql).toContain('status >= toDateTime64(?, 3)');
    expect(sql).toContain('status <= toDateTime64(?, 3)');
    expect(sql).not.toMatch(/status\s*>=\s*\?/);
    expect(params).toEqual(['2026-06-15', '2026-08-15']);
  });

  test('a plain comparison filter without castAs stays as a bare `col ?` (no extra cast)', () => {
    // Regression guard: the castAs change must NOT affect ordinary filters.
    const { sql } = buildMetricSql(
      SAMPLE_MODEL,
      { aggregation: 'sum', expression: 'amount', fixedFilters: [] },
      ['chain'],
      [{ dimension: 'amount', op: '>', value: 10 }]
    );
    expect(sql).toContain('amount > ?');
    expect(sql).not.toContain('toDateTime64');
  });
});

describe('buildMetricSql — FROM source wrapping (plain table vs SQL expression)', () => {
  // Regression for the render_query_metric 0-row / syntax-error bug: a plain
  // `db.schema.table` base_table was being wrapped as `FROM (table)`, which
  // ClickHouse rejects ("Expected one of: SELECT query..."). Plain table refs
  // must go straight into FROM; only SELECT/WITH expressions get parentheses.

  const BARE_TABLE_MODEL = {
    baseTable: 'chainlake_bronze.bsc_raw_block',
    dimensions: [{ name: 'miner', column: 'miner' }]
  };

  test('plain table baseTable is used directly as the FROM source (no parentheses)', () => {
    const { sql } = buildMetricSql(
      BARE_TABLE_MODEL,
      { aggregation: 'count', expression: null, fixedFilters: [] },
      ['miner'],
      []
    );
    expect(sql).toMatch(/FROM chainlake_bronze\.bsc_raw_block AS chainlake_model/);
    // The exact bug shape: FROM immediately followed by a left paren around the table.
    expect(sql).not.toMatch(/FROM \(chainlake_bronze/);
  });

  test('two-part and quoted plain table refs are also used directly', () => {
    const { sql } = buildMetricSql(
      { baseTable: 'bsc_raw_block', dimensions: [{ name: 'miner', column: 'miner' }] },
      { aggregation: 'count', expression: null, fixedFilters: [] },
      ['miner'],
      []
    );
    expect(sql).toMatch(/FROM bsc_raw_block AS chainlake_model/);
    expect(sql).not.toMatch(/FROM \(bsc_raw_block/);

    const { sql: quotedSql } = buildMetricSql(
      { baseTable: '`chainlake_bronze`.`bsc_raw_block`', dimensions: [{ name: 'miner', column: 'miner' }] },
      { aggregation: 'count', expression: null, fixedFilters: [] },
      ['miner'],
      []
    );
    expect(quotedSql).toMatch(/FROM `chainlake_bronze`\.`bsc_raw_block` AS chainlake_model/);
    expect(quotedSql).not.toMatch(/FROM \(`chainlake_bronze`/);
  });

  test('a SELECT/WITH expression baseTable is still wrapped in parentheses', () => {
    const { sql } = buildMetricSql(
      { baseTable: 'SELECT * FROM chainlake_bronze.bsc_raw_block', dimensions: [{ name: 'miner', column: 'miner' }] },
      { aggregation: 'count', expression: null, fixedFilters: [] },
      ['miner'],
      []
    );
    expect(sql).toMatch(/FROM \(SELECT \* FROM chainlake_bronze\.bsc_raw_block\) AS chainlake_model/);
  });
});

// ---------------------------------------------------------------------------
// CRUD + query execution (integration, connector mocked)
// ---------------------------------------------------------------------------

describe('metrics CRUD', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
    await seedDataConnection({ id: 'dc-1', orgId: 'org-1', projectId: 'p-1', scope: 'org', createdBy: 'u-owner' });
  });

  test('creates a metric on a visible model (201) and lists it', async () => {
    const { modelId } = await seedModel();
    const ctx = makeIdentity({ sub: 'u-owner' });
    const res = await handleMetrics(
      env,
      ctx,
      makeJsonRequest({ name: 'Revenue', modelId, aggregation: 'sum', expression: 'amount' }),
      new URL('https://gateway/api/metrics')
    );
    expect(res.status).toBe(201);
    const created = (await res.json()).data as { id: string; aggregation: string };
    expect(created.aggregation).toBe('sum');

    const list = await handleMetrics(env, ctx, makeJsonRequest(null, 'GET'), new URL('https://gateway/api/metrics'));
    const listData = (await list.json()).data as { id: string }[];
    expect(listData.find((m) => m.id === created.id)).toBeTruthy();
  });

  test('production-shaped identity creates a metric on an org model (not 404)', async () => {
    // Same synthetic-orgId/real-organizationId split as browser identities:
    // visibility must resolve the real org or model-gated writes are denied
    // even though the actor can query the underlying data source.
    const { modelId } = await seedModel();
    const res = await handleMetrics(
      env,
      makeIdentity({ sub: 'u-owner', orgId: 'user:u-owner', organizationId: 'org-1' }),
      makeJsonRequest({ name: 'Revenue', modelId, aggregation: 'sum', expression: 'amount' }),
      new URL('https://gateway/api/metrics')
    );
    expect(res.status).toBe(201);
  });

  test('rejects an aggregation that requires an expression when none is given', async () => {
    const { modelId } = await seedModel();
    const res = await handleMetrics(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ name: 'Bad', modelId, aggregation: 'avg' }),
      new URL('https://gateway/api/metrics')
    );
    expect(res.status).toBe(400);
  });

  test('rejects a metric whose filter references an undeclared dimension', async () => {
    const { modelId } = await seedModel();
    const res = await handleMetrics(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ name: 'Bad', modelId, aggregation: 'count', filters: [{ dimension: 'nope', op: '=', value: 1 }] }),
      new URL('https://gateway/api/metrics')
    );
    expect(res.status).toBe(400);
  });

  test('cannot create a metric on a model the actor cannot see (404)', async () => {
    const { modelId } = await seedModel();
    // u-guest is an org member but not a member of p-1 and the model is not shared.
    const res = await handleMetrics(
      env,
      makeIdentity({ sub: 'u-guest' }),
      makeJsonRequest({ name: 'X', modelId, aggregation: 'count' }),
      new URL('https://gateway/api/metrics')
    );
    expect(res.status).toBe(404);
  });

  test('PATCH updates the expression and re-validates filters', async () => {
    const { modelId } = await seedModel();
    const created = await handleMetrics(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ name: 'M', modelId, aggregation: 'sum', expression: 'amount' }),
      new URL('https://gateway/api/metrics')
    );
    const id = (await created.json()).data.id as string;
    const patch = await handleMetric(
      env,
      makeIdentity({ sub: 'u-owner' }),
      id,
      makeJsonRequest({ expression: 'chain' }, 'PATCH')
    );
    expect(patch.status).toBe(200);
    const updated = (await patch.json()).data as { expression: string };
    expect(updated.expression).toBe('chain');
  });

  test('DELETE removes the metric', async () => {
    const { modelId } = await seedModel();
    const created = await handleMetrics(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ name: 'M', modelId, aggregation: 'count' }),
      new URL('https://gateway/api/metrics')
    );
    const id = (await created.json()).data.id as string;
    const del = await handleMetric(env, makeIdentity({ sub: 'u-owner' }), id, makeJsonRequest(null, 'DELETE'));
    expect(del.status).toBe(200);
  });
});

describe('metrics source provenance (Agent vs manual)', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
    await seedDataConnection({ id: 'dc-1', orgId: 'org-1', projectId: 'p-1', scope: 'org', createdBy: 'u-owner' });
  });

  async function create(body: Record<string, unknown>): Promise<{ id: string; source: string }> {
    const { modelId } = await seedModel({ name: `Model ${String(body.name)}` });
    const res = await handleMetrics(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ modelId, aggregation: 'count', ...body }),
      new URL('https://gateway/api/metrics')
    );
    expect(res.status).toBe(201);
    return (await res.json()).data as { id: string; source: string };
  }

  async function storedSource(id: string): Promise<string | undefined> {
    const row = await env.DB.prepare('SELECT source FROM metrics WHERE id = ?').bind(id).first<{ source: string }>();
    return row?.source;
  }

  // Regression: the Agent's `define_metric` tool posts no `source`, so the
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

  test('GET /api/metrics/:id and the list both surface source', async () => {
    const manual = await create({ name: 'ManualDetail', source: 'manual' });
    const agent = await create({ name: 'AgentDetail' });

    const detail = await handleMetric(env, makeIdentity({ sub: 'u-owner' }), manual.id, makeJsonRequest(null, 'GET'));
    expect(detail.status).toBe(200);
    expect(((await detail.json()).data as { source: string }).source).toBe('manual');

    const list = await handleMetrics(env, makeIdentity({ sub: 'u-owner' }), makeJsonRequest(null, 'GET'), new URL('https://gateway/api/metrics'));
    const listData = (await list.json()).data as Array<{ id: string; source: string }>;
    expect(listData.find((m) => m.id === manual.id)?.source).toBe('manual');
    expect(listData.find((m) => m.id === agent.id)?.source).toBe('ai_agent');
  });
});

describe('POST /api/metrics/:id/query', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
    await seedDataConnection({ id: 'dc-1', orgId: 'org-1', projectId: 'p-1', scope: 'org', createdBy: 'u-owner' });
  });

  async function createMetric(overrides: Record<string, unknown> = {}): Promise<{ metricId: string }> {
    const { modelId } = await seedModel();
    const res = await handleMetrics(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ name: 'Revenue', modelId, aggregation: 'sum', expression: 'amount', filters: [{ dimension: 'status', op: '=', value: 'completed' }], ...overrides }),
      new URL('https://gateway/api/metrics')
    );
    return { metricId: (await res.json()).data.id as string };
  }

  test('executes, returns results, and persists a queries row with source=metric_query', async () => {
    queryConnectorSpy.mockImplementation((_e, _c, _sql, _p) =>
      Promise.resolve({ data: [{ Chain: 'eth', metric_value: 100 }], meta: [{ name: 'Chain', type: 'String' }, { name: 'metric_value', type: 'UInt64' }], rows: 1, stats: {} })
    );
    const { metricId } = await createMetric();
    const res = await handleMetricQuery(
      env,
      makeIdentity({ sub: 'u-owner' }),
      metricId,
      makeJsonRequest({ groupBy: ['chain'], filters: [{ dimension: 'amount', op: '>', value: 42 }] })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()).data as { queryId: string; status: string; rows: unknown[] };
    expect(body.status).toBe('success');
    expect(body.rows).toHaveLength(1);

    const stored = await env.DB.prepare('SELECT source, status, params_json AS p, sql_text AS s FROM queries WHERE id = ?')
      .bind(body.queryId)
      .first<{ source: string; status: string; p: string; s: string }>();
    expect(stored?.source).toBe('metric_query');
    expect(stored?.status).toBe('success');
    // The bound values are persisted as params, not inlined into SQL.
    expect(stored?.p).toContain('completed');
    expect(stored?.p).toContain('42');
    expect(stored?.s).not.toContain('completed');
    expect(stored?.s).not.toContain('42');
    // The existing safe-execution layer is reused: the read-only wrapper is
    // persisted with the query, and the ClickHouse timeout guardrail is
    // appended to the SQL actually executed for the connection's dialect.
    expect(stored?.s).toContain('chainlake_model');
    const executedSql = queryConnectorSpy.mock.calls[0][2] as string;
    expect(executedSql).toContain('SETTINGS max_execution_time');
    // Whitelist-generated metric SQL runs under the wider metric budget
    // (5 GiB / 60 s), not the 1 GiB / 30 s ad-hoc cap.
    expect(executedSql).toContain('max_execution_time = 60');
    expect(executedSql).toContain('max_bytes_to_read = 5368709120');
  });

  test('metric query executes on the model source, not the session default', async () => {
    // dc-1 (clickhouse) backs the model; a newer postgres source becomes the
    // session default. The query must still run where the model lives.
    const { metricId } = await createMetric();
    await seedDataConnection({ id: 'dc-pg', orgId: 'org-1', projectId: 'p-1', scope: 'org', createdBy: 'u-owner', dbType: 'postgres', name: 'Warehouse PG', createdAt: '2026-06-01T00:00:00.000Z' });
    await env.DB.prepare("UPDATE data_connections SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = 'dc-1'").run();
    queryConnectorSpy.mockImplementation((_e, _c, _sql, _p) =>
      Promise.resolve({ data: [{ Chain: 'eth', metric_value: 100 }], meta: [{ name: 'Chain', type: 'String' }, { name: 'metric_value', type: 'UInt64' }], rows: 1, stats: {} })
    );
    const res = await handleMetricQuery(
      env,
      makeIdentity({ sub: 'u-owner' }),
      metricId,
      makeJsonRequest({ groupBy: ['chain'], filters: [{ dimension: 'amount', op: '>', value: 42 }] })
    );
    expect(res.status).toBe(200);
    const calls = queryConnectorSpy.mock.calls as unknown[][];
    expect(calls.length).toBeGreaterThan(0);
    expect((calls[calls.length - 1]![1] as { id: string }).id).toBe('dc-1');
  });

  test('rejects a group_by value not declared on the model (400)', async () => {
    const { metricId } = await createMetric();
    const res = await handleMetricQuery(
      env,
      makeIdentity({ sub: 'u-owner' }),
      metricId,
      makeJsonRequest({ groupBy: ['NotReal'] })
    );
    expect(res.status).toBe(400);
  });

  test('a filter value containing SQL is bound, never concatenated', async () => {
    queryConnectorSpy.mockImplementation(() => Promise.resolve({ data: [], meta: [], rows: 0, stats: {} }));
    const { metricId } = await createMetric();
    const injection = "' OR '1'='1";
    const res = await handleMetricQuery(
      env,
      makeIdentity({ sub: 'u-owner' }),
      metricId,
      makeJsonRequest({ groupBy: ['chain'], filters: [{ dimension: 'status', op: '=', value: injection }] })
    );
    expect(res.status).toBe(200);
    const call = queryConnectorSpy.mock.calls[0];
    const sentSql = call[2] as string;
    const sentParams = call[3] as unknown[];
    expect(sentSql).not.toContain(injection);
    expect(sentSql).toContain('status = ?');
    // The metric's fixed filter ("completed") and the request filter (injection)
    // are both bound, in order, and never concatenated into the SQL string.
    expect(sentParams).toEqual(['completed', injection]);
  });

  test('a query exceeding the timeout threshold is marked timeout in queries', async () => {
    queryConnectorSpy.mockImplementation(() => Promise.reject(new Error('Code: 159, e.displayText() = ... Timeout exceeded: max_execution_time')));
    const { metricId } = await createMetric();
    const res = await handleMetricQuery(
      env,
      makeIdentity({ sub: 'u-owner' }),
      metricId,
      makeJsonRequest({ groupBy: ['chain'] })
    );
    const body = (await res.json()).data as { queryId: string; status: string };
    expect(body.status).toBe('timeout');
    const stored = await env.DB.prepare('SELECT status FROM queries WHERE id = ?').bind(body.queryId).first<{ status: string }>();
    expect(stored?.status).toBe('timeout');
  });

  test('a non-visible account cannot query the metric (404), mirroring model visibility', async () => {
    const { metricId } = await createMetric();
    const res = await handleMetricQuery(env, makeIdentity({ sub: 'u-guest' }), metricId, makeJsonRequest({ groupBy: ['chain'] }));
    expect(res.status).toBe(404);
    expect(queryConnectorSpy).not.toHaveBeenCalled();
  });

  test('an account with no visible data source gets status failed with the access-denied message', async () => {
    // u-stranger is in the same org as the model/metric, so the model is
    // visible to them, but the only data connection is personal to u-other —
    // no visible data source exists. The metric must still load (the
    // visibility gate is the metric + model, not the data source) and the
    // query must close as `failed` with the access-denied message rather
    // than calling the connector.
    //
    // Batch 5 note: models are now personal-scope by default
    // (docs/chainlake-permission-model.md §3.1/§7), so to make the model
    // visible to u-stranger we promote it to org scope right after seeding
    // the metric. The point of the test is the data-source access denial
    // at query time, not model visibility, so the org-scope promotion is
    // purely the visibility-enabler step.
    await seedMember({ projectId: 'p-1', userId: 'u-stranger', role: 'member' });
    const { metricId } = await createMetric();
    // Promote the model to org scope so u-stranger (an org member) can see it.
    await env.DB.prepare(
      "UPDATE resource_permissions SET scope = 'org' WHERE resource_type = 'semantic_model' AND org_id = 'org-1'"
    ).run();
    // Make dc-1 personal to u-other AFTER seeding the metric: creation gates
    // validate data-source visibility, so the model/metric must be seeded
    // while dc-1 is still visible to u-owner.
    await env.DB.prepare(
      "UPDATE resource_permissions SET scope = 'personal', owner_user_id = 'u-other' WHERE resource_type = 'data_source' AND resource_id = 'dc-1'"
    ).run();
    const res = await handleMetricQuery(
      env,
      makeIdentity({ sub: 'u-stranger' }),
      metricId,
      makeJsonRequest({ groupBy: ['chain'] })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()).data as { queryId: string; status: string; error: string };
    expect(body.status).toBe('failed');
    expect(body.error).toContain('do not have access to any data source');
    expect(queryConnectorSpy).not.toHaveBeenCalled();
    // The query asset is closed as failed, not left running.
    const stored = await env.DB.prepare('SELECT status FROM queries WHERE id = ?').bind(body.queryId).first<{ status: string }>();
    expect(stored?.status).toBe('failed');
  });
});

describe('model delete protection via metric dependency (Batch 1 hook now subscribed)', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
    await seedDataConnection({ id: 'dc-1', orgId: 'org-1', projectId: 'p-1', scope: 'org', createdBy: 'u-owner' });
  });

  test('deleting a model referenced by a metric is refused (409) and /dependents reports it', async () => {
    const { modelId } = await seedModel();
    const created = await handleMetrics(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ name: 'M', modelId, aggregation: 'count' }),
      new URL('https://gateway/api/metrics')
    );
    const metricId = (await created.json()).data.id as string;

    const dependents = await handleModelDependents(
      env,
      makeIdentity({ sub: 'u-owner' }),
      new Request(`https://gateway/api/models/${modelId}/dependents`),
      modelId
    );
    const depData = (await dependents.json()).data as { count: number; byType: { resourceType: string; count: number }[] };
    expect(depData.count).toBe(1);
    expect(depData.byType[0]?.resourceType).toBe('metric');

    const del = await handleModel(env, makeIdentity({ sub: 'u-owner' }), modelId, makeJsonRequest(null, 'DELETE'));
    expect(del.status).toBe(409);

    // The metric still exists.
    const metricStillThere = await env.DB.prepare('SELECT id FROM metrics WHERE id = ?').bind(metricId).first<{ id: string }>();
    expect(metricStillThere).toBeTruthy();
  });

  test('deleting a model with no metric succeeds', async () => {
    const { modelId } = await seedModel();
    const del = await handleModel(env, makeIdentity({ sub: 'u-owner' }), modelId, makeJsonRequest(null, 'DELETE'));
    expect(del.status).toBe(200);
  });
});

describe('buildMetricSql — Batch 1 extensions (multi-metric, timeGrain, orderBy, limit)', () => {
  const TIME_MODEL = {
    baseTable: 'default.analytics.orders',
    timeColumn: 'ordered_at',
    dimensions: [
      { name: 'day', column: 'ordered_at' },
      { name: 'chain', column: 'chain' },
      { name: 'status', column: 'status' },
      { name: 'amount', column: 'amount' }
    ]
  };

  test('single metric keeps the legacy metric_value alias', () => {
    const { sql } = buildMetricSql(
      SAMPLE_MODEL,
      { aggregation: 'sum', expression: 'amount', fixedFilters: [] },
      ['chain'],
      [],
      {}
    );
    expect(sql).toContain('SUM(amount) AS metric_value');
  });

  test('multi-metric uses indexed aliases and ANDs every fixed filter', () => {
    const { sql, params } = buildMetricSql(
      SAMPLE_MODEL,
      [
        { aggregation: 'sum', expression: 'amount', fixedFilters: [{ dimension: 'status', op: '=', value: 'completed' }] },
        { aggregation: 'count', expression: null, fixedFilters: [] }
      ],
      ['chain'],
      [{ dimension: 'chain', op: '!=', value: 'test' }],
      {}
    );
    expect(sql).toContain('SUM(amount) AS metric_value_0');
    expect(sql).toContain('COUNT(*) AS metric_value_1');
    expect(sql).toContain("status = ? AND chain != ?");
    expect(params).toEqual(['completed', 'test']);
  });

  test('empty metrics array is rejected', () => {
    expect(() => buildMetricSql(SAMPLE_MODEL, [], ['chain'], [], {})).toThrow(/at least one metric/i);
  });

  test('timeGrain buckets the time-column dimension with date_trunc', () => {
    const { sql } = buildMetricSql(
      TIME_MODEL,
      { aggregation: 'sum', expression: 'amount', fixedFilters: [] },
      ['day', 'chain'],
      [],
      { timeGrain: 'month' }
    );
    expect(sql).toContain("date_trunc('month', ordered_at) AS `day`");
    expect(sql).toContain("GROUP BY date_trunc('month', ordered_at), chain");
  });

  test('timeGrain without a matching group-by dimension is rejected', () => {
    expect(() =>
      buildMetricSql(
        TIME_MODEL,
        { aggregation: 'sum', expression: 'amount', fixedFilters: [] },
        ['chain'],
        [],
        { timeGrain: 'day' }
      )
    ).toThrow(/time_column/);
    expect(() =>
      buildMetricSql(
        SAMPLE_MODEL,
        { aggregation: 'sum', expression: 'amount', fixedFilters: [] },
        ['chain'],
        [],
        { timeGrain: 'day' }
      )
    ).toThrow(/time_column/);
  });

  test('orderBy accepts dimensions and metric aliases, rejects the rest', () => {
    const { sql } = buildMetricSql(
      SAMPLE_MODEL,
      { aggregation: 'sum', expression: 'amount', fixedFilters: [] },
      ['chain'],
      [],
      { orderBy: [{ field: 'metric_value', direction: 'desc' }, { field: 'chain', direction: 'asc' }] }
    );
    expect(sql).toContain('ORDER BY `metric_value` DESC, chain ASC');
    expect(() =>
      buildMetricSql(
        SAMPLE_MODEL,
        { aggregation: 'sum', expression: 'amount', fixedFilters: [] },
        ['chain'],
        [],
        { orderBy: [{ field: 'amount', direction: 'desc' }] }
      )
    ).toThrow(/orderBy field/);
    expect(() =>
      buildMetricSql(
        SAMPLE_MODEL,
        { aggregation: 'sum', expression: 'amount', fixedFilters: [] },
        ['chain'],
        [],
        { orderBy: [{ field: 'chain', direction: 'sideways' as 'asc' }] }
      )
    ).toThrow(/direction/);
  });

  test('multi-metric orderBy resolves indexed aliases', () => {
    const { sql } = buildMetricSql(
      SAMPLE_MODEL,
      [
        { aggregation: 'sum', expression: 'amount', fixedFilters: [] },
        { aggregation: 'count', expression: null, fixedFilters: [] }
      ],
      [],
      [],
      { orderBy: [{ field: 'metric_value_1', direction: 'desc' }], limit: 50 }
    );
    expect(sql).toContain('ORDER BY `metric_value_1` DESC');
    expect(sql).toContain('LIMIT 50');
  });

  test('limit bounds are enforced', () => {
    const good = buildMetricSql(
      SAMPLE_MODEL,
      { aggregation: 'count', expression: null, fixedFilters: [] },
      [],
      [],
      { limit: 100 }
    );
    expect(good.sql).toContain('LIMIT 100');
    expect(() =>
      buildMetricSql(SAMPLE_MODEL, { aggregation: 'count', expression: null, fixedFilters: [] }, [], [], { limit: 0 })
    ).toThrow(/limit/);
    expect(() =>
      buildMetricSql(SAMPLE_MODEL, { aggregation: 'count', expression: null, fixedFilters: [] }, [], [], { limit: 20000 })
    ).toThrow(/limit/);
  });

  test('injection in orderBy field and limit is rejected, never concatenated', () => {
    expect(() =>
      buildMetricSql(
        SAMPLE_MODEL,
        { aggregation: 'count', expression: null, fixedFilters: [] },
        ['chain'],
        [],
        { orderBy: [{ field: 'chain; DROP TABLE x', direction: 'desc' }] }
      )
    ).toThrow(/orderBy field/);
  });
});

describe('POST /api/metric-queries/run — unified QuerySpec execution', () => {
  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
    await seedDataConnection({ id: 'dc-1', orgId: 'org-1', projectId: 'p-1', scope: 'org', createdBy: 'u-owner' });
  });

  async function createRevenueMetric(): Promise<{ metricId: string }> {
    const { modelId } = await seedModel();
    const res = await handleMetrics(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ name: 'Revenue', modelId, aggregation: 'sum', expression: 'amount', filters: [] }),
      new URL('https://gateway/api/metrics')
    );
    return { metricId: (await res.json()).data.id as string };
  }

  function runQuery(body: unknown) {
    return handleQuerySpecRun(env, makeIdentity({ sub: 'u-owner' }), makeJsonRequest(body));
  }

  test('single-metric QuerySpec executes and returns aliased columns', async () => {
    queryConnectorSpy.mockImplementation(() =>
      Promise.resolve({ data: [{ chain: 'eth', metric_value: 100 }], meta: [{ name: 'chain', type: 'String' }, { name: 'metric_value', type: 'UInt64' }], rows: 1, stats: {} })
    );
    const { metricId } = await createRevenueMetric();
    const res = await runQuery({
      query: { kind: 'metric', metrics: [metricId], groupBy: ['chain'], orderBy: [{ field: 'metric_value', direction: 'desc' }], limit: 50 },
      projectId: 'p-1'
    });
    expect(res.status).toBe(200);
    const body = (await res.json()).data as { status: string; rows: unknown[]; columns: Array<{ name: string }>; sourceSql: string };
    expect(body.status).toBe('success');
    expect(body.rows).toHaveLength(1);
    expect(body.columns.map((c) => c.name)).toEqual(['chain', 'metric_value']);
    expect(body.sourceSql).toContain('ORDER BY `metric_value` DESC');
    expect(body.sourceSql).toContain('LIMIT 50');
  });

  test('multi-metric QuerySpec fans out to indexed aliases', async () => {
    queryConnectorSpy.mockImplementation(() =>
      Promise.resolve({ data: [], meta: [], rows: 0, stats: {} })
    );
    const { metricId } = await createRevenueMetric();
    const { modelId } = await seedModel({ name: 'Orders Model 2' });
    const second = await handleMetrics(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ name: 'Orders', modelId, aggregation: 'count', expression: null, filters: [] }),
      new URL('https://gateway/api/metrics')
    );
    const metricId2 = (await second.json()).data.id as string;
    // Cross-model multis are rejected.
    const cross = await runQuery({ query: { kind: 'metric', metrics: [metricId, metricId2], groupBy: [] } });
    expect(cross.status).toBe(400);
  });

  test('sql-kind QuerySpecs are rejected with a clear message', async () => {
    const res = await runQuery({ query: { kind: 'sql', sql: 'SELECT 1' } });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toMatch(/not enabled/i);
  });

  test('unknown metrics and invalid specs are rejected', async () => {
    const missing = await runQuery({ query: { kind: 'metric', metrics: ['no-such-metric'], groupBy: [] } });
    expect(missing.status).toBe(404);
    const invalid = await runQuery({ query: { kind: 'metric', metrics: [], groupBy: [] } });
    expect(invalid.status).toBe(400);
  });
});

describe('buildQuerySpec with formula measures (SLayer compile path)', () => {
  let realFetch: typeof fetch | undefined;
  let sidecarCalls: Array<{ url: string; method: string; body: unknown }>;

  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
    await seedDataConnection({ id: 'dc-1', orgId: 'org-1', projectId: 'p-1', scope: 'org', createdBy: 'u-owner' });
  });

  function stubSidecar(handlers: Record<string, (body: unknown) => { status: number; data: unknown }>): void {
    realFetch = globalThis.fetch;
    sidecarCalls = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      let body: unknown = null;
      try {
        body = init?.body ? JSON.parse(init.body as string) : null;
      } catch {
        body = null;
      }
      sidecarCalls.push({ url, method, body });
      const path = url.replace(/^https?:\/\/[^/]+/, '');
      const handler = handlers[`${method} ${path}`] ?? handlers['*'];
      if (!handler) return Response.json({ detail: 'not stubbed' }, { status: 500 });
      const { status, data } = handler(body);
      return Response.json(data, { status });
    }) as typeof fetch;
  }

  afterEach(() => {
    if (realFetch) {
      globalThis.fetch = realFetch;
      realFetch = undefined;
    }
  });

  async function seedFormulaMetric(): Promise<{ modelId: string; metricId: string }> {
    const { modelId } = await seedModel();
    // Formula writes are dry-run validated against the sidecar, so the
    // creation itself needs the stubbed compiler.
    stubSidecar(compileStubs());
    const ctx = makeIdentity({ sub: 'u-owner' });
    const res = await handleMetrics(
      env,
      ctx,
      makeJsonRequest({
        name: 'GasUtil',
        modelId,
        aggregation: 'sum',
        expression: 'amount',
        formula: 'sum(amount) / count(*)'
      }),
      new URL('https://gateway/api/metrics')
    );
    expect(res.status).toBe(201);
    const created = (await res.json()).data as { id: string; formula: string };
    expect(created.formula).toBe('sum(amount) / count(*)');
    return { modelId, metricId: created.id };
  }

  function compileStubs() {
    return {
      'GET /datasources/org_org_1__DB': () => ({ status: 404, data: { detail: 'nope' } }),
      'POST /datasources': (body: unknown) => {
        expect(body).toEqual({ name: 'org_org_1__DB', type: 'clickhouse' });
        return { status: 200, data: { status: 'created' } };
      },
      'POST /query': (body: unknown) => {
        const b = body as Record<string, unknown>;
        expect(b.dry_run).toBe(true);
        const doc = b.source_model as { name: string; measures: Array<{ name: string; formula: string }> };
        expect(doc.measures.some((m) => m.formula === 'sum(amount) / count(*)')).toBe(true);
        return { status: 200, data: { data: [], row_count: 0, columns: ['chain'], sql: 'SELECT chain, sum(amount) / count(*) AS v FROM t GROUP BY chain' } };
      }
    };
  }

  // Give the seeded model a timestamp column mapped to a `day` dimension so
  // timeGrain tests have a declared time column to bucket.
  async function addTimeColumn(modelId: string): Promise<void> {
    await env.DB.prepare(
      `UPDATE semantic_models SET time_column = ?, dimensions_json = ? WHERE id = ?`
    )
      .bind(
        'ordered_at',
        JSON.stringify([
          { name: 'chain', column: 'chain' },
          { name: 'status', column: 'status' },
          { name: 'amount', column: 'amount' },
          { name: 'day', column: 'ordered_at', type: 'timestamp' }
        ]),
        modelId
      )
      .run();
  }

  test('formula metric compiles through SLayer, not buildMetricSql', async () => {
    const { modelId, metricId } = await seedFormulaMetric();
    stubSidecar(compileStubs());
    const out = await buildQuerySpec(env, makeIdentity({ sub: 'u-owner' }), {
      kind: 'metric',
      modelId,
      metrics: [metricId],
      groupBy: ['chain']
    });
    expect(out.sql).toContain('sum(amount) / count(*)');
    expect(out.params).toEqual([]);
    expect(sidecarCalls.some((c) => c.url.endsWith('/query'))).toBe(true);
  });

  test('a dotted metric expression routes through SLayer with referenced_models', async () => {
    const { modelId } = await seedModel();
    const now = new Date().toISOString();
    await env.DB.prepare(
      `UPDATE semantic_models SET dimensions_json = ? WHERE id = ?`
    )
      .bind(
        JSON.stringify([
          { name: 'chain', column: 'chain' },
          { name: 'status', column: 'status' },
          { name: 'amount', column: 'amount' },
          { name: 'customer_id', column: 'customer_id' }
        ]),
        modelId
      )
      .run();
    await env.DB.prepare(
      `INSERT INTO semantic_models
        (id, org_id, data_connection_id, name, base_table, primary_key, time_column,
         dimensions_json, source, created_by, created_at, updated_at)
       VALUES ('m-customers', 'org-1', 'dc-1', 'customers', 'public.customers', 'id', NULL,
               ?, 'manual', 'u-owner', ?, ?)`
    )
      .bind(JSON.stringify([{ name: 'id', column: 'id' }, { name: 'region', column: 'region' }]), now, now)
      .run();
    await upsertResourcePermission(env, {
      resourceType: 'semantic_model',
      resourceId: 'm-customers',
      orgId: 'org-1',
      ownerUserId: 'u-owner',
      scope: 'org'
    });
    await env.DB.prepare(
      `INSERT INTO semantic_model_relationships
        (id, org_id, source_model_id, target_model_id, source_columns_json, target_columns_json,
         cardinality, cross_filter_direction, join_type, is_active, name, description, source,
         created_by, created_at, updated_at)
       VALUES ('rel-1', 'org-1', ?, 'm-customers', '["customer_id"]', '["id"]',
               'many_to_one', 'single', 'left', 1, 'orders_customers', NULL, 'manual', 'u-owner', ?, ?)`
    )
      .bind(modelId, now, now)
      .run();

    const ctx = makeIdentity({ sub: 'u-owner' });
    const createdRes = await handleMetrics(
      env,
      ctx,
      makeJsonRequest({
        name: 'RegionSum',
        modelId,
        aggregation: 'sum',
        expression: 'customers.region'
      }),
      new URL('https://gateway/api/metrics')
    );
    expect(createdRes.status).toBe(201);
    const created = (await createdRes.json()).data as { id: string };

    stubSidecar({
      'GET /datasources/org_org_1__DB': () => ({ status: 404, data: { detail: 'nope' } }),
      'POST /datasources': () => ({ status: 200, data: { status: 'created' } }),
      'POST /query': (body: unknown) => {
        const b = body as Record<string, unknown>;
        expect((b.referenced_models as unknown[]).length).toBe(1);
        const doc = b.source_model as {
          measures: Array<{ name: string; formula: string }>;
          joins: Array<Record<string, unknown>>;
        };
        expect(doc.measures[0]).toMatchObject({
          name: 'RegionSum',
          formula: 'sum(customers.region)'
        });
        expect(doc.joins[0]).toMatchObject({
          target_model: 'org_org_1__customers'
        });
        return { status: 200, data: { data: [], row_count: 0, columns: ['status'], sql: 'SELECT 1' } };
      }
    });

    const out = await buildQuerySpec(env, ctx, {
      kind: 'metric',
      modelId,
      metrics: [created.id],
      groupBy: ['status']
    });
    expect(out.sql).toBe('SELECT 1');
    expect(out.params).toEqual([]);
    expect(sidecarCalls.some((call) => call.url.endsWith('/query'))).toBe(true);
  });

  test('legacy metric without formula keeps the parameterized path', async () => {
    const { modelId } = await seedModel();
    const ctx = makeIdentity({ sub: 'u-owner' });
    const res = await handleMetrics(
      env,
      ctx,
      makeJsonRequest({ name: 'Rev', modelId, aggregation: 'sum', expression: 'amount' }),
      new URL('https://gateway/api/metrics')
    );
    const created = (await res.json()).data as { id: string };
    stubSidecar({
      '*': () => {
        throw new Error('sidecar must not be called for simple metrics');
      }
    });
    const out = await buildQuerySpec(env, ctx, {
      kind: 'metric',
      modelId,
      metrics: [created.id],
      groupBy: ['chain']
    });
    expect(out.sql).toContain('SUM(amount)');
    expect(out.params).toEqual([]);
  });

  test('orderBy metric_value aliases translate to measure names', async () => {
    const { modelId, metricId } = await seedFormulaMetric();
    stubSidecar({
      ...compileStubs(),
      'POST /query': (body: unknown) => {
        const b = body as { order?: Array<{ column: string }> };
        expect(b.order).toEqual([{ column: 'GasUtil', direction: 'desc' }]);
        return { status: 200, data: { data: [], row_count: 0, columns: [], sql: 'SELECT 1' } };
      }
    });
    await buildQuerySpec(env, makeIdentity({ sub: 'u-owner' }), {
      kind: 'metric',
      modelId,
      metrics: [metricId],
      groupBy: ['chain'],
      orderBy: [{ field: 'metric_value', direction: 'desc' }]
    });
  });

  test('untranslatable filters fail closed instead of dropping', async () => {
    const { modelId, metricId } = await seedFormulaMetric();
    stubSidecar(compileStubs());
    await expect(
      buildQuerySpec(env, makeIdentity({ sub: 'u-owner' }), {
        kind: 'metric',
        modelId,
        metrics: [metricId],
        groupBy: ['chain'],
        filters: [{ dimension: 'status', op: 'not_a_real_op' as never, value: 'x' }]
      })
    ).rejects.toThrow(/not supported|not a real/i);
  });

  test('timeGrain with formula compiles through SLayer time_dimensions', async () => {
    const { modelId, metricId } = await seedFormulaMetric();
    await addTimeColumn(modelId);
    stubSidecar({
      ...compileStubs(),
      'POST /query': (body: unknown) => {
        const b = body as Record<string, unknown>;
        expect(b.dry_run).toBe(true);
        // The plain time-column dimension moves out of `dimensions` so the
        // column is grouped exactly once, via `time_dimensions`.
        expect(b.dimensions).toEqual(['chain']);
        expect(b.time_dimensions).toEqual([{ dimension: 'day', granularity: 'month' }]);
        return { status: 200, data: { data: [], row_count: 0, columns: ['chain', 'day'], sql: 'SELECT chain, month(ordered_at) AS day FROM t GROUP BY 1, 2' } };
      }
    });
    const out = await buildQuerySpec(env, makeIdentity({ sub: 'u-owner' }), {
      kind: 'metric',
      modelId,
      metrics: [metricId],
      groupBy: ['day', 'chain'],
      timeGrain: 'month'
    });
    expect(out.sql).toContain('month(ordered_at)');
    expect(out.params).toEqual([]);
    expect(sidecarCalls.some((call) => call.url.endsWith('/query'))).toBe(true);
  });

  test('timeGrain without a group_by time dimension is rejected before compiling', async () => {
    const { modelId, metricId } = await seedFormulaMetric();
    await addTimeColumn(modelId);
    stubSidecar(compileStubs());
    await expect(
      buildQuerySpec(env, makeIdentity({ sub: 'u-owner' }), {
        kind: 'metric',
        modelId,
        metrics: [metricId],
        groupBy: ['chain'],
        timeGrain: 'month'
      })
    ).rejects.toThrow(/time_column/);
    expect(sidecarCalls.some((call) => call.url.endsWith('/query'))).toBe(false);
  });

  test('timeGrain without a declared model time_column is rejected', async () => {
    const { modelId, metricId } = await seedFormulaMetric();
    stubSidecar(compileStubs());
    await expect(
      buildQuerySpec(env, makeIdentity({ sub: 'u-owner' }), {
        kind: 'metric',
        modelId,
        metrics: [metricId],
        groupBy: ['chain'],
        timeGrain: 'month'
      })
    ).rejects.toThrow(/time_column/);
    expect(sidecarCalls.some((call) => call.url.endsWith('/query'))).toBe(false);
  });

  test('timeGrain conflicting with an explicit functional time dimension is rejected', async () => {
    const { modelId, metricId } = await seedFormulaMetric();
    await addTimeColumn(modelId);
    stubSidecar(compileStubs());
    await expect(
      buildQuerySpec(env, makeIdentity({ sub: 'u-owner' }), {
        kind: 'metric',
        modelId,
        metrics: [metricId],
        groupBy: ['month(day)', 'chain'],
        timeGrain: 'month'
      })
    ).rejects.toThrow(/explicit time dimension/);
    // The conflict is detected before any sidecar call.
    expect(sidecarCalls).toHaveLength(0);
  });

  test('simple metric timeGrain keeps the date_trunc path without touching SLayer', async () => {
    const { modelId } = await seedModel();
    await addTimeColumn(modelId);
    const ctx = makeIdentity({ sub: 'u-owner' });
    const res = await handleMetrics(
      env,
      ctx,
      makeJsonRequest({ name: 'Rev', modelId, aggregation: 'sum', expression: 'amount' }),
      new URL('https://gateway/api/metrics')
    );
    expect(res.status).toBe(201);
    const created = (await res.json()).data as { id: string };
    stubSidecar({
      '*': () => {
        throw new Error('sidecar must not be called for simple metrics');
      }
    });
    const out = await buildQuerySpec(env, ctx, {
      kind: 'metric',
      modelId,
      metrics: [created.id],
      groupBy: ['day', 'chain'],
      timeGrain: 'month'
    });
    expect(out.sql).toContain("date_trunc('month', ordered_at) AS `day`");
    expect(out.params).toEqual([]);
  });

  test('formula metric monthly query runs end to end via the unified spec', async () => {
    const { modelId, metricId } = await seedFormulaMetric();
    await addTimeColumn(modelId);
    stubSidecar({
      ...compileStubs(),
      'POST /query': () => ({
        status: 200,
        data: { data: [], row_count: 0, columns: ['chain', 'day'], sql: 'SELECT chain, month(ordered_at) AS day FROM t GROUP BY 1, 2' }
      })
    });
    queryConnectorSpy.mockImplementation(() =>
      Promise.resolve({
        data: [{ chain: 'eth', day: '2026-11-01', metric_value: 3 }],
        meta: [{ name: 'chain', type: 'String' }, { name: 'day', type: 'Date' }, { name: 'metric_value', type: 'UInt64' }],
        rows: 1,
        stats: {}
      })
    );
    const res = await handleQuerySpecRun(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({
        query: { kind: 'metric', metrics: [metricId], groupBy: ['day', 'chain'], timeGrain: 'month' }
      })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()).data as { status: string; rows: unknown[]; columns: Array<{ name: string }> };
    expect(body.status).toBe('success');
    expect(body.rows).toHaveLength(1);
    expect(body.columns.map((c) => c.name)).toEqual(['chain', 'day', 'metric_value']);
  });
});

describe('formula measure write-time validation (dry_run, no persistence on failure)', () => {
  let realFetch: typeof fetch | undefined;
  let sidecarCalls: Array<{ url: string; method: string; body: unknown }>;

  beforeEach(async () => {
    await seedProject({ orgId: 'org-1', projectId: 'p-1', createdBy: 'u-owner' });
    await seedMember({ projectId: 'p-1', userId: 'u-owner', role: 'member' });
    await seedDataConnection({ id: 'dc-1', orgId: 'org-1', projectId: 'p-1', scope: 'org', createdBy: 'u-owner' });
  });

  function stubSidecar(handlers: Record<string, (body: unknown) => { status: number; data: unknown }>): void {
    realFetch = globalThis.fetch;
    sidecarCalls = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      let body: unknown = null;
      try {
        body = init?.body ? JSON.parse(init.body as string) : null;
      } catch {
        body = null;
      }
      sidecarCalls.push({ url, method, body });
      const path = url.replace(/^https?:\/\/[^/]+/, '');
      const handler = handlers[`${method} ${path}`] ?? handlers['*'];
      if (!handler) return Response.json({ detail: 'not stubbed' }, { status: 500 });
      const { status, data } = handler(body);
      return Response.json(data, { status });
    }) as typeof fetch;
  }

  function stubSidecarDown(): void {
    realFetch = globalThis.fetch;
    sidecarCalls = [];
    globalThis.fetch = (async () => {
      throw new Error('connection refused');
    }) as typeof fetch;
  }

  afterEach(() => {
    if (realFetch) {
      globalThis.fetch = realFetch;
      realFetch = undefined;
    }
  });

  function validationStubs(expectedFormula: string) {
    return {
      'GET /datasources/org_org_1__DB': () => ({ status: 404, data: { detail: 'nope' } }),
      'POST /datasources': () => ({ status: 200, data: { status: 'created' } }),
      'POST /query': (body: unknown) => {
        const b = body as Record<string, unknown>;
        // Write-time validation compiles exactly one row and never executes.
        expect(b.dry_run).toBe(true);
        expect(b.limit).toBe(1);
        // The candidate measure may be renamed with a numeric suffix when
        // its display name collides with an existing measure (PATCH path).
        expect(b.measures).toHaveLength(1);
        const doc = b.source_model as { measures: Array<{ name: string; formula: string }> };
        expect(doc.measures.some((m) => m.formula === expectedFormula)).toBe(true);
        return { status: 200, data: { data: [], row_count: 0, columns: [], sql: 'SELECT 1' } };
      }
    };
  }

  async function metricCount(): Promise<number> {
    const row = await env.DB.prepare('SELECT COUNT(*) AS c FROM metrics').first<{ c: number }>();
    return row?.c ?? -1;
  }

  async function metricFormula(id: string): Promise<string | null> {
    const row = await env.DB.prepare('SELECT formula FROM metrics WHERE id = ?').bind(id).first<{ formula: string | null }>();
    return row?.formula ?? null;
  }

  test('valid compound formula is dry-run validated then saved', async () => {
    const { modelId } = await seedModel();
    stubSidecar(validationStubs('sum(amount) / count(*)'));
    const res = await handleMetrics(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ name: 'AOV', modelId, aggregation: 'avg', expression: 'amount', formula: 'sum(amount) / count(*)' }),
      new URL('https://gateway/api/metrics')
    );
    expect(res.status).toBe(201);
    const created = (await res.json()).data as { formula: string };
    expect(created.formula).toBe('sum(amount) / count(*)');
    expect(sidecarCalls.some((c) => c.url.endsWith('/query'))).toBe(true);
    expect(await metricCount()).toBe(1);
  });

  test('malformed formula is rejected and creates no row', async () => {
    const { modelId } = await seedModel();
    stubSidecar({
      'GET /datasources/org_org_1__DB': () => ({ status: 404, data: { detail: 'nope' } }),
      'POST /datasources': () => ({ status: 200, data: { status: 'created' } }),
      'POST /query': () => ({ status: 400, data: { detail: 'syntax error at end of formula' } })
    });
    const res = await handleMetrics(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ name: 'AOV', modelId, aggregation: 'avg', expression: 'amount', formula: 'sum(amount) +' }),
      new URL('https://gateway/api/metrics')
    );
    expect(res.status).toBe(400);
    expect(await metricCount()).toBe(0);
  });

  test('formula over an unknown column is rejected and creates no row', async () => {
    const { modelId } = await seedModel();
    stubSidecar({
      'GET /datasources/org_org_1__DB': () => ({ status: 404, data: { detail: 'nope' } }),
      'POST /datasources': () => ({ status: 200, data: { status: 'created' } }),
      'POST /query': () => ({ status: 400, data: { detail: 'no such column: nope' } })
    });
    const res = await handleMetrics(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ name: 'AOV', modelId, aggregation: 'avg', expression: 'amount', formula: 'sum(nope)' }),
      new URL('https://gateway/api/metrics')
    );
    expect(res.status).toBe(400);
    const payload = (await res.json()) as { error: { message: string } };
    expect(payload.error.message).toMatch(/no such column/);
    expect(await metricCount()).toBe(0);
  });

  test('formula write while SLayer is down returns 503 and persists nothing', async () => {
    const { modelId } = await seedModel();
    stubSidecarDown();
    const res = await handleMetrics(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ name: 'AOV', modelId, aggregation: 'avg', expression: 'amount', formula: 'sum(amount) / count(*)' }),
      new URL('https://gateway/api/metrics')
    );
    expect(res.status).toBe(503);
    expect(await metricCount()).toBe(0);
  });

  test('simple metric still saves while SLayer is down', async () => {
    const { modelId } = await seedModel();
    stubSidecarDown();
    const res = await handleMetrics(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ name: 'Revenue', modelId, aggregation: 'sum', expression: 'amount' }),
      new URL('https://gateway/api/metrics')
    );
    expect(res.status).toBe(201);
    expect(await metricCount()).toBe(1);
  });

  test('PATCH with an invalid formula is rejected and leaves the row unchanged', async () => {
    const { modelId } = await seedModel();
    stubSidecar(validationStubs('sum(amount) / count(*)'));
    const created = await handleMetrics(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ name: 'AOV', modelId, aggregation: 'avg', expression: 'amount', formula: 'sum(amount) / count(*)' }),
      new URL('https://gateway/api/metrics')
    );
    expect(created.status).toBe(201);
    const id = (await created.json()).data.id as string;
    stubSidecar({
      'GET /datasources/org_org_1__DB': () => ({ status: 404, data: { detail: 'nope' } }),
      'POST /datasources': () => ({ status: 200, data: { status: 'created' } }),
      'POST /query': () => ({ status: 400, data: { detail: 'no such column: nope' } })
    });
    const patch = await handleMetric(
      env,
      makeIdentity({ sub: 'u-owner' }),
      id,
      makeJsonRequest({ formula: 'sum(nope)' }, 'PATCH')
    );
    expect(patch.status).toBe(400);
    expect(await metricFormula(id)).toBe('sum(amount) / count(*)');
  });

  test('PATCH with a valid formula validates then updates', async () => {
    const { modelId } = await seedModel();
    stubSidecar(validationStubs('sum(amount) / count(*)'));
    const created = await handleMetrics(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ name: 'AOV', modelId, aggregation: 'avg', expression: 'amount', formula: 'sum(amount) / count(*)' }),
      new URL('https://gateway/api/metrics')
    );
    const id = (await created.json()).data.id as string;
    stubSidecar(validationStubs('sum(amount)'));
    const patch = await handleMetric(
      env,
      makeIdentity({ sub: 'u-owner' }),
      id,
      makeJsonRequest({ formula: 'sum(amount)' }, 'PATCH')
    );
    expect(patch.status).toBe(200);
    expect(await metricFormula(id)).toBe('sum(amount)');
  });

  test('PATCH formula while SLayer is down returns 503 and leaves the row unchanged', async () => {
    const { modelId } = await seedModel();
    stubSidecar(validationStubs('sum(amount) / count(*)'));
    const created = await handleMetrics(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ name: 'AOV', modelId, aggregation: 'avg', expression: 'amount', formula: 'sum(amount) / count(*)' }),
      new URL('https://gateway/api/metrics')
    );
    const id = (await created.json()).data.id as string;
    stubSidecarDown();
    const patch = await handleMetric(
      env,
      makeIdentity({ sub: 'u-owner' }),
      id,
      makeJsonRequest({ formula: 'sum(amount)' }, 'PATCH')
    );
    expect(patch.status).toBe(503);
    expect(await metricFormula(id)).toBe('sum(amount) / count(*)');
  });

  test('PATCH clearing the formula needs no SLayer', async () => {
    const { modelId } = await seedModel();
    stubSidecar(validationStubs('sum(amount) / count(*)'));
    const created = await handleMetrics(
      env,
      makeIdentity({ sub: 'u-owner' }),
      makeJsonRequest({ name: 'AOV', modelId, aggregation: 'avg', expression: 'amount', formula: 'sum(amount) / count(*)' }),
      new URL('https://gateway/api/metrics')
    );
    const id = (await created.json()).data.id as string;
    stubSidecarDown();
    const patch = await handleMetric(
      env,
      makeIdentity({ sub: 'u-owner' }),
      id,
      makeJsonRequest({ formula: null }, 'PATCH')
    );
    expect(patch.status).toBe(200);
    expect(await metricFormula(id)).toBe(null);
  });
});
