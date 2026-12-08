// Tests for POST /api/queries/:id/run (Dashboard DSL chart refresh).
//
// The connector is mocked so we assert SQL passthrough + row mapping +
// audit rows without a live database. bun:sqlite + migrations/ give a
// real relational surface for the asset lookups.

import { Database } from 'bun:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';

import * as connector from '../connectors/connector';
import { upsertResourcePermission } from '../permissions';
import type { Env, Identity } from '../types';
import { handleQueryRerun } from './agent';

const MIGRATIONS_DIR = join(import.meta.dir, '..', '..', 'migrations');

const queryConnectorSpy = mock(
  (
    _env: unknown,
    _conn: unknown,
    _sql: string,
    _params?: unknown
  ): Promise<{
    data: unknown[];
    meta: { name: string; type: string }[];
    rows: number;
    stats: object;
  }> =>
    Promise.resolve({
      data: mockRows(),
      meta: [
        { name: 'x', type: 'String' },
        { name: 'y', type: 'Float64' }
      ],
      rows: 2,
      stats: {}
    })
);
// The live connector returns row objects, not positional arrays (observed in
// production: array-indexing object rows nulled every refreshed cell).
let mockRows: () => unknown[] = () => [
  ['a', 1],
  ['b', 2]
];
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

let sqlite: Database;
let env: Env;

beforeEach(() => {
  sqlite = new Database(':memory:');
  for (const file of readdirSync(MIGRATIONS_DIR).filter((name) => name.endsWith('.sql')).sort()) {
    const sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf-8');
    sqlite.transaction(() => {
      sqlite.exec(sql);
    })();
  }
  env = { DB: buildD1(sqlite) } as Env;
  queryConnectorSpy.mockClear();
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

function postRequest(): Request {
  return new Request('https://gateway/api/queries/q-1/run', { method: 'POST' });
}

async function seedConnection(): Promise<void> {
  const now = new Date().toISOString();
  await env.DB.prepare(
    'INSERT INTO data_connections (id, org_id, name, db_type, config_json, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  )
    .bind('dc-1', 'org-1', 'DB', 'clickhouse', '{}', 'u-owner', now, now)
    .run();
  await upsertResourcePermission(env, {
    resourceType: 'data_source',
    resourceId: 'dc-1',
    orgId: 'org-1',
    ownerUserId: 'u-owner',
    scope: 'org'
  });
}

async function seedQuery(): Promise<void> {
  const now = new Date().toISOString();
  await env.DB.prepare(
    "INSERT INTO queries (id, org_id, sql_text, params_json, source, session_id, executed_by, database_name, table_refs_json, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  )
    .bind('q-1', 'org-1', 'SELECT x, y FROM t', null, 'ai_agent', null, 'u-owner', null, '[]', 'success', now)
    .run();
  await env.DB.prepare(
    'INSERT INTO charts (id, org_id, query_id, chart_type, config_json, title, source, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  )
    .bind(
      'c-1',
      'org-1',
      'q-1',
      'bar',
      JSON.stringify({ dataConnectionId: 'dc-1' }),
      'Chart',
      'ai_agent_session',
      'u-owner',
      now
    )
    .run();
}

describe('POST /api/queries/:id/run', () => {
  test('unknown query id returns 404', async () => {
    const res = await handleQueryRerun(env, makeIdentity(), 'missing', postRequest());
    expect(res.status).toBe(404);
  });

  test('other users cannot rerun the query (owner-scoped 404)', async () => {
    await seedConnection();
    await seedQuery();
    const res = await handleQueryRerun(env, makeIdentity({ sub: 'u-other' }), 'q-1', postRequest());
    expect(res.status).toBe(404);
    expect(queryConnectorSpy).not.toHaveBeenCalled();
  });

  test('reruns stored SQL on the original connection and maps rows by column', async () => {
    await seedConnection();
    await seedQuery();
    const res = await handleQueryRerun(env, makeIdentity(), 'q-1', postRequest());
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      data: { queryId: string; columns: string[]; rows: Record<string, unknown>[]; rowCount: number };
    };
    expect(body.success).toBe(true);
    expect(body.data.columns).toEqual(['x', 'y']);
    expect(body.data.rows).toEqual([
      { x: 'a', y: 1 },
      { x: 'b', y: 2 }
    ]);
    expect(body.data.queryId).not.toBe('q-1');
    // New audit asset is recorded as a dashboard_refresh run.
    const asset = await env.DB.prepare('SELECT source FROM queries WHERE id = ?')
      .bind(body.data.queryId)
      .first<{ source: string }>();
    expect(asset?.source).toBe('dashboard_refresh');
  });

  test('object rows (live connector shape) pass through with values intact', async () => {
    await seedConnection();
    await seedQuery();
    // Live regression: the connector returns row objects, not positional
    // arrays. Indexing them by number produced [{x: null, y: null}, ...] —
    // every refreshed session chart went to 0.
    mockRows = () => [
      { x: 'a', y: 1 },
      { x: 'b', y: 2 }
    ];
    try {
      const res = await handleQueryRerun(env, makeIdentity(), 'q-1', postRequest());
      const body = (await res.json()) as {
        success: boolean;
        data: { columns: string[]; rows: Record<string, unknown>[] };
      };
      expect(body.success).toBe(true);
      expect(body.data.rows).toEqual([
        { x: 'a', y: 1 },
        { x: 'b', y: 2 }
      ]);
    } finally {
      mockRows = () => [
        ['a', 1],
        ['b', 2]
      ];
    }
  });
});
