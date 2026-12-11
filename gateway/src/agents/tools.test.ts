// Integration tests for the semantic-layer tools (Model / Metric / dashboard
// writers). These tests drive the agent-tool entry points (runAgentTool)
// directly so the test asserts the contract the agent actually sees — args,
// result shape, and the per-tool audit / pattern hooks. Rendering is unified
// in render_dashboard (chart sections with { query }) — see 'unified
// render_dashboard (Phase 1)' below.
//
// Coverage mirrors the §5 acceptance criteria:
//   - Three same-shape queries push the (table, aggregation, expression)
//     counter past the threshold and surface a non-null `metricPatternHint`.
//   - define_model + define_metric return an `announcement` so the model has
//     a copy-paste line for the user-visible reply.
//   - update_dashboard_filter with a query_id-backed chart returns
//     `skipped` + a `caveat` so the model can tell the user honestly which
//     charts did not move with the filter.
//   - The model/metric/filter writers carry `category: 'substantive'` so
//     they share the existing budget loop without introducing a new
//     category; render_dashboard is `navigation` (server-executed sections,
//     per-call query cap).

import { Database } from 'bun:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';

import {
  metricPatternTracker,
  __resetMetricPatternTrackerForTesting
} from './metric-pattern-tracker';
import { handleModels } from '../api/semantic-models';
import { handleMetrics, handleMetric, ensureMetricModelDependencyRegistered } from '../api/metrics';
import { __setDatasetFetchForTests, __setDatasetS3ClientForTests } from '../api/datasets';
import {
  __resetPromotionRequestGuardsForTesting as _resetGuards,
  upsertResourcePermission
} from '../permissions';
import { datasetVersionStorageKey } from '../lib/workspace-dataset-keys';
import type { Env, Identity } from '../types';

const MIGRATIONS_DIR = join(import.meta.dir, '..', '..', 'migrations');

// Mock the connector's query execution so the metric engine can complete
// without a real ClickHouse. getDefaultConnection stays real — it reads
// data_connections from the in-memory D1 the test seeds.
//
// The connector module is imported through a query-busted specifier and the
// plain specifier is re-registered to that real implementation (same pattern
// as metrics.param-binding.e2e.test.ts): other suites replace the connector
// module process-globally, and importing through a query-busted specifier is
// the only way to get an un-mocked instance. `./tools` is imported AFTER the
// re-registration so `runAgentTool` binds this real implementation rather than
// whatever mock a previous test file left registered.
const queryConnectorSpy = mock((_env: unknown, _conn: unknown, _sql: string, _params?: unknown) =>
  Promise.resolve({
    data: [{ metric_value: 100, chain: 'eth' }],
    meta: [
      { name: 'chain', type: 'String' },
      { name: 'metric_value', type: 'UInt64' }
    ],
    rows: 1,
    stats: {}
  })
);
const realConnector = await import('../connectors/connector.ts?tools-real');
mock.module('../connectors/connector', () => ({
  ...realConnector,
  queryConnector: queryConnectorSpy
}));
const { runAgentTool, createAgentTools } = await import('./tools');

function buildD1(sqlite: Database) {
  function prepare(sql: string) {
    function makeBound(args: unknown[]) {
      return {
        async first<T>(): Promise<T | null> {
          const row = sqlite.prepare(sql).get(...(args as never[]));
          return (row ?? null) as T | null;
        },
        async all<T>(): Promise<{ results: T[] }> {
          const rows = sqlite.prepare(sql).all(...(args as never[]));
          return { results: rows as T[] };
        },
        async run(): Promise<{ meta: { changes: number } }> {
          const result = sqlite.prepare(sql).run(...(args as never[]));
          return { meta: { changes: result.changes } };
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
      // Execute each bound statement in order so `env.DB.batch([...])` (used
      // by the dashboard compose path) actually persists rows in the mock.
      const results: unknown[] = [];
      for (const stmt of statements as Array<{ run: () => Promise<unknown> }>) {
        results.push(await stmt.run());
      }
      return results;
    },
    prepare
  } as unknown as D1Database;
}

function applyMigrations(sqlite: Database): void {
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith('.sql'))
    .sort();
  for (const file of files) {
    const sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf-8');
    sqlite.transaction(() => sqlite.exec(sql))();
  }
}

let sqlite: Database;
let env: Env;

beforeEach(async () => {
  sqlite = new Database(':memory:');
  applyMigrations(sqlite);
  env = { DB: buildD1(sqlite) } as Env;
  _resetGuards();
  ensureMetricModelDependencyRegistered();
  queryConnectorSpy.mockClear();
  __resetMetricPatternTrackerForTesting();
});

afterEach(() => {
  _resetGuards();
  __setDatasetFetchForTests(undefined);
  __setDatasetS3ClientForTests(undefined);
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

async function seedProject(_opts: {
  orgId: string;
  projectId: string;
  createdBy: string;
}): Promise<void> {
  return;
}

async function seedMember(_opts: {
  projectId: string;
  userId: string;
  role: 'admin' | 'member' | 'viewer';
}): Promise<void> {
  return;
}

async function seedDataConnection(opts: {
  id: string;
  orgId: string;
  scope: 'personal' | 'org' | 'platform';
  createdBy: string;
  dbType?: string;
  name?: string;
  configJson?: string;
}): Promise<void> {
  const now = new Date().toISOString();
  await env.DB.prepare(
    'INSERT INTO data_connections (id, org_id, name, db_type, config_json, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  )
    .bind(
      opts.id,
      opts.orgId,
      opts.name ?? 'DB',
      opts.dbType ?? 'clickhouse',
      opts.configJson ?? '{}',
      opts.createdBy,
      now,
      now
    )
    .run();
  await upsertResourcePermission(env, {
    resourceType: 'data_source',
    resourceId: opts.id,
    orgId: opts.orgId,
    ownerUserId: opts.createdBy,
    scope: opts.scope
  });
}

async function seedDashboard(opts: { id: string; orgId: string; userId: string }): Promise<void> {
  const now = new Date().toISOString();
  await env.DB.prepare(
    'INSERT INTO dashboards (id, org_id, user_id, title, is_public, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)'
  )
    .bind(opts.id, opts.orgId, opts.userId, 'Sales dashboard', now, now)
    .run();
  await upsertResourcePermission(env, {
    resourceType: 'dashboard',
    resourceId: opts.id,
    orgId: opts.orgId,
    ownerUserId: opts.userId,
    scope: 'personal'
  });
}

async function seedDashboardWith(opts: {
  id: string;
  orgId: string;
  userId: string;
  title: string;
  scope?: 'personal' | 'org';
  sharedWithUsers?: string[];
}): Promise<void> {
  const now = new Date().toISOString();
  await env.DB.prepare(
    'INSERT INTO dashboards (id, org_id, user_id, title, is_public, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)'
  )
    .bind(opts.id, opts.orgId, opts.userId, opts.title, now, now)
    .run();
  await upsertResourcePermission(env, {
    resourceType: 'dashboard',
    resourceId: opts.id,
    orgId: opts.orgId,
    ownerUserId: opts.userId,
    scope: opts.scope ?? 'personal',
    sharedWithUsers: opts.sharedWithUsers ?? []
  });
}

async function seedModel(
  overrides: { owner?: string; name?: string } = {}
): Promise<{ modelId: string }> {
  const res = await handleModels(
    env,
    makeIdentity({ sub: overrides.owner ?? 'u-owner' }),
    new Request('https://gateway/api/models', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: overrides.name ?? 'Orders Model',
        baseTable: 'default.analytics.orders',
        dataConnectionId: 'dc-1',
        dimensions: [
          { name: 'chain', column: 'chain' },
          { name: 'status', column: 'status' },
          { name: 'amount', column: 'amount' }
        ]
      })
    }),
    new URL('https://gateway/api/models')
  );
  const data = (await res.json()).data as { id: string };
  return { modelId: data.id };
}

async function seedMetric(overrides: {
  modelId: string;
  name?: string;
}): Promise<{ metricId: string }> {
  const res = await handleMetrics(
    env,
    makeIdentity(),
    new Request('https://gateway/api/metrics', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: overrides.name ?? 'Revenue',
        modelId: overrides.modelId,
        aggregation: 'sum',
        expression: 'amount'
      })
    }),
    new URL('https://gateway/api/metrics')
  );
  const data = (await res.json()).data as { id: string };
  return { metricId: data.id };
}

// ---------------------------------------------------------------------------
// Shared test fixtures
// ---------------------------------------------------------------------------

const BASE_FIXTURES = async () => {
  await seedProject({ orgId: 'org-1', createdBy: 'u-owner' });
  await seedMember({ userId: 'u-owner', role: 'member' });
  await seedDataConnection({ id: 'dc-1', orgId: 'org-1', scope: 'org', createdBy: 'u-owner' });
};

async function seedPrepUpload(opts: {
  id: string;
  owner?: string;
  orgId?: string;
  ephemeral?: number;
  mime?: string;
  schemaJson?: string | null;
}): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO agent_uploads
       (id, org_id, user_id, name, mime, size_bytes, storage_key, table_slug, kind, status, schema_json, expires_at, created_at, source, is_ephemeral)
     VALUES (?, ?, ?, ?, ?, 12, ?, ?, 'table', 'ready', ?, '9999-12-31T00:00:00.000Z', ?, 'knowledge_page', ?)`
  )
    .bind(
      opts.id,
      opts.orgId ?? 'org-1',
      opts.owner ?? 'u-owner',
      `${opts.id}.csv`,
      opts.mime ?? 'text/csv',
      `uploads/${opts.id}.csv`,
      opts.id,
      opts.schemaJson ?? null,
      new Date().toISOString(),
      opts.ephemeral ?? 0
    )
    .run();
}

async function seedPrepDataset(opts: {
  id: string;
  versionId: string;
  orgId?: string;
  name?: string;
}): Promise<void> {
  const orgId = opts.orgId ?? 'org-1';
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO workspace_datasets (id, org_id, name, description, current_version_id, status, created_by, created_at, updated_at)
     VALUES (?, ?, ?, NULL, ?, 'ready', 'u-owner', ?, ?)`
  )
    .bind(opts.id, orgId, opts.name ?? 'Published orders', opts.versionId, now, now)
    .run();
  await env.DB.prepare(
    `INSERT INTO workspace_dataset_versions
       (id, dataset_id, org_id, version_number, storage_key, transform_sql, source_refs_json, schema_json, row_count, size_bytes, sha256, status, created_by, created_at)
     VALUES (?, ?, ?, 1, ?, 'SELECT 1', '[]', '{"fields":[{"name":"order_id","type":"BIGINT"}]}', 5, 20, '${'a'.repeat(64)}', 'ready', 'u-owner', ?)`
  )
    .bind(
      opts.versionId,
      opts.id,
      orgId,
      `derived/w_${[...new TextEncoder().encode(orgId)].map((byte) => byte.toString(16).padStart(2, '0')).join('')}/datasets/${opts.id}/versions/${opts.versionId}/data.parquet`,
      now
    )
    .run();
  await upsertResourcePermission(env, {
    resourceType: 'dataset',
    resourceId: opts.id,
    orgId,
    ownerUserId: 'u-owner',
    scope: 'org'
  });
}

function setDataPrepConnector(
  handler: (url: URL, init: RequestInit) => unknown | Response
): Array<{ url: URL; init: RequestInit }> {
  const calls: Array<{ url: URL; init: RequestInit }> = [];
  __setDatasetFetchForTests((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const requestInit = init ?? {};
    calls.push({ url, init: requestInit });
    const result = handler(url, requestInit);
    return result instanceof Response ? result : Response.json(result);
  }) as typeof fetch);
  return calls;
}

const prepSources = [{ id: 'orders', kind: 'upload', fileId: 'upload-orders' }];

describe('Agent data preparation tools', () => {
  test('discovery lists only saved caller-owned table uploads and visible workspace versions', async () => {
    await seedPrepUpload({ id: 'upload-orders' });
    await seedPrepUpload({ id: 'upload-ephemeral', ephemeral: 1 });
    await seedPrepUpload({ id: 'upload-other', owner: 'u-other' });
    const datasetId = '123e4567-e89b-42d3-a456-426614174000';
    const versionId = '223e4567-e89b-42d3-a456-426614174000';
    await seedPrepDataset({ id: datasetId, versionId });

    const uploads = (await runAgentTool(
      env,
      makeIdentity(),
      undefined,
      'list_data_prep_sources',
      {}
    )) as {
      uploads: Array<{ fileId: string; sheets: Array<{ sourceRef: Record<string, unknown> }> }>;
      datasets: Array<{
        id: string;
        versions: Array<{ id: string; sourceRef: Record<string, unknown> }>;
      }>;
    };
    expect(uploads.uploads.map((file) => file.fileId)).toEqual(['upload-orders']);
    expect((uploads.uploads[0]?.sheets as Array<{ sourceRef: unknown }>)[0]?.sourceRef).toEqual({
      id: 'upload_1',
      kind: 'upload',
      fileId: 'upload-orders'
    });
    expect(uploads.datasets).toHaveLength(1);
    expect(uploads.datasets[0]?.id).toBe(datasetId);
    expect(uploads.datasets[0]?.versions[0]?.sourceRef).toEqual({
      id: 'dataset_1_v1',
      kind: 'dataset_version',
      datasetId,
      versionId
    });
    expect(JSON.stringify(uploads)).not.toContain('storage_key');
    expect(JSON.stringify(uploads)).not.toContain('uploads/upload-orders.csv');

    const workspaceDatasets = (await runAgentTool(
      env,
      makeIdentity({ sub: 'u-member' }),
      undefined,
      'list_workspace_datasets',
      { limit: 5 }
    )) as { datasets: Array<{ id: string; versions: unknown[] }> };
    expect(workspaceDatasets.datasets.map((dataset) => dataset.id)).toEqual([datasetId]);
    expect(workspaceDatasets.datasets[0]?.versions).toHaveLength(1);
  });

  test('search_catalog finds managed, semantic, and volume assets by name with FQNs', async () => {
    await seedDataConnection({ id: 'dc-1', orgId: 'org-1', scope: 'org', createdBy: 'u-owner' });
    await seedPrepUpload({ id: 'upload-orders' });
    const datasetId = '123e4567-e89b-42d3-a456-426614174000';
    const versionId = '223e4567-e89b-42d3-a456-426614174000';
    await seedPrepDataset({ id: datasetId, versionId, name: 'Published revenue' });
    const { modelId } = await seedModel({ name: 'Orders Model' });
    await seedMetric({ modelId, name: 'Total revenue' });

    const result = (await runAgentTool(env, makeIdentity(), undefined, 'search_catalog', {
      q: 'revenue'
    })) as {
      items: Array<{ fqn: string; kind: string }>;
      truncated: boolean;
    };
    const fqns = result.items.map((item) => item.fqn);
    expect(fqns).toContain('chainlake.datasets.Published revenue');
    expect(fqns).toContain('chainlake.metrics.Total revenue');
    expect(result.truncated).toBe(false);

    const volumes = (await runAgentTool(env, makeIdentity(), undefined, 'search_catalog', {
      q: 'orders',
      kind: 'volume'
    })) as {
      items: Array<{ fqn: string; kind: string }>;
    };
    expect(volumes.items.every((item) => item.kind === 'volume')).toBe(true);
    expect(volumes.items.map((item) => item.fqn)).toContain('volume.upload-orders.csv');
  });

  test('profile accepts a same-workspace dataset version and returns bounded metadata', async () => {
    const datasetId = '123e4567-e89b-42d3-a456-426614174000';
    const versionId = '223e4567-e89b-42d3-a456-426614174000';
    await seedPrepDataset({ id: datasetId, versionId });
    const calls = setDataPrepConnector((url) => ({
      sources: [
        {
          source_id: 'published',
          schema: [{ name: 'order_id', type: 'BIGINT' }],
          row_count: 5,
          null_counts: {},
          preview_rows: Array.from({ length: 20 }, (_, index) => ({ order_id: index })),
          truncated: true,
          warnings: []
        }
      ]
    }));
    const result = await runAgentTool(
      env,
      makeIdentity({ sub: 'u-member' }),
      undefined,
      'profile_data_source',
      {
        sources: [{ id: 'published', kind: 'dataset_version', datasetId, versionId }]
      }
    );
    expect(result.sources).toHaveLength(1);
    expect((result.sources as Array<{ previewRows: unknown[] }>)[0]?.previewRows).toHaveLength(10);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url.pathname).toBe('/data-prep/profile');
    const sent = JSON.parse(String(calls[0]?.init.body)) as {
      inputs: Array<Record<string, unknown>>;
    };
    expect(sent.inputs[0]).toMatchObject({ source_id: 'published', mime: 'application/parquet' });
    expect(sent.inputs[0]).toHaveProperty('key');
    expect(JSON.stringify(result)).not.toContain('storage_key');
  });

  test('profile rejects another member raw upload and foreign dataset before calling Connector', async () => {
    await seedPrepUpload({ id: 'upload-other', owner: 'u-other' });
    const foreignDatasetId = '323e4567-e89b-42d3-a456-426614174000';
    const foreignVersionId = '423e4567-e89b-42d3-a456-426614174000';
    await seedPrepDataset({ id: foreignDatasetId, versionId: foreignVersionId, orgId: 'org-2' });
    const calls = setDataPrepConnector(() => ({ sources: [] }));
    const result = await runAgentTool(env, makeIdentity(), undefined, 'profile_data_source', {
      sources: [{ id: 'orders', kind: 'upload', fileId: 'upload-other' }]
    });
    expect(result.error).toContain('unavailable');
    const foreignResult = await runAgentTool(
      env,
      makeIdentity(),
      undefined,
      'profile_data_source',
      {
        sources: [
          {
            id: 'foreign',
            kind: 'dataset_version',
            datasetId: foreignDatasetId,
            versionId: foreignVersionId
          }
        ]
      }
    );
    expect(foreignResult.error).toContain('unavailable');
    expect(calls).toHaveLength(0);
  });

  test('preview is bounded, read-only, and does not persist source rows or data', async () => {
    await seedPrepUpload({ id: 'upload-orders' });
    const calls = setDataPrepConnector(() => ({
      schema: [{ name: 'order_id', type: 'BIGINT' }],
      rows: Array.from({ length: 40 }, (_, index) => ({ order_id: index })),
      row_count: 40,
      truncated: true,
      warnings: []
    }));
    const result = (await runAgentTool(env, makeIdentity(), undefined, 'preview_data_transform', {
      sources: prepSources,
      sql: 'SELECT * FROM orders'
    })) as { rows: unknown[]; rowCount: number; truncated: boolean; previewOnly: boolean };
    expect(result.rows).toHaveLength(25);
    expect(result.rowCount).toBe(40);
    expect(result.truncated).toBe(true);
    expect(result.previewOnly).toBe(true);
    expect(calls.map((call) => call.url.pathname)).toEqual(['/data-prep/preview']);
    expect(
      await env.DB.prepare('SELECT COUNT(*) AS n FROM workspace_datasets').first<{ n: number }>()
    ).toMatchObject({ n: 0 });
    expect(
      await env.DB.prepare('SELECT COUNT(*) AS n FROM workspace_dataset_runs').first<{
        n: number;
      }>()
    ).toMatchObject({ n: 0 });
  });

  test('publish previews the exact transform before materializing and returns a workspace announcement', async () => {
    await seedPrepUpload({ id: 'upload-orders' });
    const calls = setDataPrepConnector((url) => {
      if (url.pathname.endsWith('/preview'))
        return {
          schema: [{ name: 'order_id', type: 'BIGINT' }],
          rows: [{ order_id: 1 }],
          row_count: 1,
          truncated: false,
          warnings: []
        };
      return {
        schema: [{ name: 'order_id', type: 'BIGINT' }],
        schema_truncated: false,
        row_count: 1,
        byte_size: 32,
        checksum_sha256: 'a'.repeat(64)
      };
    });
    const sql = 'SELECT * FROM orders WHERE order_id > 0';
    const result = (await runAgentTool(env, makeIdentity(), undefined, 'publish_data_transform', {
      name: 'Clean orders',
      description: 'Validated order rows',
      sources: prepSources,
      sql
    })) as {
      datasetId: string;
      versionId: string;
      versionNumber: number;
      schema: unknown[];
      rowCount: number;
      announcement: string;
    };
    expect(calls.map((call) => call.url.pathname)).toEqual([
      '/data-prep/preview',
      '/data-prep/materialize'
    ]);
    for (const call of calls) {
      const sent = JSON.parse(String(call.init.body)) as {
        inputs: unknown[];
        sql: string;
        destination_key?: string;
      };
      expect(sent.sql).toBe(sql);
      expect(sent.inputs).toHaveLength(1);
      if (call.url.pathname.endsWith('/preview'))
        expect(sent).not.toHaveProperty('destination_key');
    }
    expect(result.versionNumber).toBe(1);
    expect(result.rowCount).toBe(1);
    expect(result.schema).toHaveLength(1);
    expect(result.announcement).toContain('workspace members');
    expect(
      await env.DB.prepare('SELECT status FROM workspace_dataset_versions WHERE id = ?')
        .bind(result.versionId)
        .first<{ status: string }>()
    ).toMatchObject({ status: 'ready' });
  });

  test('publish does not materialize or leave a ready dataset when preview fails', async () => {
    await seedPrepUpload({ id: 'upload-orders' });
    const calls = setDataPrepConnector((url) =>
      url.pathname.endsWith('/preview')
        ? new Response(
            JSON.stringify({ success: false, error: { message: 'Invalid transformation SQL.' } }),
            { status: 400 }
          )
        : {
            schema: [],
            schema_truncated: false,
            row_count: 0,
            byte_size: 0,
            checksum_sha256: 'a'.repeat(64)
          }
    );
    const result = await runAgentTool(env, makeIdentity(), undefined, 'publish_data_transform', {
      name: 'Invalid draft',
      sources: prepSources,
      sql: 'SELECT * FROM missing'
    });
    expect(result.error).toContain('temporarily unavailable');
    expect(calls.map((call) => call.url.pathname)).toEqual(['/data-prep/preview']);
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM workspace_datasets WHERE status = 'ready'"
      ).first<{ n: number }>()
    ).toMatchObject({ n: 0 });
  });

  test('publish does not leave a ready version when Connector materialization fails', async () => {
    await seedPrepUpload({ id: 'upload-orders' });
    const calls = setDataPrepConnector((url) =>
      url.pathname.endsWith('/preview')
        ? {
            schema: [{ name: 'order_id', type: 'BIGINT' }],
            rows: [{ order_id: 1 }],
            row_count: 1,
            truncated: false,
            warnings: []
          }
        : new Response(
            JSON.stringify({ detail: 's3://private-bucket/private-key connector failure' }),
            { status: 502 }
          )
    );
    const deleted: unknown[] = [];
    __setDatasetS3ClientForTests({
      async send(command) {
        deleted.push(command);
        return {};
      }
    });
    const result = await runAgentTool(env, makeIdentity(), undefined, 'publish_data_transform', {
      name: 'Connector failure',
      sources: prepSources,
      sql: 'SELECT * FROM orders'
    });
    expect(result.error).toContain('no version was published');
    expect(calls.map((call) => call.url.pathname)).toEqual([
      '/data-prep/preview',
      '/data-prep/materialize'
    ]);
    expect(JSON.stringify(result)).not.toContain('private-key');
    expect(deleted).toHaveLength(1);
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM workspace_dataset_versions WHERE status = 'ready'"
      ).first<{ n: number }>()
    ).toMatchObject({ n: 0 });
  });

  test('purge tool only creates a pending confirmation request and never deletes objects', async () => {
    const datasetId = '123e4567-e89b-42d3-a456-426614174000';
    const versionId = '223e4567-e89b-42d3-a456-426614174000';
    await seedPrepDataset({ id: datasetId, versionId, name: 'Quarterly orders' });
    const s3Commands: unknown[] = [];
    __setDatasetS3ClientForTests({
      async send(command) {
        s3Commands.push(command);
        return {};
      }
    });
    const result = (await runAgentTool(env, makeIdentity(), undefined, 'request_dataset_purge', {
      datasetId,
      versionId
    })) as {
      confirmationId: string;
      expiresAt: string;
      pendingConfirmation: boolean;
      datasetName: string;
      announcement: string;
    };
    expect(result.confirmationId).toBeTruthy();
    expect(result.pendingConfirmation).toBe(true);
    expect(result.datasetName).toBe('Quarterly orders version 1');
    expect(result.announcement).toContain('Console confirmation');
    expect(s3Commands).toHaveLength(0);
    expect(
      await env.DB.prepare('SELECT consumed_at FROM workspace_dataset_purge_requests WHERE id = ?')
        .bind(result.confirmationId)
        .first<{ consumed_at: string | null }>()
    ).toMatchObject({ consumed_at: null });
  });

  test('preview rows are returned to the agent but excluded from tool audit output', async () => {
    await seedPrepUpload({ id: 'upload-orders' });
    setDataPrepConnector(() => ({
      schema: [],
      rows: [{ customer_value: 'private-row-sentinel' }],
      row_count: 1,
      truncated: false,
      warnings: []
    }));
    const tool = createAgentTools(
      env,
      makeIdentity(),
      { onToolStart() {}, onToolComplete() {} },
      { sessionId: 'prep-audit' }
    ).find((candidate) => candidate.name === 'preview_data_transform');
    expect(tool).toBeTruthy();
    const result = await tool!.execute({ sources: prepSources, sql: 'SELECT * FROM orders' });
    expect(JSON.stringify(result)).toContain('private-row-sentinel');
    const auditRow = await env.DB.prepare(
      "SELECT input_params_json AS input, output_summary AS output FROM tool_calls WHERE tool_name = 'preview_data_transform'"
    ).first<{ input: string; output: string }>();
    expect(auditRow?.input).not.toContain('private-row-sentinel');
    expect(auditRow?.input).not.toContain('SELECT * FROM orders');
    expect(auditRow?.output).not.toContain('private-row-sentinel');
  });

  test('data-preparation schemas reject storage paths and credentials', () => {
    const tool = createAgentTools(
      env,
      makeIdentity(),
      { onToolStart() {}, onToolComplete() {} },
      { sessionId: 'strict-input' }
    ).find((candidate) => candidate.name === 'preview_data_transform');
    expect(tool).toBeTruthy();
    const schema = tool!.schema as { safeParse(value: unknown): { success: boolean } };
    expect(
      schema.safeParse({
        sources: [
          {
            id: 'orders',
            kind: 'upload',
            fileId: 'upload-orders',
            bucket: 'private',
            key: 'private-key'
          }
        ],
        sql: 'SELECT * FROM orders'
      }).success
    ).toBe(false);
    expect(
      schema.safeParse({
        sources: prepSources,
        sql: 'SELECT * FROM orders',
        destination_key: 'derived/attacker/file.parquet',
        access_key: 'secret'
      }).success
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// agent tool: create_notebook (Plan 022, batch 1)
// ---------------------------------------------------------------------------

describe('agent tool: create_notebook', () => {
  test('mints a document with title, cells, and sources through the console handler', async () => {
    await seedPrepUpload({ id: 'upload-orders' });
    const result = (await runAgentTool(env, makeIdentity(), undefined, 'create_notebook', {
      title: 'Clean orders pipeline',
      description: 'Agent-generated draft',
      sources: prepSources,
      cells: [
        { kind: 'markdown', content: '# Clean orders' },
        { kind: 'sql', content: 'SELECT * FROM orders' }
      ]
    })) as {
      notebookId: string;
      title: string;
      cellCount: number;
      datasetId: string | null;
      announcement: string;
    };
    expect(result.notebookId).toBeTruthy();
    expect(result.title).toBe('Clean orders pipeline');
    expect(result.cellCount).toBe(2);
    expect(result.datasetId).toBeNull();
    expect(result.announcement).toContain('does NOT execute or publish');
    const row = await env.DB.prepare(
      'SELECT id, org_id, title, dataset_id FROM workspace_notebooks WHERE id = ?'
    )
      .bind(result.notebookId)
      .first<{ id: string; org_id: string; title: string; dataset_id: string | null }>();
    expect(row).toMatchObject({
      id: result.notebookId,
      org_id: 'org-1',
      title: 'Clean orders pipeline',
      dataset_id: null
    });
  });

  test('blank title falls back to the handler default and empty cells are allowed', async () => {
    const result = (await runAgentTool(env, makeIdentity(), undefined, 'create_notebook', {
      title: '   '
    })) as { notebookId: string; title: string; cellCount: number };
    expect(result.notebookId).toBeTruthy();
    expect(result.title).toBe('Untitled pipeline');
    expect(result.cellCount).toBe(0);
  });

  test('rejects an invalid cell kind and persists nothing', async () => {
    const result = await runAgentTool(env, makeIdentity(), undefined, 'create_notebook', {
      title: 'Bad draft',
      cells: [{ kind: 'python', content: 'print(1)' }]
    });
    expect(result.error).toContain('Cell kind must be one of');
    expect(
      await env.DB.prepare('SELECT COUNT(*) AS n FROM workspace_notebooks').first<{ n: number }>()
    ).toMatchObject({ n: 0 });
  });

  test('create_notebook schema rejects storage paths and credentials in sources', () => {
    const tool = createAgentTools(
      env,
      makeIdentity(),
      { onToolStart() {}, onToolComplete() {} },
      { sessionId: 'strict-create' }
    ).find((candidate) => candidate.name === 'create_notebook');
    expect(tool).toBeTruthy();
    const schema = tool!.schema as { safeParse(value: unknown): { success: boolean } };
    expect(
      schema.safeParse({
        title: 'Bad sources',
        sources: [
          {
            id: 'orders',
            kind: 'upload',
            fileId: 'upload-orders',
            bucket: 'private',
            key: 'private-key'
          }
        ]
      }).success
    ).toBe(false);
    expect(
      schema.safeParse({
        title: 'Too many cells',
        cells: Array.from({ length: 51 }, (_, index) => ({
          kind: 'sql',
          content: `SELECT ${index}`
        }))
      }).success
    ).toBe(false);
  });

  test('cell contents are length-capped in the tool audit row', async () => {
    const tool = createAgentTools(
      env,
      makeIdentity(),
      { onToolStart() {}, onToolComplete() {} },
      { sessionId: 'create-audit' }
    ).find((candidate) => candidate.name === 'create_notebook');
    expect(tool).toBeTruthy();
    const sql = 'SELECT secret_col FROM orders';
    await tool!.execute({ title: 'Audit draft', cells: [{ kind: 'sql', content: sql }] });
    const auditRow = await env.DB.prepare(
      "SELECT input_params_json AS input FROM tool_calls WHERE tool_name = 'create_notebook'"
    ).first<{ input: string }>();
    expect(auditRow?.input).toBeTruthy();
    expect(auditRow?.input).not.toContain(sql);
    expect(auditRow?.input).toContain('cellContentLengths');
  });
});

// ---------------------------------------------------------------------------
// agent tool: publish_notebook (Plan 022, batch 2)
// ---------------------------------------------------------------------------

describe('agent tool: publish_notebook', () => {
  function mockHealthyConnector() {
    return setDataPrepConnector((url) => {
      if (url.pathname.endsWith('/preview'))
        return {
          schema: [{ name: 'order_id', type: 'BIGINT' }],
          rows: [{ order_id: 1 }],
          row_count: 1,
          truncated: false,
          warnings: []
        };
      return {
        schema: [{ name: 'order_id', type: 'BIGINT' }],
        schema_truncated: false,
        row_count: 1,
        byte_size: 32,
        checksum_sha256: 'a'.repeat(64)
      };
    });
  }

  async function mintNotebook(cellContents: string[]): Promise<string> {
    const created = (await runAgentTool(env, makeIdentity(), undefined, 'create_notebook', {
      title: 'Orders pipeline',
      sources: prepSources,
      cells: cellContents.map((content, index) => ({
        kind: index === 0 ? 'markdown' : 'sql',
        content
      }))
    })) as { notebookId: string };
    return created.notebookId;
  }

  test('publishes sql cells as a new dataset and links it back to the notebook', async () => {
    await seedPrepUpload({ id: 'upload-orders' });
    const notebookId = await mintNotebook(['# Orders', 'SELECT * FROM orders WHERE order_id > 0']);
    const calls = mockHealthyConnector();
    const result = (await runAgentTool(env, makeIdentity(), undefined, 'publish_notebook', {
      notebookId
    })) as {
      notebookId: string;
      datasetId: string;
      versionId: string;
      versionNumber: number;
      rowCount: number;
      newVersionOnLinkedDataset: boolean;
      announcement: string;
    };
    expect(calls.map((call) => call.url.pathname)).toEqual([
      '/data-prep/preview',
      '/data-prep/materialize'
    ]);
    const sent = JSON.parse(String(calls[0]?.init.body)) as { sql: string };
    expect(sent.sql).toBe('SELECT * FROM orders WHERE order_id > 0');
    expect(result.versionNumber).toBe(1);
    expect(result.rowCount).toBe(1);
    expect(result.newVersionOnLinkedDataset).toBe(false);
    expect(result.announcement).toContain('Orders pipeline');
    const linked = await env.DB.prepare('SELECT dataset_id FROM workspace_notebooks WHERE id = ?')
      .bind(notebookId)
      .first<{ dataset_id: string | null }>();
    expect(linked?.dataset_id).toBe(result.datasetId);
  });

  test('republishing a linked notebook mints a new version on the same dataset', async () => {
    await seedPrepUpload({ id: 'upload-orders' });
    const notebookId = await mintNotebook(['# Orders', 'SELECT * FROM orders']);
    mockHealthyConnector();
    const first = (await runAgentTool(env, makeIdentity(), undefined, 'publish_notebook', {
      notebookId
    })) as { datasetId: string; versionNumber: number };
    const second = (await runAgentTool(env, makeIdentity(), undefined, 'publish_notebook', {
      notebookId
    })) as { datasetId: string; versionNumber: number };
    expect(second.datasetId).toBe(first.datasetId);
    expect(second.versionNumber).toBe(2);
  });

  test('a failing preview publishes nothing and leaves the notebook unlinked', async () => {
    await seedPrepUpload({ id: 'upload-orders' });
    const notebookId = await mintNotebook(['# Orders', 'SELECT * FROM missing']);
    const calls = setDataPrepConnector((url) =>
      url.pathname.endsWith('/preview')
        ? new Response(
            JSON.stringify({ success: false, error: { message: 'Invalid transformation SQL.' } }),
            { status: 400 }
          )
        : {
            schema: [],
            schema_truncated: false,
            row_count: 0,
            byte_size: 0,
            checksum_sha256: 'a'.repeat(64)
          }
    );
    const result = await runAgentTool(env, makeIdentity(), undefined, 'publish_notebook', {
      notebookId
    });
    expect(result.error).toBeTruthy();
    expect(calls.map((call) => call.url.pathname)).toEqual(['/data-prep/preview']);
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM workspace_datasets WHERE status = 'ready'"
      ).first<{ n: number }>()
    ).toMatchObject({ n: 0 });
    expect(
      await env.DB.prepare('SELECT dataset_id FROM workspace_notebooks WHERE id = ?')
        .bind(notebookId)
        .first<{ dataset_id: string | null }>()
    ).toMatchObject({ dataset_id: null });
  });

  test('a notebook with no executable sql cells is refused before any connector call', async () => {
    await seedPrepUpload({ id: 'upload-orders' });
    const notebookId = await mintNotebook(['# Just notes']);
    const calls = mockHealthyConnector();
    const result = await runAgentTool(env, makeIdentity(), undefined, 'publish_notebook', {
      notebookId
    });
    expect(result.error).toContain('no executable SQL cells');
    expect(calls).toHaveLength(0);
    expect(
      await env.DB.prepare('SELECT COUNT(*) AS n FROM workspace_datasets').first<{ n: number }>()
    ).toMatchObject({ n: 0 });
  });

  test('agent publish records server-side lineage on the version', async () => {
    await seedPrepUpload({ id: 'upload-orders' });
    const notebookId = await mintNotebook(['# Orders', 'SELECT * FROM orders']);
    mockHealthyConnector();
    const result = (await runAgentTool(env, makeIdentity(), undefined, 'publish_notebook', {
      notebookId
    })) as {
      datasetId: string;
      versionId: string;
    };
    const version = await env.DB.prepare(
      'SELECT notebook_id, notebook_cell_hashes_json FROM workspace_dataset_versions WHERE id = ?'
    )
      .bind(result.versionId)
      .first<{ notebook_id: string | null; notebook_cell_hashes_json: string }>();
    expect(version?.notebook_id).toBe(notebookId);
    const hashes = JSON.parse(version?.notebook_cell_hashes_json ?? '[]') as unknown[];
    expect(hashes).toHaveLength(1);
    expect(typeof hashes[0]).toBe('string');
  });

  test('a notebook with an external-pinned sql cell is refused before any connector call', async () => {
    await seedPrepUpload({ id: 'upload-orders' });
    // The agent tool schemas are strict() and cannot set connectionId —
    // only the console cell switch can. Seed the document directly.
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO workspace_notebooks (id, org_id, title, description, cells_json, sources_json, dataset_id, created_by, created_at, updated_at)
       VALUES ('nb-ext', 'org-1', 'External pipeline', NULL, ?, ?, NULL, 'user-1', ?, ?)`
    )
      .bind(
        JSON.stringify([
          { id: 'c1', kind: 'sql', content: 'SELECT * FROM orders', connectionId: 'conn-ext' }
        ]),
        JSON.stringify(prepSources),
        now,
        now
      )
      .run();
    const calls = mockHealthyConnector();
    const result = await runAgentTool(env, makeIdentity(), undefined, 'publish_notebook', {
      notebookId: 'nb-ext'
    });
    expect(String((result as { error?: unknown }).error ?? result)).toContain(
      'external data source'
    );
    expect(calls).toHaveLength(0);
  });

  test('publish_notebook schema requires notebookId', () => {
    const tool = createAgentTools(
      env,
      makeIdentity(),
      { onToolStart() {}, onToolComplete() {} },
      { sessionId: 'strict-publish' }
    ).find((candidate) => candidate.name === 'publish_notebook');
    expect(tool).toBeTruthy();
    const schema = tool!.schema as { safeParse(value: unknown): { success: boolean } };
    expect(schema.safeParse({}).success).toBe(false);
    expect(schema.safeParse({ notebookId: 'nb-1', name: 'Override name' }).success).toBe(true);
  });

  test('publish audit input carries addressing fields, never compiled sql', async () => {
    await seedPrepUpload({ id: 'upload-orders' });
    const notebookId = await mintNotebook(['# Orders', 'SELECT private_col FROM orders']);
    mockHealthyConnector();
    const tool = createAgentTools(
      env,
      makeIdentity(),
      { onToolStart() {}, onToolComplete() {} },
      { sessionId: 'publish-audit' }
    ).find((candidate) => candidate.name === 'publish_notebook');
    expect(tool).toBeTruthy();
    await tool!.execute({ notebookId });
    const auditRow = await env.DB.prepare(
      "SELECT input_params_json AS input FROM tool_calls WHERE tool_name = 'publish_notebook'"
    ).first<{ input: string }>();
    expect(auditRow?.input).toBeTruthy();
    expect(auditRow?.input).toContain(notebookId);
    expect(auditRow?.input).not.toContain('private_col');
  });

  test('full agent loop: create, write, preview-fail, fix, publish', async () => {
    await seedPrepUpload({ id: 'upload-orders' });
    const created = (await runAgentTool(env, makeIdentity(), undefined, 'create_notebook', {
      title: 'Loop pipeline',
      sources: prepSources,
      cells: [{ kind: 'sql', content: 'SELECT * FROM missing_table' }]
    })) as { notebookId: string };
    // Agent verifies through the preview gate before publishing.
    setDataPrepConnector((url) =>
      url.pathname.endsWith('/preview')
        ? new Response(JSON.stringify({ success: false, error: { message: 'Table not found.' } }), {
            status: 400
          })
        : {
            schema: [],
            schema_truncated: false,
            row_count: 0,
            byte_size: 0,
            checksum_sha256: 'a'.repeat(64)
          }
    );
    const preview = await runAgentTool(env, makeIdentity(), undefined, 'preview_data_transform', {
      sources: prepSources,
      sql: 'SELECT * FROM missing_table'
    });
    expect(preview.error).toBeTruthy();
    // Agent fixes the cell in place, then publishes through the same gate.
    const notebook = (await runAgentTool(env, makeIdentity(), undefined, 'read_notebook', {
      notebookId: created.notebookId
    })) as {
      cells: Array<{ id: string; kind: string }>;
    };
    const sqlCell = notebook.cells.find((cell) => cell.kind === 'sql');
    expect(sqlCell?.id).toBeTruthy();
    const fixed = (await runAgentTool(env, makeIdentity(), undefined, 'write_notebook', {
      notebookId: created.notebookId,
      ops: [{ op: 'set_cell', cellId: sqlCell?.id, content: 'SELECT * FROM orders' }]
    })) as { opsApplied: number };
    expect(fixed.opsApplied).toBe(1);
    mockHealthyConnector();
    const published = (await runAgentTool(env, makeIdentity(), undefined, 'publish_notebook', {
      notebookId: created.notebookId
    })) as {
      versionNumber: number;
      rowCount: number;
      datasetId: string;
    };
    expect(published.versionNumber).toBe(1);
    expect(published.rowCount).toBe(1);
    expect(published.datasetId).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// define_model
// ---------------------------------------------------------------------------

describe('agent tool: define_model', () => {
  beforeEach(BASE_FIXTURES);

  test('creates a model and returns an announcement so the model can tell the user', async () => {
    const result = await runAgentTool(env, makeIdentity(), undefined, 'define_model', {
      name: 'Orders Model',
      baseTable: 'default.analytics.orders',
      dataConnectionId: 'dc-1',
      dimensions: [
        { name: 'chain', column: 'chain' },
        { name: 'amount', column: 'amount' }
      ]
    });
    expect(result.error).toBeUndefined();
    const out = result as {
      model: { id: string; name: string; dimensions: string[]; baseTable: string };
      announcement: string;
    };
    expect(out.model.id).toBeTruthy();
    expect(out.model.name).toBe('Orders Model');
    expect(out.model.dimensions).toEqual(['chain', 'amount']);
    expect(out.model.baseTable).toBe('default.analytics.orders');
    expect(out.announcement).toContain('Orders Model');
  });

  test('defaults dataConnectionId to the session connection; projectId is ignored (org-scoped)', async () => {
    // The single-connection case: the user said "build a model on the orders
    // table" without naming a connection. The tool should not refuse or
    // ask — it should fill in `dc-1` (the only configured data source) from
    // the session context. Workspace flattening: there is no project
    // placement anymore, so the session projectId is ignored and the model
    // lands org-scoped with NULL project_id.
    const result = await runAgentTool(env, makeIdentity(), undefined, 'define_model', {
      name: 'Orders Model',
      baseTable: 'default.analytics.orders',
      dimensions: [
        { name: 'chain', column: 'chain' },
        { name: 'amount', column: 'amount' }
      ]
    });
    expect(result.error).toBeUndefined();
    const out = result as { model: { id: string; dataConnectionId: string } };
    // The handler must have filled the connection in from the session, not
    // left it blank — the whole point of this fix is that the LLM does not
    // need to pass it.
    expect(out.model.dataConnectionId).toBe('dc-1');

    // Re-read from D1 to confirm the model actually landed on dc-1 with NULL project_id.
    const row = await env.DB.prepare(
      'SELECT data_connection_id AS d FROM semantic_models WHERE id = ?'
    )
      .bind(out.model.id)
      .first<{ d: string }>();
    expect(row?.d).toBe('dc-1');
  });

  test('production-shaped identity (synthetic orgId) can define_model on an org-scoped source', async () => {
    // Browser identities carry orgId `user:<sub>` with the real org in
    // organizationId. The create path must resolve the real org for the
    // data-source visibility check — otherwise define_model 403s on the very
    // connection the agent queries successfully (reported live on BSC).
    const result = await runAgentTool(
      env,
      makeIdentity({ sub: 'u-owner', orgId: 'user:u-owner', organizationId: 'org-1' }),
      undefined,
      'define_model',
      {
        name: 'Orders Model',
        baseTable: 'default.analytics.orders',
        dimensions: [{ name: 'chain', column: 'chain' }]
      }
    );
    expect(result.error).toBeUndefined();
    const out = result as { model: { id: string }; announcement: string };
    expect(out.model.id).toBeTruthy();
    expect(out.announcement).toContain('Orders Model');
  });

  test('explicit dataConnectionId overrides the session default; explicit projectId is ignored', async () => {
    // Sanity check that the defaulting logic does not silently swallow the
    // explicit connection override path: the LLM might need to model a
    // different data source one day, and that path must keep working.
    // projectId is no longer a placement (workspace flattening) and is
    // ignored even when explicitly passed.
    const result = await runAgentTool(env, makeIdentity(), undefined, 'define_model', {
      name: 'Orders Model',
      baseTable: 'default.analytics.orders',
      dataConnectionId: 'dc-1',
      dimensions: [{ name: 'chain', column: 'chain' }]
    });
    expect(result.error).toBeUndefined();
    const out = result as { model: { dataConnectionId: string } };
    expect(out.model.dataConnectionId).toBe('dc-1');
  });

  test('rejects when the data connection is in a different org (existing model guard, surfaced as error)', async () => {
    // The actor operates in org-2 and owns a data source there (dc-2), so
    // getDefaultConnection resolves under the real org. The explicit
    // dataConnectionId `dc-1` belongs to org-1, so the model handler's
    // cross-org guard must reject it with a useful message.
    //
    // Note: previously this test only overrode `organizationId: 'org-2'` while
    // the synthetic `orgId` defaulted to 'org-1' (the seeded org), so
    // getDefaultConnection happened to find dc-1 by coincidence. Now the
    // resolver scopes by the real org, so the actor needs a real connection
    // in org-2 for the guard (not the resolver) to be the thing that fires.
    await seedDataConnection({ id: 'dc-2', orgId: 'org-2', scope: 'org', createdBy: 'u-owner' });
    await expect(
      runAgentTool(env, makeIdentity({ organizationId: 'org-2' }), undefined, 'define_model', {
        name: 'Sneaky',
        baseTable: 'db.tbl',
        dataConnectionId: 'dc-1',
        dimensions: [{ name: 'x', column: 'x' }]
      })
    ).rejects.toThrow(/organization|does not exist|not found/i);
  });
});

// ---------------------------------------------------------------------------
// define_relationship / list_relationships
// ---------------------------------------------------------------------------

describe('agent tool: define_relationship / list_relationships', () => {
  beforeEach(BASE_FIXTURES);

  async function seedTwoModels(): Promise<{ ordersId: string; customersId: string }> {
    const create = async (name: string, dimensions: Array<{ name: string; column: string }>) => {
      const response = await handleModels(
        env,
        makeIdentity(),
        new Request('https://gateway/api/models', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name,
            baseTable: `default.analytics.${name.toLowerCase()}`,
            dataConnectionId: 'dc-1',
            dimensions
          })
        }),
        new URL('https://gateway/api/models')
      );
      return ((await response.json()) as { data: { id: string } }).data.id;
    };
    const ordersId = await create('orders', [
      { name: 'id', column: 'id' },
      { name: 'customer_id', column: 'customer_id' }
    ]);
    const customersId = await create('customers', [
      { name: 'id', column: 'id' },
      { name: 'region', column: 'region' }
    ]);
    return { ordersId, customersId };
  }

  test('creates a relationship and returns the announcement the model must echo', async () => {
    const { ordersId, customersId } = await seedTwoModels();
    const result = await runAgentTool(env, makeIdentity(), undefined, 'define_relationship', {
      sourceModelId: ordersId,
      targetModelId: customersId,
      sourceColumns: ['customer_id'],
      targetColumns: ['id'],
      cardinality: 'many_to_one'
    });
    expect(result.error).toBeUndefined();
    const out = result as {
      relationship: {
        id: string;
        sourceModelName: string;
        targetModelName: string;
        cardinality: string;
        isActive: boolean;
      };
      announcement: string;
    };
    expect(out.relationship.id).toBeTruthy();
    expect(out.relationship.sourceModelName).toBe('orders');
    expect(out.relationship.targetModelName).toBe('customers');
    expect(out.relationship.cardinality).toBe('many_to_one');
    expect(out.relationship.isActive).toBe(true);
    expect(out.announcement).toContain('customers');
  });

  test('lists relationships for the agent', async () => {
    const { ordersId, customersId } = await seedTwoModels();
    await runAgentTool(env, makeIdentity(), undefined, 'define_relationship', {
      sourceModelId: ordersId,
      targetModelId: customersId,
      sourceColumns: ['customer_id'],
      targetColumns: ['id']
    });
    const result = await runAgentTool(env, makeIdentity(), undefined, 'list_relationships', {
      modelId: ordersId
    });
    const out = result as { relationships: Array<Record<string, unknown>> };
    expect(out.relationships).toHaveLength(1);
    expect(out.relationships[0]).toMatchObject({
      sourceModelId: ordersId,
      targetModelId: customersId,
      cardinality: 'many_to_one',
      canMutate: true
    });
  });

  test('surfaces validation errors from the shared relationship handler', async () => {
    const { ordersId, customersId } = await seedTwoModels();
    await expect(
      runAgentTool(env, makeIdentity(), undefined, 'define_relationship', {
        sourceModelId: ordersId,
        targetModelId: customersId,
        sourceColumns: ['nope'],
        targetColumns: ['id']
      })
    ).rejects.toThrow(/not declared/);
  });
});

// ---------------------------------------------------------------------------
// define_metric
// ---------------------------------------------------------------------------

describe('agent tool: define_metric', () => {
  beforeEach(BASE_FIXTURES);

  test('creates a metric on a visible model and returns the announcement the model must echo', async () => {
    const { modelId } = await seedModel();
    const result = await runAgentTool(env, makeIdentity(), undefined, 'define_metric', {
      name: 'Revenue',
      modelId,
      aggregation: 'sum',
      expression: 'amount'
    });
    expect(result.error).toBeUndefined();
    const out = result as {
      metric: { id: string; name: string; aggregation: string; expression: string };
      announcement: string;
    };
    expect(out.metric.aggregation).toBe('sum');
    expect(out.metric.expression).toBe('amount');
    // Announcement must reference the new metric by name so the user can
    // see *what* was added.
    expect(out.announcement).toContain('Revenue');
    expect(out.announcement).toMatch(/sum\(amount\)/);
  });

  test('refuses an aggregation the metric engine does not support (whitelist intact)', async () => {
    const { modelId } = await seedModel();
    await expect(
      runAgentTool(env, makeIdentity(), undefined, 'define_metric', {
        name: 'X',
        modelId,
        aggregation: 'median' as never
      })
    ).rejects.toThrow(/aggregation/);
  });

  test('refuses to create a metric on a model the actor cannot see (404 surfaced as error)', async () => {
    const { modelId } = await seedModel();
    await expect(
      runAgentTool(env, makeIdentity({ sub: 'u-stranger' }), undefined, 'define_metric', {
        name: 'X',
        modelId,
        aggregation: 'count'
      })
    ).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
// metric sections (ex-render_query_metric, now via unified render_dashboard)
// ---------------------------------------------------------------------------

describe('dashboard metric sections (metric engine via render_dashboard)', () => {
  beforeEach(BASE_FIXTURES);

  function dashboardTool() {
    // Frozen path (Batch App-3): render_dashboard is no longer bound in
    // createAgentTools, so drive the frozen runner directly.
    return {
      execute: async (args: Record<string, unknown>) => {
        try {
          return await runAgentTool(
            env,
            makeIdentity(),
            undefined,
            'render_dashboard',
            args,
            's-met'
          );
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      }
    };
  }

  function metricDsl(metricId: string) {
    return {
      version: '1',
      title: 'Metrics',
      sections: [
        {
          type: 'chart',
          title: 'Revenue',
          chart_type: 'bar',
          query: { metric: { metricId, groupBy: ['chain'] } }
        }
      ]
    };
  }

  test('resolves the y-axis key to the metric name (metric_value never leaks into series)', async () => {
    const { modelId } = await seedModel();
    const { metricId } = await seedMetric({ modelId });
    const result = (await dashboardTool().execute({
      dslJson: JSON.stringify(metricDsl(metricId))
    })) as Record<string, unknown>;
    expect(result.ok).toBe(true);
    const dsl = result.dsl as {
      sections: Array<{
        data: { categories: string[]; series: Array<{ name: string; data: number[] }> };
      }>;
    };
    // The aggregated value key is renamed to the human metric name, so the
    // frontend reads real numbers instead of undefined (which renders as 0).
    expect(dsl.sections[0].data.series.map((s) => s.name)).toContain('Revenue');
    expect(dsl.sections[0].data.series.map((s) => s.name)).not.toContain('metric_value');
    expect(dsl.sections[0].data.categories).toEqual(['eth']);

    // The chart asset is persisted with source='metric' (Batch 3) so the
    // dashboard binding layer can later apply filters to it.
    const sections = result.sections as Array<{ chartId: string }>;
    const chart = await env.DB.prepare(
      'SELECT source, metric_refs_json AS refs FROM charts WHERE id = ?'
    )
      .bind(sections[0].chartId)
      .first<{ source: string; refs: string | null }>();
    expect(chart?.source).toBe('metric');
    expect(JSON.parse(chart?.refs ?? 'null')?.metricId).toBe(metricId);
  });

  test('metric engine soft failure becomes a failed section, not a failed call', async () => {
    queryConnectorSpy.mockImplementationOnce(() =>
      Promise.reject(new Error('column "nope" not found'))
    );
    const { modelId } = await seedModel();
    const { metricId } = await seedMetric({ modelId });
    const result = (await dashboardTool().execute({
      dslJson: JSON.stringify(metricDsl(metricId))
    })) as Record<string, unknown>;
    expect(result.ok).toBe(false);
    expect(result.failedCount).toBe(1);
    const sections = result.sections as Array<Record<string, unknown>>;
    expect(sections[0].status).toBe('failed');
    expect(String(sections[0].error)).toMatch(/nope/);
  });
});

// ---------------------------------------------------------------------------
// update_dashboard_filter
// ---------------------------------------------------------------------------

describe('agent tool: update_dashboard_filter', () => {
  beforeEach(async () => {
    await BASE_FIXTURES();
    // The apply flow re-executes metric-backed charts through
    // getDefaultConnection with the dashboard's project_id (NULL in these
    // fixtures), so it needs an org-level connection to resolve. Without it,
    // runMetricExecution fails and the chart is reported `skipped` instead of
    // `refreshed` — the pre-Batch-B code silently counted that failure as a
    // refresh (empty rows written over the cached snapshot).
    await seedDataConnection({ id: 'dc-org', orgId: 'org-1', scope: 'org', createdBy: 'u-owner' });
  });

  test('creates a dimension_filter variable from {dimension, value} and applies it to bound metric-backed charts', async () => {
    const { modelId } = await seedModel();
    const { metricId } = await seedMetric({ modelId });
    await seedDashboard({ id: 'dash-1', orgId: 'org-1', userId: 'u-owner' });

    // Seed a metric-backed dashboard_charts row bound to our new variable.
    const now = new Date().toISOString();
    const chartAssetId = 'chart-asset-1';
    await env.DB.prepare(
      `INSERT INTO charts (id, org_id, query_id, chart_type, config_json, title, source, created_by, created_at, metric_refs_json)
       VALUES (?, 'org-1', NULL, 'bar', '{}', 'Chart', 'metric', 'u-owner', ?, ?)`
    )
      .bind(chartAssetId, now, JSON.stringify({ metricId, groupBy: ['chain'], filters: [] }))
      .run();
    const dashChartId = 'dash-chart-1';
    await env.DB.prepare(
      `INSERT INTO dashboard_charts (id, dashboard_id, chart_id, title, chart_spec_json, position, created_at, bound_variables_json)
       VALUES (?, 'dash-1', ?, 'Chart', '{}', 0, ?, ?)`
    )
      .bind(dashChartId, chartAssetId, now, JSON.stringify(['chain_filter']))
      .run();

    const result = await runAgentTool(env, makeIdentity(), undefined, 'update_dashboard_filter', {
      dashboardId: 'dash-1',
      variableName: 'chain_filter',
      value: { dimension: 'chain', value: 'eth' }
    });
    expect(result.error).toBeUndefined();
    const out = result as {
      variable: { id: string; name: string; type: string };
      refreshedCount: number;
      skipped: Array<{ chartId: string; reason: string }>;
      caveat: string | null;
    };
    expect(out.variable.name).toBe('chain_filter');
    expect(out.refreshedCount).toBe(1);
    expect(out.skipped).toEqual([]);

    // The variable was created on the dashboard.
    const listRes = await env.DB.prepare(
      'SELECT type, config_json AS c FROM dashboard_variables WHERE dashboard_id = ? AND name = ?'
    )
      .bind('dash-1', 'chain_filter')
      .first<{ type: string; c: string }>();
    expect(listRes?.type).toBe('dimension_filter');
    expect(JSON.parse(listRes?.c ?? '{}').dimension).toBe('chain');
  });

  test('reports skipped charts (query_id path) honestly instead of over-claiming success', async () => {
    const { modelId } = await seedModel();
    const { metricId } = await seedMetric({ modelId });
    await seedDashboard({ id: 'dash-1', orgId: 'org-1', userId: 'u-owner' });
    const now = new Date().toISOString();
    // Legacy query_id chart (no metric_refs_json) — this is the "unsupported"
    // case the spec calls out.
    const legacyChartId = 'chart-legacy-1';
    await env.DB.prepare(
      `INSERT INTO queries (id, org_id, sql_text, source, session_id, executed_by, status, created_at, finished_at)
       VALUES (?, 'org-1', 'SELECT 1', 'ai_agent', NULL, 'u-owner', 'success', ?, ?)`
    )
      .bind('q-legacy-1', now, now)
      .run();
    await env.DB.prepare(
      `INSERT INTO charts (id, org_id, query_id, chart_type, config_json, title, source, created_by, created_at, metric_refs_json)
       VALUES (?, 'org-1', 'q-legacy-1', 'bar', '{}', 'Legacy', 'dashboard_manual', 'u-owner', ?, NULL)`
    )
      .bind(legacyChartId, now)
      .run();
    await env.DB.prepare(
      `INSERT INTO dashboard_charts (id, dashboard_id, chart_id, title, chart_spec_json, position, created_at, bound_variables_json)
       VALUES (?, 'dash-1', ?, 'Legacy', '{}', 0, ?, ?)`
    )
      .bind('dash-chart-legacy-1', legacyChartId, now, JSON.stringify(['chain_filter']))
      .run();
    // One metric-backed chart that *should* refresh.
    const liveAssetId = 'chart-asset-live';
    await env.DB.prepare(
      `INSERT INTO charts (id, org_id, query_id, chart_type, config_json, title, source, created_by, created_at, metric_refs_json)
       VALUES (?, 'org-1', NULL, 'bar', '{}', 'Live', 'metric', 'u-owner', ?, ?)`
    )
      .bind(liveAssetId, now, JSON.stringify({ metricId, groupBy: ['chain'], filters: [] }))
      .run();
    await env.DB.prepare(
      `INSERT INTO dashboard_charts (id, dashboard_id, chart_id, title, chart_spec_json, position, created_at, bound_variables_json)
       VALUES (?, 'dash-1', ?, 'Live', '{}', 1, ?, ?)`
    )
      .bind('dash-chart-live-1', liveAssetId, now, JSON.stringify(['chain_filter']))
      .run();

    const result = await runAgentTool(env, makeIdentity(), undefined, 'update_dashboard_filter', {
      dashboardId: 'dash-1',
      variableName: 'chain_filter',
      value: { dimension: 'chain', value: 'eth' }
    });
    const out = result as {
      refreshedCount: number;
      skipped: Array<{ chartId: string; reason: string }>;
      caveat: string | null;
    };
    expect(out.refreshedCount).toBe(1);
    expect(out.skipped).toHaveLength(1);
    expect(out.skipped[0].reason).toBe('legacy_query_id');
    // The caveat must be non-null so the model can paste it in its reply —
    // spec acceptance criterion §5 / 4th bullet.
    expect(out.caveat).toMatch(/could not use the filter/);
  });

  test('defaults dashboardId to the session-level dashboard when the agent does not supply one', async () => {
    // The user opened the AI Assistant from a dashboard page, so the
    // conversation carries that dashboard id as session context. The agent
    // should not need to ask the user for `dashboardId` — it operates on the
    // current dashboard without the LLM having to know the internal id.
    await seedDashboard({ id: 'dash-1', orgId: 'org-1', userId: 'u-owner' });

    const result = await runAgentTool(env, makeIdentity(), 'dash-1', 'update_dashboard_filter', {
      variableName: 'chain_filter',
      value: { dimension: 'chain', value: 'eth' }
    });
    expect(result.error).toBeUndefined();
    const out = result as { dashboardId: string; variable: { name: string } };
    expect(out.dashboardId).toBe('dash-1');
    expect(out.variable.name).toBe('chain_filter');

    // The variable was actually created on the session dashboard, not
    // somewhere else.
    const row = await env.DB.prepare(
      'SELECT type, config_json AS c FROM dashboard_variables WHERE dashboard_id = ? AND name = ?'
    )
      .bind('dash-1', 'chain_filter')
      .first<{ type: string; c: string }>();
    expect(row?.type).toBe('dimension_filter');
    expect(JSON.parse(row?.c ?? '{}').dimension).toBe('chain');
  });

  test('an explicitly supplied dashboardId overrides the session-level default', async () => {
    // Regression for the override path: when the LLM can extract a dashboardId
    // from the user's words (e.g. the user names a different dashboard), the
    // session default must not silently swallow it.
    await seedDashboard({ id: 'dash-1', orgId: 'org-1', userId: 'u-owner' });
    await seedDashboard({ id: 'dash-2', orgId: 'org-1', userId: 'u-owner' });

    const result = await runAgentTool(env, makeIdentity(), 'dash-2', 'update_dashboard_filter', {
      dashboardId: 'dash-1',
      variableName: 'chain_filter',
      value: { dimension: 'chain', value: 'eth' }
    });
    expect(result.error).toBeUndefined();
    expect((result as { dashboardId: string }).dashboardId).toBe('dash-1');

    const onDash1 = await env.DB.prepare(
      'SELECT id FROM dashboard_variables WHERE dashboard_id = ? AND name = ?'
    )
      .bind('dash-1', 'chain_filter')
      .first<{ id: string }>();
    expect(onDash1?.id).toBeTruthy();
    const onDash2 = await env.DB.prepare(
      'SELECT id FROM dashboard_variables WHERE dashboard_id = ? AND name = ?'
    )
      .bind('dash-2', 'chain_filter')
      .first<{ id: string }>();
    expect(onDash2?.id).toBeFalsy();
  });

  test('refuses when neither the agent nor the session provides a dashboardId (no guessing)', async () => {
    // Conversation started outside a dashboard page (e.g. Data Explorer) and
    // the user did not name a dashboard. The tool must error out so the LLM
    // asks the user, rather than silently guessing some dashboard.
    await seedDashboard({ id: 'dash-1', orgId: 'org-1', userId: 'u-owner' });
    await expect(
      runAgentTool(env, makeIdentity(), undefined, 'update_dashboard_filter', {
        variableName: 'chain_filter',
        value: { dimension: 'chain', value: 'eth' }
      })
    ).rejects.toThrow(/dashboardId is required/);
  });
});

// ---------------------------------------------------------------------------
// list_dashboards (Batch B)
// ---------------------------------------------------------------------------

describe('agent tool: list_dashboards', () => {
  // Both dashboards live in project p-1; we scope the conversation to p-1 so
  // the projectId filter in listDashboards applies (mirrors the real agent,
  // which always runs inside a project).
  beforeEach(async () => {
    await BASE_FIXTURES();
    // dash-1: owned by u-owner, so u-owner can both view AND mutate it.
    await seedDashboardWith({
      id: 'dash-miner',
      orgId: 'org-1',
      userId: 'u-owner',
      title: 'Total transactions per miner (first 6 chars)',
      scope: 'personal'
    });
    // dash-org: owned by u-owner but org-scoped. Any org member (e.g.
    // u-viewer, who is neither the owner nor an org:admin) can both *view*
    // it via canView and now *mutate* it too, per §3.4 ("team-shared means
    // team-editable" -- docs/chainlake-permission-model.md): once a
    // resource is org-scoped, edit rights extend to any org member, not
    // just the owner or an admin.
    await seedDashboardWith({
      id: 'dash-org',
      orgId: 'org-1',
      userId: 'u-owner',
      title: 'Organization-wide rollup',
      scope: 'org'
    });
    // Give the org an org-scoped data connection so u-viewer can resolve a
    // *data source* (runAgentTool calls getDefaultConnection before the
    // list_dashboards branch).
    await seedDataConnection({ id: 'dc-org', orgId: 'org-1', scope: 'org', createdBy: 'u-owner' });
  });

  test('returns only dashboards the actor can EDIT (not merely view)', async () => {
    // u-owner owns both dashboards → both visible and mutable → both returned.
    const asOwner = await runAgentTool(env, makeIdentity(), undefined, 'list_dashboards', {});
    expect(asOwner.error).toBeUndefined();
    const ownerIds = (asOwner as { dashboards: Array<{ id: string }> }).dashboards
      .map((d) => d.id)
      .sort();
    expect(ownerIds).toEqual(['dash-miner', 'dash-org']);

    // A different org member (not owner / admin of anything) can EDIT the
    // org-scoped dashboard now (§3.4), but not the personal-scope one --
    // personal stays owner-only regardless of org role. This is still the
    // whole point of mutableOnly: the agent must not surface a dashboard it
    // would be 403'd on by update_dashboard_filter, but "editable" is no
    // longer synonymous with "owner or admin" for org-scope resources.
    const asViewer = await runAgentTool(
      env,
      makeIdentity({ sub: 'u-viewer' }),
      undefined,
      'list_dashboards',
      {}
    );
    expect(asViewer.error).toBeUndefined();
    expect((asViewer as { dashboards: Array<{ id: string }> }).dashboards.map((d) => d.id)).toEqual(
      ['dash-org']
    );
  });

  test('matches the user-named title by case-insensitive substring keyword', async () => {
    const result = await runAgentTool(env, makeIdentity(), undefined, 'list_dashboards', {
      query: 'MINER'
    });
    expect(result.error).toBeUndefined();
    const out = result as {
      dashboards: Array<{ id: string; title: string; folderId: string | null; updatedAt: string }>;
    };
    expect(out.dashboards).toHaveLength(1);
    expect(out.dashboards[0].id).toBe('dash-miner');
    // The model-facing payload is lean: only id/title/folderId/updatedAt.
    expect(Object.keys(out.dashboards[0]).sort()).toEqual(['folderId', 'id', 'title', 'updatedAt']);
  });

  test('returns an empty list (not an error) for a keyword that matches nothing', async () => {
    const result = await runAgentTool(env, makeIdentity(), undefined, 'list_dashboards', {
      query: 'there is no dashboard with this title'
    });
    expect(result.error).toBeUndefined();
    expect((result as { dashboards: Array<unknown> }).dashboards).toEqual([]);
  });

  test('end-to-end: resolve a title to an id, then update_dashboard_filter on that id', async () => {
    // The original real-world case: user says "add a filter to the 『Total
    // transactions per miner (first 6 chars)』 dashboard" with no dashboardId
    // in context. The agent must (1) list_dashboards to resolve the title →
    // id, then (2) call update_dashboard_filter with that id — no id from the
    // user, no guessing.
    const list = await runAgentTool(env, makeIdentity(), undefined, 'list_dashboards', {
      query: 'miner'
    });
    expect(list.error).toBeUndefined();
    const id = (list as { dashboards: Array<{ id: string }> }).dashboards[0]?.id;
    expect(id).toBe('dash-miner');

    // No `value` → only the variable is created (no chart refresh / connection
    // needed), which is enough to prove the two-step wiring.
    const update = await runAgentTool(env, makeIdentity(), undefined, 'update_dashboard_filter', {
      dashboardId: id,
      variableName: 'chain_filter'
    });
    expect(update.error).toBeUndefined();
    expect((update as { dashboardId: string; variable: { name: string } }).dashboardId).toBe(
      'dash-miner'
    );
    expect((update as { variable: { name: string } }).variable.name).toBe('chain_filter');

    // Confirm the variable actually landed on the resolved dashboard.
    const row = await env.DB.prepare(
      'SELECT type FROM dashboard_variables WHERE dashboard_id = ? AND name = ?'
    )
      .bind('dash-miner', 'chain_filter')
      .first<{ type: string }>();
    expect(row?.type).toBe('dimension_filter');
  });
});

// ---------------------------------------------------------------------------
// dashboard save (ex-compose_dashboard, now via render_dashboard save)
// ---------------------------------------------------------------------------

describe('render_dashboard save path (internal compose)', () => {
  beforeEach(BASE_FIXTURES);

  function dashboardTool() {
    // Frozen path (Batch App-3): render_dashboard is no longer bound in
    // createAgentTools, so drive the frozen runner directly.
    return {
      execute: async (args: Record<string, unknown>) => {
        try {
          return await runAgentTool(
            env,
            makeIdentity(),
            undefined,
            'render_dashboard',
            args,
            's-save'
          );
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      }
    };
  }

  test('save persists the dashboard with report and announcement', async () => {
    const result = (await dashboardTool().execute({
      dslJson: JSON.stringify({
        version: '1',
        title: 'Weekly traffic',
        sections: [
          {
            type: 'chart',
            title: 'PV',
            chart_type: 'bar',
            query: { sql: 'SELECT chain, sum(amount) FROM t GROUP BY chain' }
          }
        ]
      }),
      save: { title: 'Weekly traffic', reportMarkdown: '# Weekly\nPV is up.' }
    })) as Record<string, unknown>;
    expect((result as { error?: string }).error).toBeUndefined();
    const saved = result.saved as {
      dashboardId: string;
      chartInstanceIds: string[];
      announcement: string;
      dashboard: { id: string; chartCount: number };
    };
    expect(saved.dashboardId).toBeTruthy();
    expect(saved.dashboard.chartCount).toBe(1);
    expect(saved.chartInstanceIds).toHaveLength(1);
    expect(result.announcement as string).toContain('Weekly traffic');

    // The instance stays linked to its chart asset (refreshable).
    const sections = result.sections as Array<{ chartId: string }>;
    const links = await env.DB.prepare(
      'SELECT chart_id AS chartId FROM dashboard_charts WHERE dashboard_id = ? ORDER BY position'
    )
      .bind(saved.dashboardId)
      .all<{ chartId: string | null }>();
    expect(links.results.map((r) => r.chartId)).toEqual([sections[0].chartId]);
    const report = await env.DB.prepare(
      'SELECT markdown FROM dashboard_reports WHERE dashboard_id = ?'
    )
      .bind(saved.dashboardId)
      .first<{ markdown: string }>();
    expect(report?.markdown).toBe('# Weekly\nPV is up.');
  });

  test('save with all sections failed saves nothing', async () => {
    queryConnectorSpy.mockImplementationOnce(() => Promise.reject(new Error('boom')));
    const result = (await dashboardTool().execute({
      dslJson: JSON.stringify({
        version: '1',
        title: 'Weekly traffic',
        sections: [{ type: 'chart', title: 'PV', chart_type: 'bar', query: { sql: 'SELECT 1' } }]
      }),
      save: { title: 'Weekly traffic' }
    })) as Record<string, unknown>;
    expect(typeof result.error).toBe('string');
    expect(result.error as string).toContain('Nothing to save');
    const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM dashboards').first<{
      n: number;
    }>();
    expect(count?.n).toBe(0);
  });

  test('save ignores a legacy projectId (org-scoped compose succeeds)', async () => {
    // Workspace flattening: the cross-project rejection is gone -- folders
    // and charts are org-scoped, so a stale `save.projectId` from an old
    // caller is ignored and the dashboard persists.
    const result = (await dashboardTool().execute({
      dslJson: JSON.stringify({
        version: '1',
        title: 'Weekly traffic',
        sections: [
          {
            type: 'chart',
            title: 'PV',
            chart_type: 'bar',
            query: { sql: 'SELECT chain, sum(amount) FROM t GROUP BY chain' }
          }
        ]
      }),
      save: { title: 'Weekly traffic', projectId: 'p-2' }
    })) as Record<string, unknown>;
    expect(result.error).toBeUndefined();
    expect((result.saved as { dashboard: { title: string } }).dashboard.title).toBe(
      'Weekly traffic'
    );
  });
});

// ---------------------------------------------------------------------------
// read_upload_document
// ---------------------------------------------------------------------------

describe('agent tool: read_upload_document', () => {
  const AGENT_UPLOADS_DDL = `
CREATE TABLE IF NOT EXISTS agent_uploads (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  mime TEXT NOT NULL DEFAULT 'application/octet-stream',
  size_bytes INTEGER NOT NULL DEFAULT 0,
  storage_key TEXT NOT NULL,
  table_slug TEXT,
  kind TEXT NOT NULL DEFAULT 'other',
  status TEXT NOT NULL DEFAULT 'ready',
  schema_json TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'api',
  is_ephemeral INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT,
  digest_json TEXT,
  digest_status TEXT DEFAULT 'pending',
  digest_updated_at TEXT,
  digest_attempts INTEGER NOT NULL DEFAULT 0,
  digest_next_retry_at TEXT,
  tags TEXT NOT NULL DEFAULT '[]',
  visibility TEXT NOT NULL DEFAULT 'organization',
  folder_id TEXT,
  description TEXT,
  UNIQUE (org_id, storage_key)
);

CREATE TABLE IF NOT EXISTS knowledge_bindings (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'removed')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(org_id, file_id)
);
CREATE TABLE IF NOT EXISTS volume_folders (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  parent_id TEXT,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(org_id, path)
);`;

  function s3StubWith(objects: Record<string, string>) {
    const store = new Map(Object.entries(objects));
    return {
      async send(command: any): Promise<any> {
        if (command.constructor.name !== 'GetObjectCommand')
          throw new Error('unexpected S3 command');
        const hit = store.get(`${command.input.Bucket}/${command.input.Key}`);
        if (hit === undefined) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
        const bytes = new TextEncoder().encode(hit);
        return {
          Body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(bytes);
              controller.close();
            }
          })
        };
      }
    };
  }

  async function seedDocument(
    opts: {
      id?: string;
      orgId?: string;
      userId?: string;
      name?: string;
      expiresAt?: string;
      ephemeral?: boolean;
    } = {}
  ): Promise<string> {
    const id = opts.id ?? crypto.randomUUID();
    const now = new Date().toISOString();
    await env.DB.prepare(
      'INSERT INTO agent_uploads (id, org_id, user_id, name, mime, size_bytes, storage_key, kind, status, schema_json, expires_at, created_at, is_ephemeral) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
      .bind(
        id,
        opts.orgId ?? 'org-1',
        opts.userId ?? 'u-owner',
        opts.name ?? 'cert.pdf',
        'text/plain',
        10,
        `k/${id}.txt`,
        'document',
        'ready',
        null,
        opts.expiresAt ?? new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
        now,
        opts.ephemeral ? 1 : 0
      )
      .run();
    return id;
  }

  beforeEach(async () => {
    await BASE_FIXTURES();
    sqlite.exec(AGENT_UPLOADS_DDL);
    const { __setAgentS3ClientForTests } = await import('./service');
    __setAgentS3ClientForTests(s3StubWith({}) as any);
  });

  afterEach(async () => {
    const { __setAgentS3ClientForTests } = await import('./service');
    __setAgentS3ClientForTests(undefined);
  });

  test('reads a persisted document by exact file name', async () => {
    await seedDocument({ id: 'doc-1', name: '社保参保证明.pdf' });
    const { __setAgentS3ClientForTests } = await import('./service');
    // agentBucketFor falls back to 'chainlake-agent-files' (no MINIO_BUCKET in tests).
    __setAgentS3ClientForTests(
      s3StubWith({ 'chainlake-agent-files/k/doc-1.txt': '姓名：张三，参保状态正常。' }) as any
    );
    const result = await runAgentTool(env, makeIdentity(), undefined, 'read_upload_document', {
      name: '社保参保证明.pdf'
    });
    expect(result.error).toBeUndefined();
    const out = result as { file: { name: string }; text: string };
    expect(out.file.name).toBe('社保参保证明.pdf');
    expect(out.text).toContain('张三');
  });

  test('serves the cached parsed.md for indexed docs without re-parsing', async () => {
    await seedDocument({ id: 'doc-cached', name: 'cached.pdf' });
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO documents (id, org_id, user_id, file_id, title, mime, parsed_md_uri, status, parser_version, chunk_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        'docrow-cached',
        'org-1',
        'u-owner',
        'doc-cached',
        'cached.pdf',
        'application/pdf',
        's3://chainlake-agent-files/derived/org-1/cached/parsed.md',
        'ready',
        'docling',
        1,
        now,
        now
      )
      .run();
    const { __setAgentS3ClientForTests } = await import('./service');
    __setAgentS3ClientForTests(
      s3StubWith({
        'chainlake-agent-files/derived/org-1/cached/parsed.md':
          '# Cached\n\n<!-- image -->\n\nsolutions &amp; insights\n'
      }) as any
    );
    let fetchCalls = 0;
    const realFetch = globalThis.fetch;
    (globalThis as unknown as { fetch: unknown }).fetch = (async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ text: 'should not be used', engine: 'pypdf' }), {
        status: 200
      });
    }) as unknown as typeof fetch;
    try {
      const result = await runAgentTool(env, makeIdentity(), undefined, 'read_upload_document', {
        name: 'cached.pdf'
      });
      expect(result.error).toBeUndefined();
      const out = result as { file: { name: string; engine?: string }; text: string };
      expect(out.file.name).toBe('cached.pdf');
      expect(fetchCalls).toBe(0);
      expect(out.text).toBe('# Cached\n\nsolutions & insights');
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test('unknown and ambiguous names fail with guidance, expired refuses', async () => {
    await seedDocument({ id: 'doc-a', name: 'report-a.pdf' });
    await seedDocument({ id: 'doc-b', name: 'report-b.pdf' });
    await expect(
      runAgentTool(env, makeIdentity(), undefined, 'read_upload_document', { name: 'missing.pdf' })
    ).rejects.toThrow('No uploaded file matches');
    await expect(
      runAgentTool(env, makeIdentity(), undefined, 'read_upload_document', { name: 'report' })
    ).rejects.toThrow('Multiple uploaded files match');
    const oldId = await seedDocument({
      id: 'doc-old',
      name: 'old.pdf',
      expiresAt: new Date(Date.now() - 1000).toISOString(),
      ephemeral: true
    });
    await expect(
      runAgentTool(env, makeIdentity(), undefined, 'read_upload_document', { fileId: oldId })
    ).rejects.toThrow('expired');
  });

  test("another user's document is not found", async () => {
    const id = await seedDocument({ userId: 'u-other', name: 'secret.pdf' });
    await expect(
      runAgentTool(env, makeIdentity(), undefined, 'read_upload_document', { fileId: id })
    ).rejects.toThrow('No uploaded file with that id');
  });
});

// ---------------------------------------------------------------------------
// No visible data source — Batch B: the denial must reach the model as a clear
// permission message with guidance, and must not be confused with other
// failures.
// ---------------------------------------------------------------------------

describe('agent tool — no visible data source', () => {
  // Batch 5 retired `project` scope (docs/chainlake-permission-model.md
  // §3.1/§7) — the only ways an org member can be hidden from a data source
  // are now: (a) personal-scope owned by someone else, (b) resource in a
  // different org, or (c) cross-org with no shared_with_users grant. The
  // base fixture seeds an org-scoped connection, which every org member
  // can see; we override it here with a personal-scope connection owned by
  // u-owner so u-stranger (also in org-1) cannot see it via the personal
  // rule. Visibility is not project-membership-gated any more.
  beforeEach(async () => {
    await BASE_FIXTURES();
    // Replace the org-scoped dc-1 with a personal-scope one owned by
    // u-owner; u-stranger is in the same org but not the owner, so they
    // fail the personal visibility rule.
    await env.DB.prepare(
      "DELETE FROM resource_permissions WHERE resource_type = 'data_source' AND resource_id = 'dc-1'"
    ).run();
    await env.DB.prepare("DELETE FROM data_connections WHERE id = 'dc-1'").run();
    await seedDataConnection({
      id: 'dc-1',
      orgId: 'org-1',
      scope: 'personal',
      createdBy: 'u-owner'
    });
  });

  test('runAgentTool rejects with the access-denied message for a caller with no visible data source', async () => {
    await expect(
      runAgentTool(env, makeIdentity({ sub: 'u-stranger' }), undefined, 'list_databases', {})
    ).rejects.toThrow('You do not have access to any data source configured in this workspace.');
  });

  test('the createTool wrapper surfaces the denial to the model with guidance, not a generic tool failure', async () => {
    // Drive through the real wrapper (createTool) so we assert the shape the
    // model actually receives: an informative error plus an instruction not to
    // retry or guess at causes.
    const tools = createAgentTools(
      env,
      makeIdentity({ sub: 'u-stranger' }),
      { onToolStart() {}, onToolComplete() {} },
      { sessionId: 's-1' }
    );
    const tool = tools.find((t) => t.name === 'list_databases');
    expect(tool).toBeTruthy();
    const result = (await tool!.execute({})) as Record<string, unknown>;
    expect(result.error).toBe(realConnector.DATA_SOURCE_ACCESS_DENIED_MESSAGE);
    expect(typeof result.guidance).toBe('string');
  });

  test('connection-free tools still work with no visible data source', async () => {
    // get_current_time is pure clock math — it must never be gated behind
    // connection resolution (regression: it used to throw the data-source
    // denial in empty projects, leaving the agent unable to anchor "now").
    const result = await runAgentTool(
      env,
      makeIdentity({ sub: 'u-stranger' }),
      undefined,
      'get_current_time',
      {}
    );
    expect(result.error).toBeUndefined();
    expect(typeof result.iso).toBe('string');
    expect(typeof result.unix).toBe('number');
  });
});

// ---------------------------------------------------------------------------
// Pattern tracker integration
// ---------------------------------------------------------------------------

describe('metric pattern tracker integration', () => {
  beforeEach(BASE_FIXTURES);

  test('after 2 same-shape run_select_query calls, the hint names the pattern (Batch 5 §5.1)', async () => {
    // We can't call runAgentTool from inside the createTool wrapper here
    // (that wraps audit + tracker.record), so we drive the tracker
    // directly to verify the public contract the system prompt depends on.
    const first = metricPatternTracker.record(
      'thread-1',
      'SELECT SUM(amount) FROM default.analytics.orders'
    );
    expect(first?.count).toBe(1);
    expect(metricPatternTracker.hint('thread-1')).toBeNull();
    metricPatternTracker.record('thread-1', 'SELECT SUM(amount) FROM default.analytics.orders');
    const hint = metricPatternTracker.hint('thread-1');
    expect(hint).toContain('Repeated aggregation patterns');
    expect(hint).toContain('sum(amount) over default.analytics.orders');
  });

  test('distinct patterns are counted independently and only cross-threshold ones surface in the hint', () => {
    metricPatternTracker.record('thread-2', 'SELECT SUM(amount) FROM db.orders');
    metricPatternTracker.record('thread-2', 'SELECT COUNT(*) FROM db.events');
    expect(metricPatternTracker.hint('thread-2')).toBeNull();
    metricPatternTracker.record('thread-2', 'SELECT SUM(amount) FROM db.orders');
    const hint = metricPatternTracker.hint('thread-2');
    expect(hint).toContain('sum(amount) over db.orders');
    expect(hint).not.toContain('count(*)');
  });
});

// ---------------------------------------------------------------------------
// Tool registration — writer tools carry `substantive`; render_dashboard
// (server-executed sections, per-call query cap) carries `navigation`.
// The retired render_chart / render_query_metric / compose_dashboard names
// must stay unregistered: the model sees exactly one render tool.
// ---------------------------------------------------------------------------

describe('agent tool registration', () => {
  test('define_model, define_metric use substantive and the read tools use navigation; frozen dashboard creation tools and retired render names are gone; app tools are bound', () => {
    // We don't import createAgentTools here (it would pull in the whole LangChain
    // tool wiring), but the function we just tested is dispatched from the same
    // createTool entry — and the test below locks the tool name -> category map
    // that the budget loop consumes.
    const expectedCategoryByTool: Record<string, 'substantive' | 'navigation'> = {
      define_model: 'substantive',
      define_metric: 'substantive',
      render_app: 'substantive',
      get_app_spec: 'navigation',
      patch_app: 'substantive',
      read_upload_document: 'navigation',
      search_knowledge: 'navigation',
      list_dashboards: 'navigation',
      list_data_sources: 'navigation',
      search_catalog: 'navigation',
      list_workspace_datasets: 'navigation',
      list_data_prep_sources: 'navigation',
      profile_data_source: 'substantive',
      preview_data_transform: 'substantive',
      publish_data_transform: 'substantive',
      request_dataset_purge: 'substantive'
    };
    // Re-derive the category via the same registry the service uses.
    const tools = createAgentTools(
      env,
      makeIdentity(),
      { onToolStart() {}, onToolComplete() {} },
      { sessionId: 't' }
    );
    for (const [name, expected] of Object.entries(expectedCategoryByTool)) {
      const tool = tools.find((t) => t.name === name);
      expect(tool).toBeTruthy();
      expect(tool!.category).toBe(expected);
    }
    for (const retired of [
      'render_chart',
      'render_query_metric',
      'compose_dashboard',
      'render_dashboard',
      'create_dashboard_from_spec',
      'update_dashboard_filter'
    ]) {
      expect(tools.find((t) => t.name === retired)).toBeUndefined();
    }
  });
});

// ---------------------------------------------------------------------------
// Multi-source routing (dataConnectionId)
// ---------------------------------------------------------------------------

describe('multi-source routing', () => {
  beforeEach(async () => {
    await BASE_FIXTURES();
    await seedDataConnection({
      id: 'dc-pg',
      orgId: 'org-1',
      scope: 'org',
      createdBy: 'u-owner',
      dbType: 'postgres',
      name: 'Warehouse PG'
    });
    // Force recency order — getDefaultConnection picks the latest visible.
    await env.DB.prepare(
      "UPDATE data_connections SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = 'dc-1'"
    ).run();
    await env.DB.prepare(
      "UPDATE data_connections SET created_at = '2026-06-01T00:00:00.000Z' WHERE id = 'dc-pg'"
    ).run();
  });

  test('explicit dataConnectionId routes the query to that source', async () => {
    await runAgentTool(env, makeIdentity(), undefined, 'run_select_query', {
      sql: 'SELECT 1',
      dataConnectionId: 'dc-1'
    });
    const calls = queryConnectorSpy.mock.calls as unknown[][];
    expect(calls.length).toBeGreaterThan(0);
    expect((calls[calls.length - 1]![1] as { id: string }).id).toBe('dc-1');
  });

  test('omitted dataConnectionId with two visible sources fails fast instead of silently defaulting', async () => {
    // Silent fallback executed ClickHouse SQL on PostgreSQL (or vice versa).
    // With >1 routable source the call must name one explicitly.
    const { resolveToolConnection } = await import('./tools');
    await expect(resolveToolConnection(env, makeIdentity(), { sql: 'SELECT 1' })).rejects.toThrow(
      /Multiple data sources.*dataConnectionId/
    );
  });

  test('omitted dataConnectionId with a single visible source still defaults silently', async () => {
    await env.DB.prepare("DELETE FROM data_connections WHERE id = 'dc-pg'").run();
    const { resolveToolConnection } = await import('./tools');
    const resolved = await resolveToolConnection(env, makeIdentity(), { sql: 'SELECT 1' });
    expect(resolved.connection.id).toBe('dc-1');
    expect(resolved.source).toMatchObject({ id: 'dc-1', dbType: 'clickhouse' });
  });

  test('Files plus Workspace datasets require explicit source selection', async () => {
    const datasetId = '123e4567-e89b-42d3-a456-426614174000';
    const versionId = '223e4567-e89b-42d3-a456-426614174000';
    const now = new Date().toISOString();
    await env.DB.prepare(
      "INSERT INTO workspace_datasets (id, org_id, name, current_version_id, status, created_by, created_at, updated_at) VALUES (?, 'org-1', 'Orders', ?, 'ready', 'u-owner', ?, ?)"
    )
      .bind(datasetId, versionId, now, now)
      .run();
    await env.DB.prepare(
      `INSERT INTO workspace_dataset_versions
        (id, dataset_id, org_id, version_number, storage_key, transform_sql, source_refs_json, schema_json, row_count, size_bytes, sha256, status, created_by, created_at)
       VALUES (?, ?, 'org-1', 1, ?, 'SELECT 1', '[]', '[]', 1, 1, 'hash', 'ready', 'u-owner', ?)`
    )
      .bind(versionId, datasetId, datasetVersionStorageKey('org-1', datasetId, versionId), now)
      .run();
    await upsertResourcePermission(env, {
      resourceType: 'dataset',
      resourceId: datasetId,
      orgId: 'org-1',
      ownerUserId: 'u-owner',
      scope: 'org'
    });
    await env.DB.prepare(
      `INSERT INTO agent_uploads (id, org_id, user_id, name, mime, size_bytes, storage_key, table_slug, kind, status, schema_json, expires_at, created_at, is_ephemeral)
       VALUES ('upload-table', 'org-1', 'u-owner', 'table.csv', 'text/csv', 1, 'uploads/table.csv', 'table_csv', 'table', 'ready', '[{"name":"sheet","columns":[{"name":"id","type":"BIGINT"}]}]', '9999-12-31T00:00:00.000Z', ?, 0)`
    )
      .bind(now)
      .run();

    const { resolveToolConnection } = await import('./tools');
    await expect(resolveToolConnection(env, makeIdentity(), { sql: 'SELECT 1' })).rejects.toThrow(
      /Workspace datasets.*Files|Files.*Workspace datasets/
    );
    const explicit = await resolveToolConnection(env, makeIdentity(), {
      dataConnectionId: '__workspace_datasets__'
    });
    expect(explicit.connection.workspaceDatasetCatalog?.versions.size).toBe(1);
  });

  test('unknown or invisible ids fail with list_data_sources guidance', async () => {
    await expect(
      runAgentTool(env, makeIdentity(), undefined, 'run_select_query', {
        sql: 'SELECT 1',
        dataConnectionId: 'dc-nope'
      })
    ).rejects.toThrow('list_data_sources');
    // Personal source owned by someone else is invisible to u-owner.
    await seedDataConnection({
      id: 'dc-hidden',
      orgId: 'org-1',
      scope: 'personal',
      createdBy: 'u-other'
    });
    await expect(
      runAgentTool(env, makeIdentity(), undefined, 'run_select_query', {
        sql: 'SELECT 1',
        dataConnectionId: 'dc-hidden'
      })
    ).rejects.toThrow('list_data_sources');
  });

  test('list_data_sources returns every visible source with the default marked', async () => {
    const { runAgentTool: run } = await import('./tools');
    const result = (await run(env, makeIdentity(), undefined, 'list_data_sources', {})) as {
      sources: Array<{ id: string; name: string; dbType: string; isDefault: boolean }>;
    };
    const byId = new Map(result.sources.map((s) => [s.id, s]));
    expect(byId.get('dc-1')).toMatchObject({ name: 'DB', dbType: 'clickhouse', isDefault: false });
    expect(byId.get('dc-pg')).toMatchObject({
      name: 'Warehouse PG',
      dbType: 'postgres',
      isDefault: true
    });
  });

  test('list_data_sources with zero sources returns an empty list, not a denial', async () => {
    await env.DB.prepare("DELETE FROM data_connections WHERE id IN ('dc-1', 'dc-pg')").run();
    const result = (await runAgentTool(
      env,
      makeIdentity(),
      undefined,
      'list_data_sources',
      {}
    )) as {
      sources: unknown[];
    };
    expect(result.sources).toEqual([]);
  });

  test('buildDataSourcesSection lists sources, ids, default and both dialects', async () => {
    const { buildDataSourcesSection } = await import('./system-prompt');
    const section = await buildDataSourcesSection(env, makeIdentity(), 'dc-pg');
    expect(section).toContain('Warehouse PG');
    expect(section).toContain('`dc-pg`');
    expect(section).toContain('[default]');
    expect(section).toContain('dataConnectionId');
    expect(section).toContain('no cross-database JOIN');
    expect(section).toContain('postgres');
    expect(section).toContain('clickhouse');
  });
});

describe('cross-source miss guidance', () => {
  // Fetch stub mirrors the REAL connector shapes: /tree returns database
  // names only (no embedded tables), /tables returns the table list for the
  // requested database. Keyed on each connection's config tag (the real
  // metadata endpoint receives the connection config as query params).
  const TREES: Record<string, { databases: Array<{ name: string; has_schemas: boolean }> }> = {
    pg: {
      databases: [
        { name: 'chainlake', has_schemas: false },
        { name: 'emptydb', has_schemas: false }
      ]
    },
    ch: { databases: [{ name: 'chui', has_schemas: false }] }
  };
  const TABLES: Record<string, Array<{ name: string; type: string }>> = {
    'pg/chainlake': [{ name: 'orders', type: 'table' }],
    'pg/emptydb': [],
    'ch/chui': [{ name: 'events', type: 'table' }]
  };

  beforeEach(async () => {
    await BASE_FIXTURES();
    await seedDataConnection({
      id: 'dc-pg',
      orgId: 'org-1',
      scope: 'org',
      createdBy: 'u-owner',
      dbType: 'postgres',
      name: 'Warehouse PG',
      configJson: '{"tag":"pg"}'
    });
    await env.DB.prepare(
      'UPDATE data_connections SET config_json = \'{"tag":"ch"}\' WHERE id = \'dc-1\''
    ).run();
    await env.DB.prepare(
      "UPDATE data_connections SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = 'dc-1'"
    ).run();
    await env.DB.prepare(
      "UPDATE data_connections SET created_at = '2026-06-01T00:00:00.000Z' WHERE id = 'dc-pg'"
    ).run();
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      if (url.includes('/connectors/metadata/tree')) {
        const tag = new URL(url).searchParams.get('tag') ?? '';
        const body = TREES[tag] ?? { databases: [] };
        return new Response(JSON.stringify(body), {
          headers: { 'content-type': 'application/json' }
        });
      }
      if (url.includes('/connectors/metadata/tables')) {
        const parsed = new URL(url);
        const tag = parsed.searchParams.get('tag') ?? '';
        const database = parsed.searchParams.get('database') ?? '';
        const tables = TABLES[`${tag}/${database}`] ?? [];
        return new Response(JSON.stringify({ tables }), {
          headers: { 'content-type': 'application/json' }
        });
      }
      return realFetch(input as never);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    }) as any;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).__restoreFetch = () => {
      globalThis.fetch = realFetch;
    };
  });

  afterEach(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).__restoreFetch?.();
  });

  test('database missing locally but present elsewhere fails with a redirect, not an empty list', async () => {
    // dc-pg (postgres) is the named source here; chui lives on dc-1 (clickhouse).
    // (Two sources are visible, so the id must be explicit — see multi-source routing.)
    await expect(
      runAgentTool(env, makeIdentity(), undefined, 'list_tables', {
        database: 'chui',
        dataConnectionId: 'dc-pg'
      })
    ).rejects.toThrow('dc-1');
  });

  test('existing-but-empty database returns an empty list without a redirect', async () => {
    const result = (await runAgentTool(env, makeIdentity(), undefined, 'list_tables', {
      database: 'emptydb',
      dataConnectionId: 'dc-pg'
    })) as { tables: unknown[] };
    expect(result.tables).toEqual([]);
  });

  test('explicit dataConnectionId on the right source resolves normally with source attached', async () => {
    const result = (await runAgentTool(env, makeIdentity(), undefined, 'list_tables', {
      database: 'chui',
      dataConnectionId: 'dc-1'
    })) as { source: { id: string; name: string }; tables: Array<{ name: string }> };
    expect(result.source.id).toBe('dc-1');
    expect(result.tables.map((t) => t.name)).toEqual(['events']);
  });

  test('list_databases carries the resolved source', async () => {
    const result = (await runAgentTool(env, makeIdentity(), undefined, 'list_databases', {
      dataConnectionId: 'dc-1'
    })) as { source: { id: string; name: string }; databases: Array<{ name: string }> };
    expect(result.source).toMatchObject({ id: 'dc-1' });
    expect(result.databases.map((d) => d.name)).toEqual(['chui']);
  });

  test('regression: tables come from /tables even though /tree carries no tables (ClickHouse chainlake case)', async () => {
    // The reported production bug: /tree only returns names, so parsing
    // node.tables always yielded []. The fix loads via /tables instead.
    const result = (await runAgentTool(env, makeIdentity(), undefined, 'list_tables', {
      database: 'chainlake',
      dataConnectionId: 'dc-pg'
    })) as { database: string; tables: Array<{ name: string }> };
    expect(result.database).toBe('chainlake');
    expect(result.tables.map((t) => t.name)).toEqual(['orders']);
  });

  test('unknown database throws instead of returning a misleading empty list', async () => {
    await expect(
      runAgentTool(env, makeIdentity(), undefined, 'list_tables', {
        database: 'nope',
        dataConnectionId: 'dc-pg'
      })
    ).rejects.toThrow(/not found|list_databases/i);
  });
});

describe('unified render_dashboard (Phase 1)', () => {
  beforeEach(BASE_FIXTURES);

  function renderDashboardTool() {
    // Frozen path (Batch App-3): render_dashboard is no longer bound in
    // createAgentTools, so drive the frozen runner directly.
    return {
      execute: async (args: Record<string, unknown>) => {
        try {
          return await runAgentTool(
            env,
            makeIdentity(),
            undefined,
            'render_dashboard',
            args,
            's-dash'
          );
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      }
    };
  }

  test('sql section executes server-side and embeds data with query stripped', async () => {
    const result = (await renderDashboardTool().execute({
      dslJson: JSON.stringify({
        version: '1',
        title: 'Wallet',
        sections: [
          {
            type: 'chart',
            title: 'Inflow',
            chart_type: 'bar',
            query: { sql: 'SELECT chain, sum(amount) FROM t GROUP BY chain' }
          }
        ]
      })
    })) as Record<string, unknown>;
    expect(result.ok).toBe(true);
    const sections = result.sections as Array<Record<string, unknown>>;
    expect(sections).toHaveLength(1);
    expect(sections[0].status).toBe('success');
    expect(typeof sections[0].chartId).toBe('string');
    const dsl = result.dsl as {
      sections: Array<{
        data: { series: Array<{ name: string; data: number[] }> };
        query?: unknown;
        query_id?: string;
      }>;
    };
    expect(dsl.sections[0].data.series).toEqual([{ name: 'metric_value', data: [100] }]);
    expect(dsl.sections[0].query).toBeUndefined();
    expect(typeof dsl.sections[0].query_id).toBe('string');
    // A chart asset was persisted for refresh/compose.
    const asset = await env.DB.prepare('SELECT COUNT(*) AS n FROM charts WHERE id = ?')
      .bind(sections[0].chartId as string)
      .first<{ n: number }>();
    expect(asset?.n).toBe(1);
  });

  test('metric section reuses the metric engine asset without double-insert', async () => {
    const { modelId } = await seedModel();
    const { metricId } = await seedMetric({ modelId });
    const before = await env.DB.prepare('SELECT COUNT(*) AS n FROM charts').first<{ n: number }>();
    const result = (await renderDashboardTool().execute({
      dslJson: JSON.stringify({
        version: '1',
        title: 'Wallet',
        sections: [
          {
            type: 'chart',
            title: 'Inflow',
            chart_type: 'bar',
            query: { metric: { metricId, groupBy: ['chain'] } }
          }
        ]
      })
    })) as Record<string, unknown>;
    expect(result.ok).toBe(true);
    const sections = result.sections as Array<Record<string, unknown>>;
    expect(sections[0].status).toBe('success');
    const after = await env.DB.prepare('SELECT COUNT(*) AS n FROM charts').first<{ n: number }>();
    // Exactly one chart row: the handler's own (no duplicate from the section loop).
    expect((after?.n ?? 0) - (before?.n ?? 0)).toBe(1);
    const dsl = result.dsl as { sections: Array<{ data: { series: unknown[] } }> };
    expect(dsl.sections[0].data.series.length).toBeGreaterThan(0);
  });

  test('one failing section does not sink the dashboard (partial failure)', async () => {
    queryConnectorSpy.mockImplementationOnce(() =>
      Promise.reject(new Error('Connector error (500): Code: 159. max_bytes_to_read exceeded'))
    );
    const result = (await renderDashboardTool().execute({
      dslJson: JSON.stringify({
        version: '1',
        title: 'Wallet',
        sections: [
          { type: 'chart', title: 'Bad', chart_type: 'bar', query: { sql: 'SELECT 1' } },
          {
            type: 'chart',
            title: 'Good',
            chart_type: 'bar',
            query: { sql: 'SELECT chain, sum(amount) FROM t GROUP BY chain' }
          }
        ]
      })
    })) as Record<string, unknown>;
    expect(result.ok).toBe(false);
    expect(result.failedCount).toBe(1);
    expect(typeof result.caveat).toBe('string');
    const sections = result.sections as Array<Record<string, unknown>>;
    expect(sections[0].status).toBe('failed');
    expect(sections[1].status).toBe('success');
    const dsl = result.dsl as { sections: Array<{ error?: string; data: { series: unknown[] } }> };
    expect(typeof dsl.sections[0].error).toBe('string');
    expect(dsl.sections[0].data.series).toEqual([]);
    expect(dsl.sections[1].data.series.length).toBeGreaterThan(0);
  });

  test('more than 8 query sections is rejected', async () => {
    const result = (await renderDashboardTool().execute({
      dslJson: JSON.stringify({
        version: '1',
        title: 'Big',
        sections: Array.from({ length: 9 }, (_, i) => ({
          type: 'chart',
          title: `C${i}`,
          chart_type: 'bar',
          query: { sql: 'SELECT 1' }
        }))
      })
    })) as Record<string, unknown>;
    expect(typeof result.error).toBe('string');
    expect(result.error as string).toContain('At most 8');
  });

  test('save persists the dashboard via the compose path', async () => {
    const result = (await renderDashboardTool().execute({
      dslJson: JSON.stringify({
        version: '1',
        title: 'Wallet',
        sections: [
          {
            type: 'chart',
            title: 'Inflow',
            chart_type: 'bar',
            query: { sql: 'SELECT chain, sum(amount) FROM t GROUP BY chain' }
          }
        ]
      }),
      save: { title: 'Wallet board' }
    })) as Record<string, unknown>;
    expect(result.ok).toBe(true);
    const saved = result.saved as { dashboard: { id: string } };
    expect(saved.dashboard.id).toBeTruthy();
    const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM dashboards WHERE id = ?')
      .bind(saved.dashboard.id)
      .first<{ n: number }>();
    expect(row?.n).toBe(1);
  });

  test('sections spanning two tables raise a cross-table caveat', async () => {
    // Live case: resume skill categories pasted into a census dashboard. The
    // server cannot judge intent, but it can refuse to stay silent.
    const result = (await renderDashboardTool().execute({
      dslJson: JSON.stringify({
        version: '1',
        title: 'Mixed',
        sections: [
          {
            type: 'chart',
            title: 'A',
            chart_type: 'bar',
            query: { sql: 'SELECT a, sum(b) FROM tbl_one GROUP BY a' }
          },
          {
            type: 'chart',
            title: 'B',
            chart_type: 'bar',
            query: { sql: 'SELECT x, sum(y) FROM tbl_two GROUP BY x' }
          }
        ]
      })
    })) as Record<string, unknown>;
    expect(result.ok).toBe(true);
    expect(typeof result.caveat).toBe('string');
    expect(result.caveat as string).toContain('tbl_one');
    expect(result.caveat as string).toContain('tbl_two');
    expect(result.announcement as string).toContain('tbl_one');
  });

  test('single-table dashboard carries no cross-table caveat', async () => {
    const result = (await renderDashboardTool().execute({
      dslJson: JSON.stringify({
        version: '1',
        title: 'Single',
        sections: [
          {
            type: 'chart',
            title: 'A',
            chart_type: 'bar',
            query: { sql: 'SELECT a, sum(b) FROM tbl_one GROUP BY a' }
          },
          {
            type: 'chart',
            title: 'B',
            chart_type: 'bar',
            query: { sql: 'SELECT a, sum(c) FROM tbl_one GROUP BY a' }
          }
        ]
      })
    })) as Record<string, unknown>;
    expect(result.ok).toBe(true);
    expect(result.caveat).toBeUndefined();
  });

  test('CTE aliases are not counted as separate source tables', async () => {
    // Live false positive: one census file queried through WITH ages AS (...),
    // base AS (...) was reported as a cross-table (mixed documents) board.
    const result = (await renderDashboardTool().execute({
      dslJson: JSON.stringify({
        version: '1',
        title: 'CTE single source',
        sections: [
          {
            type: 'chart',
            title: 'A',
            chart_type: 'bar',
            query: {
              sql: 'WITH ages AS (SELECT a, sum(b) AS total FROM tbl_one GROUP BY a), base AS (SELECT a, total FROM ages) SELECT a, total FROM base'
            }
          },
          {
            type: 'chart',
            title: 'B',
            chart_type: 'line',
            query: {
              sql: 'WITH base AS (SELECT a, sum(c) AS total FROM tbl_one GROUP BY a) SELECT a, total FROM base'
            }
          }
        ]
      })
    })) as Record<string, unknown>;
    expect(result.ok).toBe(true);
    expect(result.caveat).toBeUndefined();
  });

  test('pure-inline dashboard needs no data source and returns dsl untouched', async () => {
    const result = (await renderDashboardTool().execute({
      dslJson: JSON.stringify({
        version: '1',
        title: 'Static',
        sections: [
          {
            type: 'chart',
            title: 'C',
            chart_type: 'bar',
            data: { categories: ['a'], series: [{ name: 's', data: [1] }] }
          }
        ]
      })
    })) as Record<string, unknown>;
    expect(result.ok).toBe(true);
    expect(result.executedQueries).toBe(0);
    const dsl = result.dsl as { sections: Array<{ data: { series: Array<{ name: string }> } }> };
    expect(dsl.sections[0].data.series).toEqual([{ name: 's', data: [1] }]);
  });
});

describe('scan-limit guidance', () => {
  beforeEach(BASE_FIXTURES);

  test('scanLimitGuidance matches guardrail breaches and ignores other errors', async () => {
    const { scanLimitGuidance } = await import('./tools');
    expect(
      scanLimitGuidance('Connector error (500): Code: 159. max_bytes_to_read (1.00 GiB) exceeded')
    ).toContain('Do NOT retry');
    expect(scanLimitGuidance('Query exceeded max_execution_time')).toContain('Do NOT retry');
    expect(scanLimitGuidance('Table "nope" not found')).toBeNull();
    expect(scanLimitGuidance(null)).toBeNull();
  });

  test('successful-but-empty metric section carries diagnostics, not just an empty card', async () => {
    // Live case: three metric runs, rowCount 0, no error — the model declared
    // the channel broken. The empty section must force a sourceSql diff instead.
    const { modelId } = await seedModel();
    const { metricId } = await seedMetric({ modelId });
    queryConnectorSpy.mockImplementationOnce(() =>
      Promise.resolve({
        data: [],
        meta: [
          { name: 'chain', type: 'String' },
          { name: 'metric_value', type: 'UInt64' }
        ],
        rows: 0,
        stats: {}
      })
    );
    const tool = {
      // Frozen path (Batch App-3): render_dashboard is no longer bound in
      // createAgentTools, so drive the frozen runner directly.
      execute: async (args: Record<string, unknown>) => {
        try {
          return await runAgentTool(
            env,
            makeIdentity(),
            undefined,
            'render_dashboard',
            args,
            's-empty'
          );
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      }
    };
    const result = (await tool.execute({
      dslJson: JSON.stringify({
        version: '1',
        title: 'Empty',
        sections: [
          {
            type: 'chart',
            title: 'Inflow',
            chart_type: 'bar',
            query: { metric: { metricId, groupBy: ['chain'] } }
          }
        ]
      })
    })) as Record<string, unknown>;
    const sections = result.sections as Array<Record<string, unknown>>;
    expect(sections[0].status).toBe('empty');
    expect(sections[0].rows).toBe(0);
    expect(typeof sections[0].diagnostics).toBe('string');
    expect(sections[0].diagnostics as string).toContain('sourceSql');
  });

  test('run_select_query hitting the scan cap surfaces error + guidance (no blind retry)', async () => {
    // The connector mock rejects like ClickHouse does on a guardrail
    // breach; the wrapper must translate it into error + retry guidance
    // instead of a bare error the model would retry verbatim.
    queryConnectorSpy.mockImplementationOnce(() =>
      Promise.reject(
        new Error('Connector error (500): Code: 159. max_bytes_to_read (1.00 GiB) exceeded')
      )
    );
    const tools = createAgentTools(
      env,
      makeIdentity(),
      { onToolStart() {}, onToolComplete() {} },
      { sessionId: 's-scan' }
    );
    const tool = tools.find((t) => t.name === 'run_select_query');
    const result = (await tool!.execute({
      sql: 'SELECT sum(vol_in) FROM chainlake.sem_bsc_wallet_flow_hourly'
    })) as Record<string, unknown>;
    expect(typeof result.error).toBe('string');
    expect(typeof result.guidance).toBe('string');
    expect(result.guidance as string).toContain('sem_*');
  });
});

describe('Batch 5 — dashboard spec patch tools', () => {
  const v2 = (title: string) => ({
    version: 2,
    title,
    cards: [{ id: 'c1', kind: 'text', markdown: 'hello' }],
    layout: [{ cardId: 'c1', x: 0, y: 0, w: 12, h: 2 }]
  });

  async function seedV2Board(id: string, title: string, owner = 'u-owner'): Promise<void> {
    await seedProject({ orgId: 'org-1', createdBy: 'u-owner' });
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO dashboards (id, org_id, user_id, title, is_public, folder_id, dsl_json, created_at, updated_at)
       VALUES (?, 'org-1', ?, ?, 0, NULL, ?, ?, ?)`
    )
      .bind(id, owner, title, JSON.stringify(v2(title)), now, now)
      .run();
    await upsertResourcePermission(env, {
      resourceType: 'dashboard',
      resourceId: id,
      orgId: 'org-1',
      ownerUserId: owner,
      scope: 'personal'
    });
  }

  async function seedMetricStack(): Promise<{ metricId: string }> {
    await seedDataConnection({ id: 'dc-1', orgId: 'org-1', scope: 'org', createdBy: 'u-owner' });
    const modelRes = await handleModels(
      env,
      makeIdentity({ sub: 'u-owner' }),
      new Request('https://gateway/api/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Orders Model',
          baseTable: 'default.analytics.orders',
          dataConnectionId: 'dc-1',
          dimensions: [
            { name: 'chain', column: 'chain' },
            { name: 'amount', column: 'amount' }
          ]
        })
      }),
      new URL('https://gateway/api/models')
    );
    const modelId = ((await modelRes.json()) as { data: { id: string } }).data.id;
    const metricRes = await handleMetrics(
      env,
      makeIdentity({ sub: 'u-owner' }),
      new Request('https://gateway/api/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Revenue', modelId, aggregation: 'sum', expression: 'amount' })
      }),
      new URL('https://gateway/api/metrics')
    );
    return { metricId: ((await metricRes.json()) as { data: { id: string } }).data.id };
  }

  test('get returns draft + baseVersion for editors, published + readOnly for viewers', async () => {
    await seedV2Board('d-spec', 'Board');
    await upsertResourcePermission(env, {
      resourceType: 'dashboard',
      resourceId: 'd-spec',
      orgId: 'org-1',
      ownerUserId: 'u-owner',
      scope: 'personal',
      sharedWithUsers: ['u-viewer']
    });
    const editor = await runAgentTool(
      env,
      makeIdentity({ sub: 'u-owner' }),
      undefined,
      'get_dashboard_spec',
      { dashboardId: 'd-spec' }
    );
    expect(editor).toMatchObject({ ok: true, readOnly: false, baseVersion: 0 });
    expect((editor.spec as { title: string }).title).toBe('Board');

    const viewer = await runAgentTool(
      env,
      makeIdentity({ sub: 'u-viewer' }),
      undefined,
      'get_dashboard_spec',
      { dashboardId: 'd-spec' }
    );
    // Nothing published yet (direct SQL seed skips the v1 seed): honest error.
    expect(viewer).toMatchObject({ ok: false });
  });

  test('patch applies ops, bumps rev, and returns summary + inverse + announcement', async () => {
    await seedV2Board('d-patch', 'Board');
    const result = await runAgentTool(
      env,
      makeIdentity({ sub: 'u-owner' }),
      undefined,
      'patch_dashboard',
      {
        dashboardId: 'd-patch',
        baseVersion: 0,
        opsJson: JSON.stringify([
          { op: 'set_title', title: 'Renamed' },
          { op: 'add_card', card: { id: 'c2', kind: 'text', markdown: 'second' } }
        ])
      }
    );
    expect(result).toMatchObject({ ok: true, appliedCount: 2, baseVersion: 1 });
    expect(result.summary).toEqual(['Renamed dashboard to "Renamed"', 'Added text card "c2"']);
    expect(Array.isArray(result.inverseOps)).toBe(true);
    expect(typeof result.announcement).toBe('string');
    const stored = await env.DB.prepare(
      'SELECT dsl_json AS d, dsl_rev AS r FROM dashboards WHERE id = ?'
    )
      .bind('d-patch')
      .first<{ d: string; r: number }>();
    expect(stored?.r).toBe(1);
    expect((JSON.parse(stored!.d) as { title: string }).title).toBe('Renamed');
  });

  test('stale baseVersion is rejected with the latest spec; nothing is written', async () => {
    await seedV2Board('d-stale', 'Board');
    await runAgentTool(env, makeIdentity({ sub: 'u-owner' }), undefined, 'patch_dashboard', {
      dashboardId: 'd-stale',
      baseVersion: 0,
      opsJson: JSON.stringify([{ op: 'set_title', title: 'First' }])
    });
    const stale = await runAgentTool(
      env,
      makeIdentity({ sub: 'u-owner' }),
      undefined,
      'patch_dashboard',
      {
        dashboardId: 'd-stale',
        baseVersion: 0,
        opsJson: JSON.stringify([{ op: 'set_title', title: 'Second' }])
      }
    );
    expect(stale).toMatchObject({ ok: false, stale: true, baseVersion: 1 });
    expect((stale.spec as { title: string }).title).toBe('First');
  });

  test('invalid ops and read-only callers get structured errors', async () => {
    await seedV2Board('d-err', 'Board');
    await upsertResourcePermission(env, {
      resourceType: 'dashboard',
      resourceId: 'd-err',
      orgId: 'org-1',
      ownerUserId: 'u-owner',
      scope: 'personal',
      sharedWithUsers: ['u-viewer']
    });
    const bad = await runAgentTool(
      env,
      makeIdentity({ sub: 'u-owner' }),
      undefined,
      'patch_dashboard',
      {
        dashboardId: 'd-err',
        baseVersion: 0,
        opsJson: JSON.stringify([{ op: 'remove_card', cardId: 'nope' }])
      }
    );
    expect(bad.ok).toBe(false);
    expect(typeof bad.error).toBe('string');

    const denied = await runAgentTool(
      env,
      makeIdentity({ sub: 'u-viewer', organizationRole: 'org:member' }),
      undefined,
      'patch_dashboard',
      {
        dashboardId: 'd-err',
        baseVersion: 0,
        opsJson: JSON.stringify([{ op: 'set_title', title: 'Nope' }])
      }
    );
    expect(denied).toMatchObject({ ok: false });
    expect(String(denied.error)).toMatch(/read-only/i);
  });

  test('touched metric queries are trial-run; failures write nothing', async () => {
    await seedV2Board('d-trial', 'Board');
    const { metricId } = await seedMetricStack();
    // Bogus metric id: trial must fail and the draft must be untouched.
    const failed = await runAgentTool(
      env,
      makeIdentity({ sub: 'u-owner' }),
      undefined,
      'patch_dashboard',
      {
        dashboardId: 'd-trial',
        baseVersion: 0,
        opsJson: JSON.stringify([
          {
            op: 'add_card',
            card: {
              id: 'c9',
              kind: 'chart',
              title: 'Bad metric chart',
              inline: {
                viz: { type: 'bar', mapping: {} },
                query: { kind: 'metric', metrics: ['m-missing'], groupBy: ['chain'] }
              }
            }
          }
        ])
      }
    );
    expect(failed.ok).toBe(false);
    expect(failed.failures).toHaveLength(1);
    const stored = await env.DB.prepare(
      'SELECT dsl_json AS d, dsl_rev AS r FROM dashboards WHERE id = ?'
    )
      .bind('d-trial')
      .first<{ d: string; r: number }>();
    expect(stored?.r).toBe(0);

    // Real metric: trial passes and the card lands.
    const good = await runAgentTool(
      env,
      makeIdentity({ sub: 'u-owner' }),
      undefined,
      'patch_dashboard',
      {
        dashboardId: 'd-trial',
        baseVersion: 0,
        opsJson: JSON.stringify([
          {
            op: 'add_card',
            card: {
              id: 'c9',
              kind: 'chart',
              title: 'Revenue by chain',
              inline: {
                viz: { type: 'bar', mapping: {} },
                query: { kind: 'metric', metrics: [metricId], groupBy: ['chain'] }
              }
            }
          }
        ])
      }
    );
    expect(good).toMatchObject({ ok: true, appliedCount: 1, baseVersion: 1 });
    // The trial execution is audited like previews.
    const trials = await env.DB.prepare(
      "SELECT source FROM queries WHERE source = 'metric_query'"
    ).all<{ source: string }>();
    expect((trials.results ?? []).length).toBeGreaterThan(0);
  });

  test('create_dashboard_from_spec persists a board like render_dashboard', async () => {
    await seedProject({ orgId: 'org-1', createdBy: 'u-owner' });
    const result = await runAgentTool(
      env,
      makeIdentity({ sub: 'u-owner' }),
      undefined,
      'create_dashboard_from_spec',
      {
        dslJson: JSON.stringify({
          version: '1',
          title: 'Spec Board',
          sections: [{ type: 'text', content: 'hi' }]
        })
      }
    );
    expect((result as { ok: boolean }).ok ?? result.id).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// Batch SLayer — compiler-mode tools (Phase 2c)
// ---------------------------------------------------------------------------

describe('agent tools: slayer_search / slayer_inspect / slayer_query + formula metric', () => {
  beforeEach(BASE_FIXTURES);

  let realFetch: typeof fetch | undefined;
  let sidecarCalls: Array<{ url: string; method: string }> = [];

  function stubSidecar(): void {
    realFetch = globalThis.fetch;
    sidecarCalls = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      sidecarCalls.push({ url, method: (init?.method ?? 'GET').toUpperCase() });
      if (url.includes('/datasources/')) {
        return Response.json({ detail: 'not found' }, { status: 404 });
      }
      if (url.endsWith('/datasources')) {
        return Response.json({ status: 'created' });
      }
      if (url.endsWith('/query')) {
        return Response.json({
          data: [],
          row_count: 0,
          columns: ['chain'],
          sql: 'SELECT chain, sum(amount) AS v FROM "default"."analytics"."orders" GROUP BY chain LIMIT 100'
        });
      }
      if (url.includes('/models/')) {
        return Response.json({ status: 'updated' });
      }
      return Response.json({ detail: 'not stubbed' }, { status: 500 });
    }) as typeof fetch;
  }

  afterEach(() => {
    if (realFetch) {
      globalThis.fetch = realFetch;
      realFetch = undefined;
    }
  });

  test('define_metric stores an optional formula verbatim', async () => {
    const { modelId } = await seedModel();
    // Formula writes are dry-run validated against the sidecar.
    stubSidecar();
    const result = await runAgentTool(env, makeIdentity(), undefined, 'define_metric', {
      name: 'AOV',
      modelId,
      aggregation: 'avg',
      expression: 'amount',
      formula: 'sum(amount) / count(*)'
    });
    expect(result.error).toBeUndefined();
    const row = await env.DB.prepare(
      'SELECT formula, aggregation FROM metrics WHERE model_id = ? AND name = ?'
    )
      .bind(modelId, 'AOV')
      .first<{ formula: string | null; aggregation: string }>();
    expect(row?.formula).toBe('sum(amount) / count(*)');
    expect(row?.aggregation).toBe('avg');
  });

  test('slayer_search finds models by keyword with canonical slayer ids', async () => {
    await seedModel({ name: 'Orders Model' });
    stubSidecar();
    const result = await runAgentTool(env, makeIdentity(), undefined, 'slayer_search', {
      q: 'orders'
    });
    const out = result as { hits: Array<{ kind: string; slayerId: string; modelId: string }> };
    expect(out.hits.length).toBeGreaterThan(0);
    expect(out.hits[0].kind).toBe('model');
    expect(out.hits[0].slayerId).toBe('org_org_1__DB.org_org_1__Orders_Model');
    expect(sidecarCalls).toHaveLength(0);
  });

  test('slayer_inspect returns the converted document without touching the sidecar', async () => {
    const { modelId } = await seedModel();
    stubSidecar();
    const result = await runAgentTool(env, makeIdentity(), undefined, 'slayer_inspect', {
      modelId
    });
    const out = result as { slayer: { name: string; measures: unknown[] } };
    expect(out.slayer.name).toBe('org_org_1__Orders_Model');
    expect(sidecarCalls).toHaveLength(0);
  });

  test('slayer_query compiles via dry_run then executes on the model connection', async () => {
    const { modelId } = await seedModel();
    stubSidecar();
    const result = await runAgentTool(env, makeIdentity(), undefined, 'slayer_query', {
      modelId,
      measures: ['sum(amount)'],
      dimensions: ['chain']
    });
    const out = result as { status: string; rows: unknown[]; sql: string; queryId: string };
    expect(out.status).toBe('success');
    expect(out.sql).toContain('SELECT');
    expect(out.rows).toEqual([{ metric_value: 100, chain: 'eth' }]);
    expect(sidecarCalls.some((c) => c.url.endsWith('/query') && c.method === 'POST')).toBe(true);
  });

  test('slayer_query forwards timeGrain/timeDimension as time_dimensions', async () => {
    const { modelId } = await seedModel();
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
    const bodies: unknown[] = [];
    const savedFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const method = (init?.method ?? 'GET').toUpperCase();
        sidecarCalls.push({ url, method });
        let body: unknown = null;
        try {
          body = init?.body ? JSON.parse(init.body as string) : null;
        } catch {
          body = null;
        }
        if (url.endsWith('/query')) bodies.push(body);
        if (url.includes('/datasources/'))
          return Response.json({ detail: 'not found' }, { status: 404 });
        if (url.endsWith('/datasources')) return Response.json({ status: 'created' });
        if (url.endsWith('/query')) {
          return Response.json({
            data: [],
            row_count: 0,
            columns: ['chain'],
            sql: 'SELECT chain, sum(amount) AS v FROM t GROUP BY chain LIMIT 100'
          });
        }
        return Response.json({ detail: 'not stubbed' }, { status: 500 });
      }) as typeof fetch;
      const result = await runAgentTool(env, makeIdentity(), undefined, 'slayer_query', {
        modelId,
        measures: ['sum(amount)'],
        dimensions: ['chain'],
        timeGrain: 'month',
        timeDimension: 'day'
      });
      expect((result as { status: string }).status).toBe('success');
      expect(bodies).toHaveLength(1);
      expect((bodies[0] as Record<string, unknown>).time_dimensions).toEqual([
        { dimension: 'day', granularity: 'month' }
      ]);
    } finally {
      globalThis.fetch = savedFetch;
    }
  });

  test('slayer_query resolves timeGrain alone via the model time column', async () => {
    const { modelId } = await seedModel();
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
    const bodies: unknown[] = [];
    const savedFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const method = (init?.method ?? 'GET').toUpperCase();
        sidecarCalls.push({ url, method });
        let body: unknown = null;
        try {
          body = init?.body ? JSON.parse(init.body as string) : null;
        } catch {
          body = null;
        }
        if (url.endsWith('/query')) bodies.push(body);
        if (url.includes('/datasources/'))
          return Response.json({ detail: 'not found' }, { status: 404 });
        if (url.endsWith('/datasources')) return Response.json({ status: 'created' });
        if (url.endsWith('/query')) {
          return Response.json({
            data: [],
            row_count: 0,
            columns: ['chain'],
            sql: 'SELECT chain, sum(amount) AS v FROM t GROUP BY chain LIMIT 100'
          });
        }
        return Response.json({ detail: 'not stubbed' }, { status: 500 });
      }) as typeof fetch;
      const result = await runAgentTool(env, makeIdentity(), undefined, 'slayer_query', {
        modelId,
        measures: ['sum(amount)'],
        dimensions: ['chain'],
        timeGrain: 'month'
      });
      expect((result as { status: string }).status).toBe('success');
      expect((bodies[0] as Record<string, unknown>).time_dimensions).toEqual([
        { dimension: 'day', granularity: 'month' }
      ]);
    } finally {
      globalThis.fetch = savedFetch;
    }
  });

  test('slayer_query rejects a bad timeGrain without calling SLayer', async () => {
    const { modelId } = await seedModel();
    stubSidecar();
    await expect(
      runAgentTool(env, makeIdentity(), undefined, 'slayer_query', {
        modelId,
        measures: ['sum(amount)'],
        dimensions: ['chain'],
        timeGrain: 'fortnight'
      })
    ).rejects.toThrow(/timeGrain must be one of/);
    expect(sidecarCalls).toHaveLength(0);
  });

  test('slayer_query rejects an undeclared timeDimension before any SLayer call', async () => {
    const { modelId } = await seedModel();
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
    stubSidecar();
    await expect(
      runAgentTool(env, makeIdentity(), undefined, 'slayer_query', {
        modelId,
        measures: ['sum(amount)'],
        dimensions: ['chain'],
        timeGrain: 'month',
        timeDimension: 'nope'
      })
    ).rejects.toThrow(/declared time column/);
    expect(sidecarCalls).toHaveLength(0);
  });

  test('slayer_query timeGrain on a model without a time column fails before SLayer', async () => {
    const { modelId } = await seedModel();
    stubSidecar();
    await expect(
      runAgentTool(env, makeIdentity(), undefined, 'slayer_query', {
        modelId,
        measures: ['sum(amount)'],
        dimensions: ['chain'],
        timeGrain: 'month'
      })
    ).rejects.toThrow(/time column/);
    expect(sidecarCalls).toHaveLength(0);
  });
});
