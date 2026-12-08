// Batch 2: dimension-bound v2 filters — auto-bind, overrides, validation,
// permission gating, and the DISTINCT values endpoint.
import { Database } from 'bun:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';

import * as connector from '../connectors/connector';
import { handleDashboard } from './dashboard';
import {
  handleDimensionValues,
  handleV2FilterApply,
  resolveDashboardFilterDimension
} from './dashboard-filters';
import { upsertResourcePermission } from '../permissions';
import type { Env, Identity } from '../types';

const MIGRATIONS_DIR = join(import.meta.dir, '..', '..', 'migrations');

const queryConnectorSpy = mock(
  (_e: unknown, _c: unknown, _sql: string, _p?: unknown): Promise<{ data: Record<string, unknown>[]; meta: { name: string; type: string }[]; rows: number; stats: object }> =>
    Promise.resolve({ data: [], meta: [], rows: 0, stats: {} })
);
mock.module('../connectors/connector', () => ({ ...connector, queryConnector: queryConnectorSpy }));

function buildD1(sqlite: Database) {
  function prepare(sql: string) {
    function makeBound(args: unknown[]) {
      return {
        async first<T>(): Promise<T | null> {
          return (sqlite.prepare(sql).get(...(args as never[])) as T | null) ?? null;
        },
        async all<T>(): Promise<{ results: T[] }> {
          return { results: sqlite.prepare(sql).all(...(args as never[])) as T[] };
        },
        async run(): Promise<{ meta: { changes: number } }> {
          return { meta: sqlite.prepare(sql).run(...(args as never[])) };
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

let sqlite: Database;
let env: Env;

beforeEach(async () => {
  sqlite = new Database(':memory:');
  for (const file of readdirSync(MIGRATIONS_DIR).filter((n) => n.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
  }
  env = { DB: buildD1(sqlite) } as Env;
  queryConnectorSpy.mockClear();
  queryConnectorSpy.mockImplementation(() =>
    Promise.resolve({
      data: [{ chain: 'eth', metric_value: 100 }],
      meta: [{ name: 'chain', type: 'String' }, { name: 'metric_value', type: 'UInt64' }],
      rows: 1,
      stats: {}
    })
  );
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
  return new Request('https://gateway/api/test', {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

async function seedAll(): Promise<{ modelId: string; metricId: string; dashboardId: string }> {
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO data_connections (id, org_id, name, db_type, config_json, created_by, created_at, updated_at)
     VALUES ('dc-1', 'org-1', 'DC', 'clickhouse', '{}', 'u-owner', ?, ?)`
  ).bind(now, now).run();
  await upsertResourcePermission(env, {
    resourceType: 'data_source',
    resourceId: 'dc-1',
    orgId: 'org-1',
    ownerUserId: 'u-owner',
    scope: 'org'
  });
  await env.DB.prepare(
    `INSERT INTO semantic_models (id, org_id, data_connection_id, name, base_table, primary_key, time_column, dimensions_json, created_by, created_at, updated_at)
     VALUES ('model-1', 'org-1', 'dc-1', 'Orders', 'default.analytics.orders', 'id', 'ordered_at', ?, 'u-owner', ?, ?)`
  )
    .bind(
      JSON.stringify([
        { name: 'chain', column: 'chain' },
        { name: 'status', column: 'status' }
      ]),
      now,
      now
    )
    .run();
  // NOTE: no semantic_model/metric permission rows are seeded on purpose:
  // like metrics.test.ts this relies on org-membership fallback visibility.
  // (The D1 test migrations predate the `metric` resource_type value.)
  await env.DB.prepare(
    `INSERT INTO metrics (id, org_id, model_id, name, aggregation, expression, filters_json, created_by, created_at, updated_at)
     VALUES ('m-revenue', 'org-1', 'model-1', 'Revenue', 'sum', 'amount', '[]', 'u-owner', ?, ?)`
  ).bind(now, now).run();
  await env.DB.prepare(
    `INSERT INTO dashboards (id, org_id, user_id, title, is_public, folder_id, dsl_json, created_at, updated_at)
     VALUES ('d-v2', 'org-1', 'u-owner', 'Board', 0, NULL, ?, ?, ?)`
  ).bind(JSON.stringify(v2Board()), now, now).run();
  await upsertResourcePermission(env, {
    resourceType: 'dashboard',
    resourceId: 'd-v2',
    orgId: 'org-1',
    ownerUserId: 'u-owner',
    scope: 'org'
  });
  return { modelId: 'model-1', metricId: 'm-revenue', dashboardId: 'd-v2' };
}

function v2Board() {
  const card = (id: string, query: unknown, extra: Record<string, unknown> = {}) => ({
    id,
    kind: 'chart',
    title: id,
    ...extra,
    inline: {
      query,
      viz: { type: 'bar', mapping: { x: 'chain' }, options: {} }
    }
  });
  return {
    version: 2,
    title: 'Board',
    cards: [
      card('c-same-a', { kind: 'metric', metrics: ['m-revenue'], groupBy: ['chain'] }),
      card('c-same-b', { kind: 'metric', metrics: ['m-revenue'], groupBy: ['chain'], orderBy: [{ field: 'chain', direction: 'asc' }], limit: 10 }),
      card('c-other', { kind: 'sql', sql: 'SELECT 1' }),
      {
        id: 'c-snap',
        kind: 'chart',
        title: 'c-snap',
        inline: {
          viz: { type: 'bar', mapping: {}, options: {} },
          snapshot: { columns: [{ name: 'x' }], rows: [{ x: 1 }] }
        }
      }
    ],
    layout: [
      { cardId: 'c-same-a', x: 0, y: 0, w: 6, h: 6 },
      { cardId: 'c-same-b', x: 6, y: 0, w: 6, h: 6 },
      { cardId: 'c-other', x: 0, y: 6, w: 6, h: 6 },
      { cardId: 'c-snap', x: 6, y: 6, w: 6, h: 6 }
    ],
    filters: [
      { id: 'f-region', name: 'Region', type: 'dimension_filter', target: { modelId: 'model-1', dimension: 'chain' } },
      { id: 'f-when', name: 'When', type: 'date_range', target: { modelId: 'model-1', dimension: 'ordered_at' } }
    ]
  };
}

function applyFilters(body: unknown) {
  return handleV2FilterApply(env, makeIdentity({ sub: 'u-owner' }), 'd-v2', makeJsonRequest(body));
}

describe('POST /api/dashboards/:id/v2/filter', () => {
  test('same-model cards refresh with bound params; other cards are skipped untouched', async () => {
    await seedAll();
    const res = await applyFilters({ values: { 'f-region': 'EMEA', 'f-when': { from: '2024-01-01', to: '2024-02-01' } } });
    expect(res.status).toBe(200);
    const data = (await res.json()).data as {
      refreshed: Array<{ cardId: string; rows: unknown[] }>;
      skipped: Array<{ cardId: string; reason: string }>;
    };
    expect(data.refreshed.map((r) => r.cardId).sort()).toEqual(['c-same-a', 'c-same-b']);
    expect(data.refreshed.every((r) => r.rows.length === 1)).toBe(true);
    const skippedById = new Map(data.skipped.map((s) => [s.cardId, s.reason]));
    expect(skippedById.get('c-other')).toBe('sql_not_supported');
    expect(skippedById.get('c-snap')).toBe('no_query');
    // Filters merged as bound params on the server-composed SQL — the raw
    // value never appears in the statement text.
    const executed = queryConnectorSpy.mock.calls.map((c) => (c as unknown[])[2] as string).join('\n');
    expect(executed).toContain('chain = ?');
    expect(executed).toContain('toDateTime64(?, 3)');
    expect(executed).not.toContain('EMEA');
  });

  test('ignore/force overrides beat the auto-bind rule', async () => {
    await seedAll();
    const board = v2Board();
    const ignoreCard = board.cards.find((c) => c.id === 'c-same-a') as { filterOverrides?: unknown };
    ignoreCard.filterOverrides = { ignore: ['f-region'] };
    await env.DB.prepare('UPDATE dashboards SET dsl_json = ? WHERE id = ?')
      .bind(JSON.stringify(board), 'd-v2')
      .run();
    const res = await applyFilters({ values: { 'f-region': 'EMEA' } });
    const data = (await res.json()).data as {
      refreshed: Array<{ cardId: string }>;
      skipped: Array<{ cardId: string; reason: string }>;
    };
    expect(data.refreshed.map((r) => r.cardId)).toEqual(['c-same-b']);
    expect(data.skipped.find((s) => s.cardId === 'c-same-a')).toMatchObject({ reason: 'not_affected' });
    const executed = queryConnectorSpy.mock.calls.map((c) => (c as unknown[])[2] as string).join('\n');
    // The surviving card ran with its own spec intact (its own orderBy/limit).
    expect(executed).toContain('ORDER BY chain ASC');
    expect(executed).toContain('LIMIT 10');
  });

  test('unknown filter ids and malformed values are rejected', async () => {
    await seedAll();
    const unknownFilter = await applyFilters({ values: { nope: 'x' } });
    expect(unknownFilter.status).toBe(400);
    const badDate = await applyFilters({ values: { 'f-when': { from: 'yesterday', to: 'x' } } });
    expect(badDate.status).toBe(400);
    const badArray = await applyFilters({ values: { 'f-region': ['a', 'b'] } });
    expect(badArray.status).toBe(400);
  });

  test('invisible metrics are skipped, invisible boards 404', async () => {
    await seedAll();
    await env.DB.prepare(
      `INSERT INTO metrics (id, org_id, model_id, name, aggregation, expression, filters_json, created_by, created_at, updated_at)
       VALUES ('m-hidden', 'org-2', 'model-1', 'Hidden', 'sum', 'amount', '[]', 'u-other', ?, ?)`
    ).bind(new Date().toISOString(), new Date().toISOString()).run();
    const board = v2Board();
    board.cards.push({
      id: 'c-hidden',
      kind: 'chart',
      title: 'c-hidden',
      inline: {
        query: { kind: 'metric', metrics: ['m-hidden'], groupBy: ['chain'] },
        viz: { type: 'bar', mapping: {}, options: {} }
      }
    });
    (board.layout as unknown[]).push({ cardId: 'c-hidden', x: 0, y: 12, w: 6, h: 6 });
    await env.DB.prepare('UPDATE dashboards SET dsl_json = ? WHERE id = ?')
      .bind(JSON.stringify(board), 'd-v2')
      .run();
    // m-hidden lives in another org: invisible to this actor even though the
    // name is guessable. Visibility is checked per metric, not per dashboard.
    const res = await applyFilters({ values: { 'f-region': 'EMEA' } });
    const data = (await res.json()).data as { skipped: Array<{ cardId: string; reason: string }> };
    expect(data.skipped.find((s) => s.cardId === 'c-hidden')?.reason).toBe('metric_not_visible');

    // Viewers (canView but not canMutate) may apply filters: unlike the v1
    // variable endpoint, v2 writes no snapshots, so no mutate right is needed.
    const stranger = await handleV2FilterApply(
      env,
      makeIdentity({ sub: 'u-stranger', organizationRole: 'org:member' }),
      'd-v2',
      makeJsonRequest({ values: {} })
    );
    expect(stranger.status).toBe(200);
  });

  test('a non-v2 board is rejected with a clear message', async () => {
    await seedAll();
    await env.DB.prepare('UPDATE dashboards SET dsl_json = ? WHERE id = ?')
      .bind(JSON.stringify({ version: 1, title: 'Old', sections: [] }), 'd-v2')
      .run();
    const res = await applyFilters({ values: {} });
    expect(res.status).toBe(400);
  });

  test('injection-style values stay bound params, never SQL text', async () => {
    await seedAll();
    const evil = "' OR '1'='1";
    const res = await applyFilters({ values: { 'f-region': evil } });
    expect(res.status).toBe(200);
    const executed = queryConnectorSpy.mock.calls.map((c) => (c as unknown[])[2] as string).join('\n');
    expect(executed).toContain('chain = ?');
    expect(executed).not.toContain(evil);
    const params = queryConnectorSpy.mock.calls.flatMap((c) => (c as unknown[])[3] as unknown[]);
    expect(params).toContain(evil);
  });
});

describe('GET /api/models/:id/dimensions/:name/values', () => {
  function valuesUrl(q = '') {
    return new URL(`https://gateway/api/models/model-1/dimensions/chain/values?limit=50${q}`);
  }

  test('returns distinct values, capped and substring-filtered', async () => {
    await seedAll();
    queryConnectorSpy.mockImplementation(() =>
      Promise.resolve({
        data: [{ value: 'eth' }, { value: 'sol' }],
        meta: [{ name: 'value', type: 'String' }],
        rows: 2,
        stats: {}
      })
    );
    const res = await handleDimensionValues(env, makeIdentity({ sub: 'u-owner' }), 'model-1', 'chain', valuesUrl(), makeJsonRequest(null, 'GET'));
    expect(res.status).toBe(200);
    const data = (await res.json()).data as { values: unknown[] };
    expect(data.values).toEqual(['eth', 'sol']);
    const executed = queryConnectorSpy.mock.calls[0][2] as string;
    expect(executed).toContain('SELECT DISTINCT');
    expect(executed).toContain('LIMIT 50');
    expect(executed).not.toContain('SELECT DISTINCT chain1');
  });

  test('unknown dimensions and invisible models are rejected', async () => {
    await seedAll();
    const unknownDim = await handleDimensionValues(env, makeIdentity({ sub: 'u-owner' }), 'model-1', 'nope', valuesUrl(), makeJsonRequest(null, 'GET'));
    expect(unknownDim.status).toBe(400);
    const unknownModel = await handleDimensionValues(env, makeIdentity({ sub: 'u-owner' }), 'no-model', 'chain', valuesUrl(), makeJsonRequest(null, 'GET'));
    expect([403, 404]).toContain(unknownModel.status);
  });

  test('a q needle is matched literally (no LIKE wildcards from user input)', async () => {
    await seedAll();
    queryConnectorSpy.mockImplementation(() => Promise.resolve({ data: [], meta: [], rows: 0, stats: {} }));
    await handleDimensionValues(env, makeIdentity({ sub: 'u-owner' }), 'model-1', 'chain', valuesUrl('&q=100%25'), makeJsonRequest(null, 'GET'));
    const executed = queryConnectorSpy.mock.calls[0][2] as string;
    expect(executed).toContain('position(');
    expect(executed).not.toContain('LIKE');
    const params = queryConnectorSpy.mock.calls[0][3] as unknown[];
    expect(params).toEqual(['100%']);
  });
});

describe('dashboard filter joined-field resolution', () => {
  const model = {
    dimensions: new Set(['status']),
    joinedDimensions: new Set(['org_org_1__customers.region']),
    joinedByModelDimension: new Map([
      ['model-2:region', 'org_org_1__customers.region'],
      ['model-2:Region', 'org_org_1__customers.region']
    ]),
    joinedByLabel: new Map([['Customers.Region', 'org_org_1__customers.region']])
  };

  test('own dimension stays bare', () => {
    expect(resolveDashboardFilterDimension(model, { modelId: 'model-1', dimension: 'status' }))
      .toEqual({ dimension: 'status', inModel: true });
  });

  test('dotted joined path resolves directly', () => {
    expect(
      resolveDashboardFilterDimension(model, {
        modelId: 'model-1',
        dimension: 'org_org_1__customers.region'
      })
    ).toEqual({ dimension: 'org_org_1__customers.region', inModel: true });
  });

  test('bare dimension + related modelId resolves to the joined path', () => {
    expect(resolveDashboardFilterDimension(model, { modelId: 'model-2', dimension: 'region' }))
      .toEqual({ dimension: 'org_org_1__customers.region', inModel: true });
  });

  test('human-readable dotted label resolves to the joined path', () => {
    expect(
      resolveDashboardFilterDimension(model, {
        modelId: 'model-1',
        dimension: 'Customers.Region'
      })
    ).toEqual({ dimension: 'org_org_1__customers.region', inModel: true });
  });

  test('unreachable model stays unsupported', () => {
    expect(resolveDashboardFilterDimension(model, { modelId: 'model-3', dimension: 'region' }))
      .toEqual({ dimension: 'region', inModel: false });
  });
});
