// Tests for the Home page's two read-only endpoints:
//   GET /api/home/jump-back-in — the caller's most recent Agent session + Explorer query
//   GET /api/home/activity     — merged chart / query / dashboard activity, newest first
//
// Coverage focuses on the org/project scoping (the same accessible-project
// filter `home-overview.ts` uses) and on the null/empty degradation the
// frontend relies on to hide the "Jump back in" / "Recent activity" sections
// for fresh accounts.

import { Database } from 'bun:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { handleHomeActivity, handleHomeJumpBackIn } from './home-activity';
import type { Env, Identity } from '../types';

const MIGRATIONS_DIR = join(import.meta.dir, '..', '..', 'migrations');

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
    sqlite.transaction(() => sqlite.exec(sql))();
  }
}

let sqlite: Database;
let env: Env;

beforeEach(() => {
  sqlite = new Database(':memory:');
  applyMigrations(sqlite);
  env = { DB: buildD1(sqlite) } as Env;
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

async function seedThread(opts: {
  id: string;
  orgId: string;
  userId: string;
  projectId?: string | null;
  title: string;
  createdAt: string;
  updatedAt: string;
}): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO agent_threads (id, org_id, user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
  )
    .bind(opts.id, opts.orgId, opts.userId, opts.title, opts.createdAt, opts.updatedAt)
    .run();
}

async function seedQuery(opts: {
  id: string;
  orgId: string;
  projectId?: string | null;
  sqlText: string;
  source?: string;
  executedBy: string;
  databaseName?: string | null;
  status?: string;
  rowCount?: number | null;
  durationMs?: number | null;
  createdAt: string;
}): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO queries (id, org_id, sql_text, params_json, source, session_id, executed_by, database_name, table_refs_json, status, row_count, duration_ms, bytes_scanned, error_message, result_schema_json, result_sample_json, created_at, finished_at)
     VALUES (?, ?, ?, NULL, ?, NULL, ?, ?, '[]', ?, ?, ?, NULL, NULL, '[]', '[]', ?, ?)`
  )
    .bind(
      opts.id,
      opts.orgId,
      opts.sqlText,
      opts.source ?? 'data_explorer',
      opts.executedBy,
      opts.databaseName ?? null,
      opts.status ?? 'success',
      opts.rowCount ?? null,
      opts.durationMs ?? null,
      opts.createdAt,
      opts.createdAt
    )
    .run();
}

async function seedChart(opts: {
  id: string;
  orgId: string;
  projectId?: string | null;
  title: string;
  source?: string;
  createdBy: string;
  createdAt: string;
}): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO charts (id, org_id, query_id, chart_type, config_json, title, source, created_by, created_at, metric_refs_json)
     VALUES (?, ?, NULL, 'bar', '{}', ?, ?, ?, ?, NULL)`
  )
    .bind(opts.id, opts.orgId, opts.title, opts.source ?? 'dashboard_manual', opts.createdBy, opts.createdAt)
    .run();
}

async function seedDashboard(opts: {
  id: string;
  orgId: string;
  projectId?: string | null;
  title: string;
  userId: string;
  createdAt: string;
  updatedAt: string;
}): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO dashboards (id, org_id, user_id, title, is_public, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)'
  )
    .bind(opts.id, opts.orgId, opts.userId, opts.title, opts.createdAt, opts.updatedAt)
    .run();
}

interface JumpBackInData {
  agent: { session_id: string; title: string | null; updated_at: string } | null;
  explorer: { query_id: string; sql: string; database: string | null; created_at: string } | null;
}

interface ActivityData {
  type: 'chart' | 'query' | 'dashboard';
  title: string;
  detail: string;
  timestamp: string;
  ref_id: string;
}

describe('GET /api/home/jump-back-in', () => {

  test('returns the caller\'s most recent Agent session and Explorer query', async () => {
    await seedThread({
      id: 't-old',
      orgId: 'org-1',
      userId: 'u-owner',
      projectId: 'p-1',
      title: 'Old session',
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-08-01T00:00:00.000Z'
    });
    await seedThread({
      id: 't-new',
      orgId: 'org-1',
      userId: 'u-owner',
      projectId: 'p-1',
      title: 'New session',
      createdAt: '2026-08-02T00:00:00.000Z',
      updatedAt: '2026-08-02T00:00:00.000Z'
    });
    await seedQuery({
      id: 'q-old',
      orgId: 'org-1',
      projectId: 'p-1',
      sqlText: 'SELECT old',
      executedBy: 'u-owner',
      databaseName: 'db.old',
      createdAt: '2026-08-01T00:00:00.000Z'
    });
    await seedQuery({
      id: 'q-new',
      orgId: 'org-1',
      projectId: 'p-1',
      sqlText: 'SELECT new',
      executedBy: 'u-owner',
      databaseName: 'db.new',
      createdAt: '2026-08-03T00:00:00.000Z'
    });

    const res = await handleHomeJumpBackIn(env, makeIdentity({ sub: 'u-owner' }));
    expect(res.status).toBe(200);
    const data = (await res.json()).data as JumpBackInData;

    expect(data.agent).toEqual({
      session_id: 't-new',
      title: 'New session',
      updated_at: '2026-08-02T00:00:00.000Z'
    });
    expect(data.explorer).toEqual({
      query_id: 'q-new',
      sql: 'SELECT new',
      database: 'db.new',
      created_at: '2026-08-03T00:00:00.000Z'
    });
  });

  test('only sees the caller\'s own sessions and queries', async () => {
    await seedThread({
      id: 't-mine',
      orgId: 'org-1',
      userId: 'u-owner',
      projectId: 'p-1',
      title: 'Mine',
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-08-01T00:00:00.000Z'
    });
    await seedThread({
      id: 't-other',
      orgId: 'org-1',
      userId: 'u-other',
      projectId: 'p-1',
      title: 'Theirs',
      createdAt: '2026-08-05T00:00:00.000Z',
      updatedAt: '2026-08-05T00:00:00.000Z'
    });
    await seedQuery({
      id: 'q-mine',
      orgId: 'org-1',
      projectId: 'p-1',
      sqlText: 'SELECT mine',
      executedBy: 'u-owner',
      createdAt: '2026-08-01T00:00:00.000Z'
    });
    await seedQuery({
      id: 'q-other',
      orgId: 'org-1',
      projectId: 'p-1',
      sqlText: 'SELECT theirs',
      executedBy: 'u-other',
      createdAt: '2026-08-05T00:00:00.000Z'
    });

    const res = await handleHomeJumpBackIn(env, makeIdentity({ sub: 'u-owner' }));
    const data = (await res.json()).data as JumpBackInData;
    expect(data.agent?.session_id).toBe('t-mine');
    expect(data.explorer?.query_id).toBe('q-mine');
  });

  test('returns nulls for a fresh user with no activity', async () => {
    const res = await handleHomeJumpBackIn(env, makeIdentity({ sub: 'u-fresh' }));
    const data = (await res.json()).data as JumpBackInData;
    expect(data.agent).toBeNull();
    expect(data.explorer).toBeNull();
  });

  test('returns nulls when the org has no activity', async () => {
    const res = await handleHomeJumpBackIn(env, makeIdentity({ sub: 'u-owner', orgId: 'org-2', organizationId: 'org-2' }));
    const data = (await res.json()).data as JumpBackInData;
    expect(data.agent).toBeNull();
    expect(data.explorer).toBeNull();
  });

  test('includes sessions/queries regardless of legacy project_id (org-scoped)', async () => {
    // Workspace flattening: the project layer is gone, so the legacy
    // project_id values still stored on old rows are ignored — every row
    // in the caller's org is visible.
    await seedThread({
      id: 't-legacy',
      orgId: 'org-1',
      userId: 'u-owner',
      projectId: 'p-legacy',
      title: 'Legacy project session',
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-08-01T00:00:00.000Z'
    });
    await seedQuery({
      id: 'q-legacy',
      orgId: 'org-1',
      projectId: 'p-legacy',
      sqlText: 'SELECT legacy',
      executedBy: 'u-owner',
      createdAt: '2026-08-01T00:00:00.000Z'
    });

    const res = await handleHomeJumpBackIn(env, makeIdentity({ sub: 'u-owner' }));
    const data = (await res.json()).data as JumpBackInData;
    expect(data.agent?.session_id).toBe('t-legacy');
    expect(data.explorer?.query_id).toBe('q-legacy');
  });
});

describe('GET /api/home/activity', () => {

  test('merges chart / query / dashboard events newest first', async () => {
    await seedChart({
      id: 'c-1',
      orgId: 'org-1',
      projectId: 'p-1',
      title: 'Volume by hour',
      source: 'ai_agent_session',
      createdBy: 'u-owner',
      createdAt: '2026-08-01T00:00:00.000Z'
    });
    await seedQuery({
      id: 'q-1',
      orgId: 'org-1',
      projectId: 'p-1',
      sqlText: 'SELECT  1  FROM  t',
      executedBy: 'u-owner',
      databaseName: 'db.block',
      rowCount: 142,
      durationMs: 380,
      createdAt: '2026-08-02T00:00:00.000Z'
    });
    await seedDashboard({
      id: 'd-1',
      orgId: 'org-1',
      projectId: 'p-1',
      title: 'TPS Distribution',
      userId: 'u-owner',
      createdAt: '2026-08-03T00:00:00.000Z',
      updatedAt: '2026-08-03T00:00:00.000Z'
    });

    const res = await handleHomeActivity(env, makeIdentity({ sub: 'u-owner' }));
    expect(res.status).toBe(200);
    const data = (await res.json()).data as ActivityData[];

    expect(data).toHaveLength(3);
    expect(data.map((item) => item.ref_id)).toEqual(['d-1', 'q-1', 'c-1']);
    // query detail follows the "142 rows · 380ms" copy style.
    expect(data[1]).toMatchObject({
      type: 'query',
      title: 'Ran query on db.block',
      detail: '142 rows · 380ms',
      ref_id: 'q-1'
    });
    expect(data[2]).toMatchObject({
      type: 'chart',
      title: 'Created chart "Volume by hour"',
      detail: 'from AI Agent session',
      ref_id: 'c-1'
    });
    expect(data[0]).toMatchObject({
      type: 'dashboard',
      title: 'Updated dashboard "TPS Distribution"',
      detail: 'Dashboard updated',
      ref_id: 'd-1'
    });
  });

  test('caps the merged stream at 8 items', async () => {
    for (let i = 1; i <= 6; i++) {
      await seedChart({
        id: `c-${i}`,
        orgId: 'org-1',
        projectId: 'p-1',
        title: `Chart ${i}`,
        createdBy: 'u-owner',
        createdAt: `2026-08-0${i}T00:00:00.000Z`
      });
    }
    for (let i = 1; i <= 6; i++) {
      await seedDashboard({
        id: `d-${i}`,
        orgId: 'org-1',
        projectId: 'p-1',
        title: `Dashboard ${i}`,
        userId: 'u-owner',
        createdAt: '2026-08-01T00:00:00.000Z',
        updatedAt: `2026-08-0${i + 1}T00:00:00.000Z`
      });
    }

    const res = await handleHomeActivity(env, makeIdentity({ sub: 'u-owner' }));
    const data = (await res.json()).data as ActivityData[];
    expect(data).toHaveLength(8);
  });

  test('excludes failed queries', async () => {
    await seedQuery({
      id: 'q-ok',
      orgId: 'org-1',
      projectId: 'p-1',
      sqlText: 'SELECT ok',
      executedBy: 'u-owner',
      status: 'success',
      createdAt: '2026-08-01T00:00:00.000Z'
    });
    await seedQuery({
      id: 'q-failed',
      orgId: 'org-1',
      projectId: 'p-1',
      sqlText: 'SELECT fail',
      executedBy: 'u-owner',
      status: 'failed',
      createdAt: '2026-08-02T00:00:00.000Z'
    });

    const res = await handleHomeActivity(env, makeIdentity({ sub: 'u-owner' }));
    const data = (await res.json()).data as ActivityData[];
    expect(data.map((item) => item.ref_id)).toEqual(['q-ok']);
  });

  test('excludes rows from other orgs but ignores legacy project_id', async () => {
    await seedChart({
      id: 'c-visible',
      orgId: 'org-1',
      projectId: 'p-1',
      title: 'Visible',
      createdBy: 'u-owner',
      createdAt: '2026-08-01T00:00:00.000Z'
    });
    await seedChart({
      id: 'c-legacy',
      orgId: 'org-1',
      projectId: 'p-legacy',
      title: 'Legacy project chart',
      createdBy: 'u-owner',
      createdAt: '2026-08-02T00:00:00.000Z'
    });
    await seedDashboard({
      id: 'd-other-org',
      orgId: 'org-other',
      projectId: 'p-other',
      title: 'Other org',
      userId: 'u-other',
      createdAt: '2026-08-03T00:00:00.000Z',
      updatedAt: '2026-08-03T00:00:00.000Z'
    });
    const res = await handleHomeActivity(env, makeIdentity({ sub: 'u-owner' }));
    const data = (await res.json()).data as ActivityData[];
    expect(data.map((item) => item.ref_id)).toEqual(['c-legacy', 'c-visible']);
  });

  test('returns an empty stream when the org has no activity', async () => {
    const res = await handleHomeActivity(env, makeIdentity({ sub: 'u-owner', orgId: 'org-2', organizationId: 'org-2' }));
    expect(res.status).toBe(200);
    const data = (await res.json()).data as ActivityData[];
    expect(data).toEqual([]);
  });
});
