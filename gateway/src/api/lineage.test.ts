// Integration tests for the lineage graph API — Batch D.
//
// Covers the five regression cases from the task spec (§3):
//   3.1 model centre, direction=both, depth=2 boundary
//   3.2 depth=4 full five-type chain (table -> model -> metric -> chart -> dashboard)
//   3.3 permission stop-at-invisible-model (no traversal past a node the actor cannot see)
//   3.4 direct render_chart table -> chart edge (charts.query_id -> queries.table_refs_json)
//   3.5 base_table given as a SQL expression (reuses tableReferences() from src/assets.ts)
//
// Plus a centre-authorization case (a resource the actor cannot see 404s,
// so the endpoint can't be used to probe existence).
//
// All edges are computed from existing columns — no lineage table exists, so
// the harness populates the *real* semantic_models / metrics / charts / queries
// / dashboards rows and lets the endpoint derive the graph.

import { Database } from 'bun:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { handleLineage } from './lineage';
import type { Env, Identity } from '../types';

const MIGRATIONS_DIR = join(import.meta.dir, '..', '..', 'migrations');

// ---------------------------------------------------------------------------
// D1-shaped in-memory harness (same shape as metrics.test.ts). The lineage
// endpoint only reads from DB (never executes a query against ClickHouse), so
// no connector mock is needed.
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

beforeEach(() => {
  sqlite = new Database(':memory:');
  applyMigrations(sqlite);
  env = { DB: buildD1(sqlite) } as Env;
});

afterEach(() => {
  sqlite.close();
});

// ---------------------------------------------------------------------------
// Seed helpers
// ---------------------------------------------------------------------------

const now = () => new Date().toISOString();

function insert(sql: string, ...args: unknown[]): void {
  env.DB.prepare(sql).bind(...args).run();
}

function seedProject(_orgId: string, _projectId: string, _createdBy: string): void {
  // No-op: `projects` table dropped by migrations/0055_workspace_flattening.sql.
}

function seedMember(_projectId: string, _userId: string, _role: 'admin' | 'member' | 'viewer' = 'member'): void {
  // No-op: `project_members` table dropped by migrations/0055_workspace_flattening.sql.
}

function seedDataConnection(id: string, orgId: string, _projectId: string | null, scope: string, createdBy: string): void {
  insert(
    'INSERT INTO data_connections (id, org_id, name, db_type, config_json, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    id,
    orgId,
    'DB',
    'clickhouse',
    '{}',
    createdBy,
    now(),
    now()
  );
  insert(
    `INSERT INTO resource_permissions
       (id, resource_type, resource_id, org_id, owner_user_id, scope, shared_with_users, created_at, updated_at)
     VALUES (?, 'data_source', ?, ?, ?, ?, '[]', ?, ?)`,
    `rp-${id}`,
    id,
    orgId,
    createdBy,
    scope,
    now(),
    now()
  );
}

function seedModelRow(opts: { id: string; name: string; baseTable: string; dataConnectionId: string; createdBy: string; orgId?: string }): void {
  insert(
    `INSERT INTO semantic_models (id, org_id, data_connection_id, name, base_table, dimensions_json, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, '[]', ?, ?, ?)`,
    opts.id,
    opts.orgId ?? 'org-1',
    opts.dataConnectionId,
    opts.name,
    opts.baseTable,
    opts.createdBy,
    now(),
    now()
  );
}

function seedMetricRow(opts: { id: string; name: string; modelId: string; createdBy: string; orgId?: string }): void {
  insert(
    `INSERT INTO metrics (id, org_id, model_id, name, aggregation, expression, filters_json, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'count', NULL, '[]', ?, ?, ?)`,
    opts.id,
    opts.orgId ?? 'org-1',
    opts.modelId,
    opts.name,
    opts.createdBy,
    now(),
    now()
  );
}

function seedQueryRow(opts: { id: string; tableRefs: string[]; orgId?: string; executedBy?: string }): void {
  insert(
    `INSERT INTO queries (id, org_id, sql_text, params_json, source, session_id, executed_by, database_name, table_refs_json, status, created_at, finished_at)
     VALUES (?, ?, 'SELECT 1', NULL, 'data_explorer', NULL, ?, NULL, ?, 'success', ?, ?)`,
    opts.id,
    opts.orgId ?? 'org-1',
    opts.executedBy ?? 'u-owner',
    JSON.stringify(opts.tableRefs),
    now(),
    now()
  );
}

function seedChartRow(opts: {
  id: string;
  title: string;
  createdBy: string;
  metricRefs?: { metricId: string } | null;
  queryId?: string | null;
  source?: 'ai_agent_session' | 'dashboard_manual' | 'metric';
  orgId?: string;
}): void {
  insert(
    `INSERT INTO charts (id, org_id, query_id, chart_type, config_json, title, source, created_by, created_at, metric_refs_json)
     VALUES (?, ?, ?, 'bar', '{}', ?, ?, ?, ?, ?)`,
    opts.id,
    opts.orgId ?? 'org-1',
    opts.queryId ?? null,
    opts.title,
    opts.source ?? (opts.metricRefs ? 'metric' : 'dashboard_manual'),
    opts.createdBy,
    now(),
    opts.metricRefs ? JSON.stringify(opts.metricRefs) : null
  );
}

function seedDashboardRow(opts: { id: string; title: string; userId: string; orgId?: string }): void {
  insert(
    `INSERT INTO dashboards (id, org_id, user_id, title, is_public, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)`,
    opts.id,
    opts.orgId ?? 'org-1',
    opts.userId,
    opts.title,
    now(),
    now()
  );
}

function seedDashboardChartAsset(dashboardId: string, chartId: string): void {
  insert(
    'INSERT INTO dashboard_chart_assets (dashboard_id, chart_id, position, created_at) VALUES (?, ?, 0, ?)',
    dashboardId,
    chartId,
    now()
  );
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

function lineageUrl(params: Record<string, string>): URL {
  const url = new URL('https://gateway/api/lineage');
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return url;
}

async function callLineage(params: Record<string, string>, identity: Identity = makeIdentity()): Promise<{ status: number; body: any }> {
  // handleLineage's signature is (env, ctx, request, url) -- the
  // request param was added in 7092d37 (mfa-enforcement) so the server-
  // side MFA guard could inspect the original HTTP request. The lineage
  // tests predate that change; this wrapper keeps every existing test
  // site's single-line call shape stable.
  const url = lineageUrl(params);
  const res = await handleLineage(env, identity, new Request(url), url);
  return { status: res.status, body: await res.json() };
}

const nodeIds = (body: any): string[] => body.data.nodes.map((n: any) => n.id);
const edgeIds = (body: any): string[] => body.data.edges.map((e: any) => e.id);

// ---------------------------------------------------------------------------
// Shared fixtures: a project + visible connection so tables/models are visible.
// ---------------------------------------------------------------------------

function seedOrg(): void {
  seedProject('org-1', 'p-1', 'u-owner');
  seedMember('p-1', 'u-owner', 'member');
  // Batch 5 retired the `project` scope tier (docs/chainlake-permission-model.md
  // §3.1/§7). We seed dc-1 as personal-scope owned by u-owner so:
  //   - the default actor (u-owner) sees it via the personal-scope owner rule,
  //   - u-stranger (in org-1 but not the owner) does NOT see it via the
  //     personal-scope rule -- which is the exact "no visible data
  //     connection" state the centre-authorization "table 404s" test asserts.
  // The pre-Batch-5 version of this seed used `scope: 'project'` and relied
  // on canView's "project scope only visible to project members" rule to
  // hide dc-1 from non-members; that rule is gone.
  seedDataConnection('dc-1', 'org-1', 'p-1', 'personal', 'u-owner');
}

// ---------------------------------------------------------------------------
// 3.1 — model centre, direction=both, depth=2 boundary
// ---------------------------------------------------------------------------

describe('3.1 model centre, both, depth=2 (boundary)', () => {
  beforeEach(() => {
    seedOrg();
    // model(m-1) -> metric(met-1) -> chart(c-1) -> dashboard(d-1); model reads table T.
    seedModelRow({ id: 'm-1', name: 'Orders', baseTable: 'default.analytics.orders', dataConnectionId: 'dc-1', createdBy: 'u-owner' });
    seedMetricRow({ id: 'met-1', name: 'Revenue', modelId: 'm-1', createdBy: 'u-owner' });
    seedChartRow({ id: 'c-1', title: 'Revenue chart', createdBy: 'u-owner', metricRefs: { metricId: 'met-1' } });
    seedDashboardRow({ id: 'd-1', title: 'Ops', userId: 'u-owner' });
    seedDashboardChartAsset('d-1', 'c-1');
  });

  test('includes table/metric/chart but not the downstream dashboard, and flags chart as boundary', async () => {
    const { status, body } = await callLineage({ resourceType: 'model', resourceId: 'm-1', direction: 'both', depth: '2' });
    expect(status).toBe(200);
    const ids = nodeIds(body);
    expect(ids).toContain('model:m-1');
    expect(ids).toContain('table:default.analytics.orders');
    expect(ids).toContain('metric:met-1');
    expect(ids).toContain('chart:c-1');
    // Dashboard sits at hop 3 — beyond depth=2 — so it is excluded.
    expect(ids).not.toContain('dashboard:d-1');

    const edges = edgeIds(body);
    expect(edges).toContain('table:default.analytics.orders->model:m-1');
    expect(edges).toContain('model:m-1->metric:met-1');
    expect(edges).toContain('metric:met-1->chart:c-1');

    const chart = body.data.nodes.find((n: any) => n.id === 'chart:c-1');
    expect(chart.isCenter).toBe(false);
    // chart has a visible downstream dashboard it could not expand to -> boundary.
    expect(chart.isBoundary).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 3.2 — depth=4 full five-type chain from a table
// ---------------------------------------------------------------------------

describe('3.2 table centre, downstream, depth=4 (five-type chain)', () => {
  beforeEach(() => {
    seedOrg();
    seedModelRow({ id: 'm-1', name: 'Orders', baseTable: 'default.analytics.orders', dataConnectionId: 'dc-1', createdBy: 'u-owner' });
    seedMetricRow({ id: 'met-1', name: 'Revenue', modelId: 'm-1', createdBy: 'u-owner' });
    seedChartRow({ id: 'c-1', title: 'Revenue chart', createdBy: 'u-owner', metricRefs: { metricId: 'met-1' } });
    seedDashboardRow({ id: 'd-1', title: 'Ops', userId: 'u-owner' });
    seedDashboardChartAsset('d-1', 'c-1');
  });

  test('reaches all five resource types at depth=4', async () => {
    const { status, body } = await callLineage({ resourceType: 'table', resourceId: 'default.analytics.orders', direction: 'downstream', depth: '4' });
    expect(status).toBe(200);
    const ids = nodeIds(body);
    expect(new Set(ids)).toEqual(
      new Set([
        'table:default.analytics.orders',
        'model:m-1',
        'metric:met-1',
        'chart:c-1',
        'dashboard:d-1'
      ])
    );
    // The end-of-line dashboard reveals nothing further.
    const dashboard = body.data.nodes.find((n: any) => n.id === 'dashboard:d-1');
    expect(dashboard.isBoundary).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 3.3 — permission stop-at-invisible-model
// ---------------------------------------------------------------------------

describe('3.3 chart centre upstream with an invisible owner model', () => {
  beforeEach(() => {
    seedOrg();
    // Model owned by someone else, personal scope -> invisible to u-owner.
    seedModelRow({ id: 'm-hidden', name: 'Hidden', baseTable: 'default.analytics.orders', dataConnectionId: 'dc-1', createdBy: 'u-other', orgId: 'org-1' });
    seedMetricRow({ id: 'met-hidden', name: 'Hidden metric', modelId: 'm-hidden', createdBy: 'u-other', orgId: 'org-1' });
    // Chart is owned by u-owner and references the hidden metric.
    seedChartRow({ id: 'c-1', title: 'My chart', createdBy: 'u-owner', metricRefs: { metricId: 'met-hidden' } });
  });

  test('drops the metric and the hidden model, traversing nothing past the invisible node', async () => {
    const { status, body } = await callLineage({ resourceType: 'chart', resourceId: 'c-1', direction: 'upstream' });
    expect(status).toBe(200);
    const ids = nodeIds(body);
    // Only the chart the actor owns is returned.
    expect(ids).toEqual(['chart:c-1']);
    expect(ids).not.toContain('metric:met-hidden');
    expect(ids).not.toContain('model:m-hidden');
    expect(ids).not.toContain('table:default.analytics.orders');
  });
});

// ---------------------------------------------------------------------------
// 3.4 — direct render_chart table -> chart edge
// ---------------------------------------------------------------------------

describe('3.4 direct table -> chart edge (charts.query_id -> queries.table_refs_json)', () => {
  beforeEach(() => {
    seedOrg();
    // A render_chart-style chart: no metric_refs, just a query that reads the table.
    seedQueryRow({ id: 'q-1', tableRefs: ['default.analytics.orders'] });
    seedChartRow({ id: 'c-1', title: 'Raw chart', createdBy: 'u-owner', queryId: 'q-1', metricRefs: null, source: 'dashboard_manual' });
  });

  test('links the table straight to the chart without inventing a model/metric', async () => {
    const { status, body } = await callLineage({ resourceType: 'table', resourceId: 'default.analytics.orders', direction: 'downstream' });
    expect(status).toBe(200);
    const ids = nodeIds(body);
    expect(ids).toContain('table:default.analytics.orders');
    expect(ids).toContain('chart:c-1');
    expect(ids).not.toContain('model:m-1');
    expect(ids).not.toContain('metric:met-1');
    expect(edgeIds(body)).toContain('table:default.analytics.orders->chart:c-1');
  });
});

// ---------------------------------------------------------------------------
// 3.5 — base_table given as a SQL expression
// ---------------------------------------------------------------------------

describe('3.5 model base_table as a SQL expression', () => {
  beforeEach(() => {
    seedOrg();
    // base_table is a read-only SELECT over analytics.orders. tableReferences()
    // must recover the physical table ref.
    seedModelRow({
      id: 'm-1',
      name: 'Derived',
      baseTable: "SELECT chain, amount FROM analytics.orders WHERE status = 'completed'",
      dataConnectionId: 'dc-1',
      createdBy: 'u-owner'
    });
  });

  test('resolves the upstream table from the SQL expression', async () => {
    const { status, body } = await callLineage({ resourceType: 'model', resourceId: 'm-1', direction: 'upstream', depth: '1' });
    expect(status).toBe(200);
    const ids = nodeIds(body);
    expect(ids).toContain('model:m-1');
    expect(ids).toContain('table:analytics.orders');
    expect(edgeIds(body)).toContain('table:analytics.orders->model:m-1');
  });
});

// ---------------------------------------------------------------------------
// Centre authorization — a resource the actor cannot see 404s (no existence probe)
// ---------------------------------------------------------------------------

describe('centre authorization', () => {
  beforeEach(() => seedOrg());

  test('a chart owned by someone else is not disclosed (404)', async () => {
    seedChartRow({ id: 'c-other', title: 'Not mine', createdBy: 'u-other', metricRefs: null, queryId: null, source: 'dashboard_manual', orgId: 'org-1' });
    const { status } = await callLineage({ resourceType: 'chart', resourceId: 'c-other' });
    expect(status).toBe(404);
  });

  test('an unknown table ref is acknowledged (single-node subgraph) when the actor has a visible connection', async () => {
    // The table reference is caller-supplied, so acknowledging it leaks nothing;
    // the documented fallback treats it as visible whenever the actor can see at
    // least one data_connection. No model/query references it, so no edges.
    const { status, body } = await callLineage({ resourceType: 'table', resourceId: 'no_such_db.no_such_table' });
    expect(status).toBe(200);
    expect(nodeIds(body)).toEqual(['table:no_such_db.no_such_table']);
    expect(edgeIds(body)).toEqual([]);
  });

  test('a table 404s when the actor has no visible data connection', async () => {
    // u-stranger is in org-1 but dc-1 is personal to u-owner, so it is
    // invisible to them and there is no platform connection either ->
    // no visible connection -> an unknown table cannot be acknowledged.
    const stranger = makeIdentity({ sub: 'u-stranger' });
    const { status } = await callLineage({ resourceType: 'table', resourceId: 'no_such_db.no_such_table' }, stranger);
    expect(status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// Unified catalog: dataset + volume centres (current-version lineage only)
// ---------------------------------------------------------------------------

function seedDatasetRow(opts: { id: string; name: string; currentVersionId: string | null; orgId?: string }): void {
  insert(
    `INSERT INTO workspace_datasets (id, org_id, name, description, current_version_id, status, created_by, created_at, updated_at)
     VALUES (?, ?, ?, NULL, ?, 'ready', 'u-owner', ?, ?)`,
    opts.id,
    opts.orgId ?? 'org-1',
    opts.name,
    opts.currentVersionId,
    now(),
    now()
  );
  insert(
    `INSERT INTO resource_permissions
       (id, resource_type, resource_id, org_id, owner_user_id, scope, shared_with_users, created_at, updated_at)
     VALUES (?, 'dataset', ?, ?, 'u-owner', 'org', '[]', ?, ?)`,
    `rp-${opts.id}`,
    opts.id,
    opts.orgId ?? 'org-1',
    now(),
    now()
  );
}

function seedDatasetVersion(opts: { id: string; datasetId: string; versionNumber: number; sourceRefs: unknown; orgId?: string }): void {
  insert(
    `INSERT INTO workspace_dataset_versions
       (id, dataset_id, org_id, version_number, storage_key, transform_sql, source_refs_json, schema_json, row_count, size_bytes, sha256, status, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, 'SELECT 1', ?, '[]', 0, 0, '', 'ready', 'u-owner', ?)`,
    opts.id,
    opts.datasetId,
    opts.orgId ?? 'org-1',
    opts.versionNumber,
    `derived/w/datasets/${opts.datasetId}/versions/${opts.id}/data.parquet`,
    JSON.stringify(opts.sourceRefs),
    now(),
  );
}

function seedUploadRow(opts: { id: string; name: string; tableSlug?: string | null; orgId?: string; owner?: string }): void {
  insert(
    `INSERT INTO agent_uploads (id, org_id, user_id, name, mime, size_bytes, storage_key, kind, status, expires_at, created_at, source, is_ephemeral, table_slug)
     VALUES (?, ?, ?, ?, 'text/csv', 12, ?, 'table', 'ready', '9999-12-31T00:00:00.000Z', ?, 'api', 0, ?)`,
    opts.id,
    opts.orgId ?? 'org-1',
    opts.owner ?? 'u-owner',
    opts.name,
    `uploads/${opts.orgId ?? 'org-1'}/${opts.name}`,
    now(),
    opts.tableSlug ?? null
  );
}

describe('dataset centre (current version lineage)', () => {
  beforeEach(() => {
    seedOrg();
    // up-1 (volume) -> ds-rev v1 -> m-ds (model on ds_dsrev_v1).
    seedUploadRow({ id: 'up-1', name: 'orders.csv', tableSlug: 'orders' });
    seedDatasetRow({ id: 'ds-rev', name: 'Revenue', currentVersionId: 'v-1' });
    seedDatasetVersion({
      id: 'v-1',
      datasetId: 'ds-rev',
      versionNumber: 1,
      sourceRefs: [{ id: 'orders', kind: 'upload', fileId: 'up-1' }]
    });
    seedModelRow({ id: 'm-ds', name: 'Rev model', baseTable: 'ds_dsrev_v1', dataConnectionId: 'dc-1', createdBy: 'u-owner' });
  });

  test('upstream resolves the source upload, downstream the consuming model', async () => {
    const { status, body } = await callLineage({ resourceType: 'dataset', resourceId: 'ds-rev', direction: 'both', depth: '1' });
    expect(status).toBe(200);
    expect(nodeIds(body).sort()).toEqual(['dataset:ds-rev', 'model:m-ds', 'volume:up-1'].sort());
    expect(edgeIds(body).sort()).toEqual(['volume:up-1->dataset:ds-rev', 'dataset:ds-rev->model:m-ds'].sort());
  });

  test('a dataset in another workspace 404s', async () => {
    seedDatasetRow({ id: 'ds-evil', name: 'Evil', currentVersionId: null, orgId: 'org-2' });
    const { status } = await callLineage({ resourceType: 'dataset', resourceId: 'ds-evil' });
    expect(status).toBe(404);
  });
});

describe('volume centre (raw file lineage)', () => {
  beforeEach(() => {
    seedOrg();
    seedUploadRow({ id: 'up-1', name: 'orders.csv', tableSlug: 'orders' });
    seedDatasetRow({ id: 'ds-rev', name: 'Revenue', currentVersionId: 'v-1' });
    seedDatasetVersion({
      id: 'v-1',
      datasetId: 'ds-rev',
      versionNumber: 1,
      sourceRefs: [{ id: 'orders', kind: 'upload', fileId: 'up-1' }]
    });
    seedModelRow({ id: 'm-slug', name: 'Slug model', baseTable: 'orders', dataConnectionId: 'dc-1', createdBy: 'u-owner' });
  });

  test('downstream resolves the consuming dataset and model, upstream is empty', async () => {
    const { status, body } = await callLineage({ resourceType: 'volume', resourceId: 'up-1', direction: 'both', depth: '1' });
    expect(status).toBe(200);
    expect(nodeIds(body).sort()).toEqual(['volume:up-1', 'dataset:ds-rev', 'model:m-slug'].sort());
  });

  test("another user's file 404s", async () => {
    seedUploadRow({ id: 'up-other', name: 'secret.csv', owner: 'u-other' });
    const { status } = await callLineage({ resourceType: 'volume', resourceId: 'up-other' });
    expect(status).toBe(404);
  });
});
