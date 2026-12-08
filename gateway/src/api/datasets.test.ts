import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DeleteObjectCommand } from '@aws-sdk/client-s3';
import type { Env, Identity } from '../types';
import { __setDatasetFetchForTests, __setDatasetS3ClientForTests, handleDatasets, workspaceStorageSegment } from './datasets';

const MIGRATIONS_DIR = join(import.meta.dir, '..', '..', 'migrations');

function makeDb(sqlite: Database): Env['DB'] {
  function prepare(sql: string) {
    function bound(args: unknown[]) {
      return {
        async first<T>(): Promise<T | null> {
          return (sqlite.prepare(sql).get(...(args as never[])) ?? null) as T | null;
        },
        async all<T>(): Promise<{ results: T[] }> {
          return { results: sqlite.prepare(sql).all(...(args as never[])) as T[] };
        },
        async run(): Promise<{ meta: { changes: number } }> {
          const result = sqlite.prepare(sql).run(...(args as never[]));
          return { meta: { changes: result.changes } };
        }
      };
    }
    return {
      bind(...args: unknown[]) { return bound(args); },
      first<T>() { return bound([]).first<T>(); },
      all<T>() { return bound([]).all<T>(); },
      run() { return bound([]).run(); }
    };
  }
  return {
    prepare,
    async batch(statements: Array<{ run(): Promise<unknown> }>) {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      return results;
    }
  } as unknown as Env['DB'];
}

function applyMigrations(sqlite: Database): void {
  const files = readdirSync(MIGRATIONS_DIR).filter((file) => file.endsWith('.sql')).sort();
  for (const file of files) sqlite.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
}

function actor(orgId = 'org-a', sub = 'user-a'): Identity {
  return {
    sub,
    orgId,
    organizationRole: 'org:member',
    organizations: [{ id: orgId, role: 'org:member' }],
    platformRole: 'user',
    exp: 4_102_444_800
  };
}

function request(method: string, path: string, body?: unknown, headers?: Record<string, string>): Request {
  return new Request(`https://gateway.test${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
}

async function body(response: Response): Promise<any> {
  return response.json();
}

describe('workspace datasets', () => {
  let sqlite: Database;
  let env: Env;
  let s3Calls: any[];
  let s3Failure = false;

  beforeEach(() => {
    sqlite = new Database(':memory:');
    applyMigrations(sqlite);
    env = {
      DB: makeDb(sqlite),
      HYPERDRIVE: {} as Hyperdrive,
      CONSOLE_IDENTITY_SECRET: 'test',
      CONNECTOR_ORIGIN: 'https://connector.test',
      CONNECTOR_INTERNAL_TOKEN: 'internal-test',
      MINIO_ENDPOINT: 'http://minio.test',
      MINIO_BUCKET: 'datasets',
      MINIO_ACCESS_KEY: 'test-access',
      MINIO_SECRET_KEY: 'test-secret'
    };
    s3Calls = [];
    s3Failure = false;
    __setDatasetS3ClientForTests({
      async send(command: any) {
        s3Calls.push(command);
        if (s3Failure) throw new Error('simulated storage failure');
        return {};
      }
    });
  });

  afterEach(() => {
    __setDatasetFetchForTests(undefined);
    __setDatasetS3ClientForTests(undefined);
    sqlite.close();
  });

  async function seedUpload(id = 'upload-a', owner = 'user-a', options: {
    ephemeral?: number; mime?: string; schema?: string | null; orgId?: string; storageKey?: string;
  } = {}) {
    await env.DB.prepare(
      `INSERT INTO agent_uploads (id, org_id, user_id, name, mime, size_bytes, storage_key, kind, status, schema_json, expires_at, created_at, source, is_ephemeral)
       VALUES (?, ?, ?, 'orders.csv', ?, 12, ?, 'table', 'ready', ?, ?, ?, 'api', ?)`
    ).bind(id, options.orgId ?? 'org-a', owner, options.mime ?? 'text/csv', options.storageKey ??
      (id === 'upload-a' ? 'uploads/org-a/orders.csv' : `uploads/${options.orgId ?? 'org-a'}/${id}.csv`), options.schema ?? null,
      '9999-12-31T00:00:00.000Z', new Date().toISOString(), options.ephemeral ?? 0).run();
  }

  function connectorFetch(handler: (url: URL, init: RequestInit) => unknown | Response) {
    __setDatasetFetchForTests((async (input: RequestInfo | URL, init?: RequestInit) => {
      const value = handler(new URL(String(input)), init ?? {});
      return value instanceof Response ? value : Response.json(value);
    }) as typeof fetch);
  }

  test('migration creates all four tables and accepts dataset permission records', async () => {
    const tables = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'workspace_dataset_%' ORDER BY name"
    ).all<{ name: string }>();
    expect(tables.results.map((row) => row.name)).toEqual([
      'workspace_dataset_purge_requests', 'workspace_dataset_runs', 'workspace_dataset_versions', 'workspace_datasets'
    ]);
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO workspace_datasets (id, org_id, name, status, created_by, created_at, updated_at)
       VALUES ('d1', 'org-a', 'catalog', 'draft', 'user-a', ?, ?)`
    ).bind(now, now).run();
    await env.DB.prepare(
      `INSERT INTO resource_permissions (id, resource_type, resource_id, org_id, owner_user_id, scope, shared_with_users, created_at, updated_at)
       VALUES ('rp1', 'dataset', 'd1', 'org-a', 'user-a', 'org', '[]', ?, ?)`
    ).bind(now, now).run();
    expect(await env.DB.prepare("SELECT resource_type FROM resource_permissions WHERE resource_id = 'd1'").first()).toEqual({ resource_type: 'dataset' });
    for (const table of ['workspace_dataset_versions', 'workspace_dataset_runs', 'workspace_dataset_purge_requests']) {
      expect(await env.DB.prepare(`SELECT COUNT(*) AS count FROM ${table}`).first()).toEqual({ count: 0 });
    }
  });

  test('workspace storage segments are safe, deterministic, and injective', () => {
    const colonId = workspaceStorageSegment('user:alice');
    const slashId = workspaceStorageSegment('user/alice');
    expect(colonId).toBe('w_757365723a616c696365');
    expect(slashId).toBe('w_757365722f616c696365');
    expect(colonId).not.toBe(slashId);
    expect(colonId).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(slashId).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  test('synthetic workspace IDs retain raw identity while publish, source resolution, and purge share the encoded path', async () => {
    await seedUpload('alice-upload', 'user-a', { orgId: 'user:alice', storageKey: 'uploads/alice/orders.csv' });
    let destinationKey = '';
    let previewInput: any;
    connectorFetch((url, init) => {
      if (url.pathname.endsWith('/materialize')) {
        destinationKey = JSON.parse(String(init.body)).destination_key;
        return { schema: [], schema_truncated: false, row_count: 1, byte_size: 8, checksum_sha256: '7'.repeat(64) };
      }
      previewInput = JSON.parse(String(init.body)).inputs[0];
      return { schema: [], rows: [], row_count: 0, truncated: false, warnings: [] };
    });
    const published = await body(await handleDatasets(env, actor('user:alice'), request('POST', '/api/datasets', {
      name: 'Personal workspace dataset',
      sources: [{ id: 'orders', kind: 'upload', fileId: 'alice-upload' }],
      sql: 'SELECT * FROM orders'
    }, { 'Idempotency-Key': 'alice-dataset' }), new URL('https://gateway.test/api/datasets')));
    expect(destinationKey).toMatch(/^derived\/w_757365723a616c696365\/datasets\//);
    expect(destinationKey).toMatch(/^derived\/[A-Za-z0-9_-]+\/datasets\//);
    expect((await env.DB.prepare('SELECT org_id FROM workspace_datasets WHERE id = ?').bind(published.data.datasetId).first())?.org_id).toBe('user:alice');
    expect((await env.DB.prepare("SELECT org_id FROM resource_permissions WHERE resource_type = 'dataset' AND resource_id = ?")
      .bind(published.data.datasetId).first())?.org_id).toBe('user:alice');

    const preview = await handleDatasets(env, actor('user:alice'), request('POST', '/api/datasets/preview', {
      sources: [{ id: 'published', kind: 'dataset_version', datasetId: published.data.datasetId, versionId: published.data.versionId }],
      sql: 'SELECT * FROM published'
    }), new URL('https://gateway.test/api/datasets/preview'));
    expect(preview.status).toBe(200);
    expect(previewInput.key).toBe(destinationKey);

    const purgeRequest = await body(await handleDatasets(env, actor('user:alice'), request('POST', `/api/datasets/${published.data.datasetId}/purge-request`, {}),
      new URL(`https://gateway.test/api/datasets/${published.data.datasetId}/purge-request`)));
    const purge = await handleDatasets(env, actor('user:alice'), request('DELETE', `/api/datasets/${published.data.datasetId}`, {
      confirmationId: purgeRequest.data.confirmationId
    }), new URL(`https://gateway.test/api/datasets/${published.data.datasetId}`));
    expect(purge.status).toBe(200);
    expect(s3Calls.map((call) => call.input.Key)).toEqual([destinationKey]);
  });

  test('org members see published datasets; another workspace cannot list or get them', async () => {
    await seedUpload();
    connectorFetch(() => ({ schema: [{ name: 'amount', type: 'BIGINT' }], schema_truncated: false, row_count: 3, byte_size: 42, checksum_sha256: 'a'.repeat(64) }));
    const created = await handleDatasets(env, actor(), request('POST', '/api/datasets', {
      name: 'Orders', sources: [{ id: 'orders', kind: 'upload', fileId: 'upload-a' }], sql: 'SELECT * FROM orders'
    }, { 'Idempotency-Key': 'create-orders' }), new URL('https://gateway.test/api/datasets'));
    const datasetId = (await body(created)).data.datasetId;
    const sameOrg = await body(await handleDatasets(env, actor('org-a', 'user-b'), request('GET', '/api/datasets'), new URL('https://gateway.test/api/datasets')));
    expect(sameOrg.data.map((dataset: any) => dataset.id)).toContain(datasetId);
    const foreignList = await body(await handleDatasets(env, actor('org-b', 'user-c'), request('GET', '/api/datasets'), new URL('https://gateway.test/api/datasets')));
    expect(foreignList.data).toEqual([]);
    const foreignGet = await handleDatasets(env, actor('org-b', 'user-c'), request('GET', `/api/datasets/${datasetId}`), new URL(`https://gateway.test/api/datasets/${datasetId}`));
    expect(foreignGet.status).toBe(404);
  });

  test('profile resolves only caller-owned uploads and preview persists no metadata', async () => {
    await seedUpload();
    await seedUpload('someone-elses', 'user-b');
    const calls: Array<{ url: string; init: RequestInit; payload: any }> = [];
    connectorFetch((url, init) => {
      calls.push({ url: url.toString(), init, payload: JSON.parse(String(init.body)) });
      return { sources: [{ source_id: 'orders', schema: [], row_count: 1, null_counts: {}, preview_rows: [], truncated: false, warnings: [] }] };
    });
    const profile = await handleDatasets(env, actor(), request('POST', '/api/datasets/profile', {
      sources: [{ id: 'orders', kind: 'upload', fileId: 'upload-a', bucket: 'attacker', key: 'secret' }]
    }), new URL('https://gateway.test/api/datasets/profile'));
    expect(profile.status).toBe(200);
    expect(calls[0]?.url).toBe('https://connector.test/data-prep/profile');
    expect(calls[0]?.payload).toEqual({ inputs: [{ source_id: 'orders', bucket: 'datasets', key: 'uploads/org-a/orders.csv', mime: 'text/csv' }] });
    expect((calls[0]?.init.headers as Record<string, string>)['X-Internal-Token']).toBe('internal-test');

    const preview = await handleDatasets(env, actor(), request('POST', '/api/datasets/preview', {
      sources: [{ id: 'orders', kind: 'upload', fileId: 'upload-a' }], sql: 'SELECT * FROM orders'
    }), new URL('https://gateway.test/api/datasets/preview'));
    expect(preview.status).toBe(200);
    expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM workspace_datasets').first<{ count: number }>())?.count).toBe(0);
    const denied = await handleDatasets(env, actor(), request('POST', '/api/datasets/profile', {
      sources: [{ id: 'orders', kind: 'upload', fileId: 'someone-elses' }]
    }), new URL('https://gateway.test/api/datasets/profile'));
    expect(denied.status).toBe(404);
  });

  test('personal-scope uploads resolve from a workspace context for the owner only', async () => {
    await seedUpload('personal-csv', 'user-a', { orgId: 'user:user-a', storageKey: 'uploads/user:user-a/personal.csv' });
    await seedUpload('other-personal', 'user-b', { orgId: 'user:user-b', storageKey: 'uploads/user:user-b/other.csv' });
    connectorFetch(() => ({ sources: [], }));
    const profile = await handleDatasets(env, actor('org-a', 'user-a'), request('POST', '/api/datasets/profile', {
      sources: [{ id: 'orders', kind: 'upload', fileId: 'personal-csv' }]
    }), new URL('https://gateway.test/api/datasets/profile'));
    expect(profile.status).toBe(200);
    const denied = await handleDatasets(env, actor('org-a', 'user-a'), request('POST', '/api/datasets/profile', {
      sources: [{ id: 'orders', kind: 'upload', fileId: 'other-personal' }]
    }), new URL('https://gateway.test/api/datasets/profile'));
    expect(denied.status).toBe(404);
  });

  test('rejects nine sources before calling Connector', async () => {
    let connectorCalls = 0;
    connectorFetch(() => {
      connectorCalls++;
      return { sources: [] };
    });
    const sources = Array.from({ length: 9 }, (_, index) => ({ id: `source_${index}`, kind: 'upload', fileId: `upload-${index}` }));
    const response = await handleDatasets(env, actor(), request('POST', '/api/datasets/profile', { sources }),
      new URL('https://gateway.test/api/datasets/profile'));
    expect(response.status).toBe(400);
    expect(connectorCalls).toBe(0);
  });

  test('unauthorized source leaves no dataset or reserved name and a valid retry succeeds', async () => {
    await seedUpload('private-upload', 'user-b');
    await seedUpload();
    connectorFetch(() => ({ schema: [], schema_truncated: false, row_count: 1, byte_size: 8, checksum_sha256: 'f'.repeat(64) }));
    const first = await handleDatasets(env, actor(), request('POST', '/api/datasets', {
      name: 'Retryable', sources: [{ id: 'orders', kind: 'upload', fileId: 'private-upload' }], sql: 'SELECT * FROM orders'
    }, { 'Idempotency-Key': 'private-source' }), new URL('https://gateway.test/api/datasets'));
    expect(first.status).toBe(404);
    expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM workspace_datasets').first<{ count: number }>())?.count).toBe(0);

    const retry = await handleDatasets(env, actor(), request('POST', '/api/datasets', {
      name: 'Retryable', sources: [{ id: 'orders', kind: 'upload', fileId: 'upload-a' }], sql: 'SELECT * FROM orders'
    }, { 'Idempotency-Key': 'valid-source-retry' }), new URL('https://gateway.test/api/datasets'));
    expect(retry.status).toBe(201);
    expect((await body(retry)).data.status).toBe('ready');
  });

  test('another workspace member can use a visible ready dataset version, and Excel uses only the selected derived sheet', async () => {
    await seedUpload();
    connectorFetch((url, init) => url.pathname.endsWith('/materialize')
      ? { schema: [], schema_truncated: false, row_count: 1, byte_size: 8, checksum_sha256: 'e'.repeat(64) }
      : { schema: [], rows: [], row_count: 0, truncated: false, warnings: [] });
    const created = await body(await handleDatasets(env, actor(), request('POST', '/api/datasets', {
      name: 'Shared', sources: [{ id: 'orders', kind: 'upload', fileId: 'upload-a' }], sql: 'SELECT * FROM orders'
    }, { 'Idempotency-Key': 'shared-dataset' }), new URL('https://gateway.test/api/datasets')));
    let observed: any;
    connectorFetch((url, init) => {
      observed = JSON.parse(String(init.body));
      return { schema: [], rows: [], row_count: 0, truncated: false, warnings: [] };
    });
    const datasetPreview = await handleDatasets(env, actor('org-a', 'user-b'), request('POST', '/api/datasets/preview', {
      sources: [{ id: 'shared', kind: 'dataset_version', datasetId: created.data.datasetId, versionId: created.data.versionId }],
      sql: 'SELECT * FROM shared'
    }), new URL('https://gateway.test/api/datasets/preview'));
    expect(datasetPreview.status).toBe(200);
    expect(observed.inputs[0]).toEqual({
      source_id: 'shared', bucket: 'datasets',
      key: `derived/w_6f72672d61/datasets/${created.data.datasetId}/versions/${created.data.versionId}/data.parquet`,
      mime: 'application/parquet'
    });

    await seedUpload('workbook', 'user-a', {
      mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      schema: JSON.stringify({ sheets: [{ name: 'Orders', derivedKey: 'derived/org-a/workbook/Orders.parquet' }] })
    });
    const excelPreview = await handleDatasets(env, actor(), request('POST', '/api/datasets/preview', {
      sources: [{ id: 'orders', kind: 'upload', fileId: 'workbook', sheet: 'Orders' }], sql: 'SELECT * FROM orders'
    }), new URL('https://gateway.test/api/datasets/preview'));
    expect(excelPreview.status).toBe(200);
    expect(observed.inputs[0]).toEqual({ source_id: 'orders', bucket: 'datasets', key: 'derived/org-a/workbook/Orders.parquet', mime: 'application/parquet' });
  });

  test('publish is org-scoped and idempotent; version metadata omits storage keys', async () => {
    await seedUpload();
    let materializeCalls = 0;
    connectorFetch((url, init) => {
      if (url.pathname.endsWith('/materialize')) {
        materializeCalls++;
        expect(JSON.parse(String(init.body))).toEqual({
          inputs: [{ source_id: 'orders', bucket: 'datasets', key: 'uploads/org-a/orders.csv', mime: 'text/csv' }],
          sql: 'SELECT * FROM orders',
          destination_key: expect.stringMatching(/^derived\/w_6f72672d61\/datasets\/[^/]+\/versions\/[^/]+\/data\.parquet$/)
        });
      }
      expect((init.headers as Record<string, string>)['Idempotency-Key']).toBe('publish-key');
      return { schema: [{ name: 'amount', type: 'BIGINT' }], schema_truncated: true, row_count: 9, byte_size: 123, checksum_sha256: 'b'.repeat(64) };
    });
    const publishRequest = () => request('POST', '/api/datasets', {
      name: 'Revenue', sources: [{ id: 'orders', kind: 'upload', fileId: 'upload-a', storage_key: 'attacker' }], sql: 'SELECT * FROM orders', scope: 'platform'
    }, { 'Idempotency-Key': 'publish-key' });
    const first = await body(await handleDatasets(env, actor(), publishRequest(), new URL('https://gateway.test/api/datasets')));
    const second = await body(await handleDatasets(env, actor(), publishRequest(), new URL('https://gateway.test/api/datasets')));
    expect(first.data.status).toBe('ready');
    expect(second.data.runId).toBe(first.data.runId);
    expect(second.data.replayed).toBe(true);
    expect(materializeCalls).toBe(1);
    const dataset = await body(await handleDatasets(env, actor('org-a', 'user-b'), request('GET', `/api/datasets/${first.data.datasetId}`), new URL(`https://gateway.test/api/datasets/${first.data.datasetId}`)));
    expect(dataset.data.versions[0]).toMatchObject({ rowCount: 9, sizeBytes: 123, sha256: 'b'.repeat(64), schemaTruncated: true, status: 'ready' });
    expect(JSON.stringify(dataset)).not.toContain('storage_key');
    expect(JSON.stringify(dataset)).not.toContain('derived/org-a');
    expect(await env.DB.prepare('SELECT scope FROM resource_permissions WHERE resource_type = ? AND resource_id = ?').bind('dataset', first.data.datasetId).first()).toEqual({ scope: 'org' });
  });

  test('publish records notebook lineage and links the notebook; foreign notebooks are rejected', async () => {
    await seedUpload();
    connectorFetch(() => ({ schema: [], schema_truncated: false, row_count: 3, byte_size: 30, checksum_sha256: 'c'.repeat(64) }));
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO workspace_notebooks (id, org_id, title, description, cells_json, sources_json, dataset_id, created_by, created_at, updated_at)
       VALUES ('notebook-a', 'org-a', 'Pipeline', NULL, '[]', '[]', NULL, 'user-a', ?, ?)`
    ).bind(now, now).run();
    const published = await body(await handleDatasets(env, actor(), request('POST', '/api/datasets', {
      name: 'Lined', sources: [{ id: 'orders', kind: 'upload', fileId: 'upload-a' }], sql: 'SELECT * FROM orders',
      notebookId: 'notebook-a', cellHashes: ['abc123', 'def456'], metricId: 'metric-a'
    }, { 'Idempotency-Key': 'lineage-key' }), new URL('https://gateway.test/api/datasets')));
    expect(published.data.status).toBe('ready');
    const dataset = await body(await handleDatasets(env, actor(), request('GET', `/api/datasets/${published.data.datasetId}`), new URL(`https://gateway.test/api/datasets/${published.data.datasetId}`)));
    expect(dataset.data.versions[0]).toMatchObject({
      notebookId: 'notebook-a', cellHashes: ['abc123', 'def456'], metricId: 'metric-a'
    });
    const linked = await env.DB.prepare('SELECT dataset_id FROM workspace_notebooks WHERE id = ?').bind('notebook-a').first<{ dataset_id: string }>();
    expect(linked?.dataset_id).toBe(published.data.datasetId);

    const foreign = await handleDatasets(env, actor('org-b', 'user-x'), request('POST', '/api/datasets', {
      name: 'Evil', sources: [{ id: 'orders', kind: 'upload', fileId: 'upload-a' }], sql: 'SELECT 1',
      notebookId: 'notebook-a'
    }, { 'Idempotency-Key': 'lineage-evil' }), new URL('https://gateway.test/api/datasets'));
    expect(foreign.status).toBe(404);
  });

  test('versions expose transformSql and resolved display sources; no storage material leaks', async () => {
    await seedUpload();
    connectorFetch(() => ({ schema: [], schema_truncated: false, row_count: 1, byte_size: 8, checksum_sha256: 'e'.repeat(64) }));
    const sql = 'SELECT * FROM orders WHERE amount > 0';
    const published = await body(await handleDatasets(env, actor(), request('POST', '/api/datasets', {
      name: 'Traced', sources: [{ id: 'orders', kind: 'upload', fileId: 'upload-a' }], sql
    }, { 'Idempotency-Key': 'trace-key' }), new URL('https://gateway.test/api/datasets')));
    const dataset = await body(await handleDatasets(env, actor(), request('GET', `/api/datasets/${published.data.datasetId}`), new URL(`https://gateway.test/api/datasets/${published.data.datasetId}`)));
    const version = dataset.data.versions[0];
    expect(version.transformSql).toBe(sql);
    expect(version.sources).toEqual([
      { kind: 'upload', id: 'orders', fileId: 'upload-a', name: 'orders.csv', mime: 'text/csv', available: true }
    ]);
    const versionDetail = await body(await handleDatasets(env, actor(), request('GET', `/api/datasets/${published.data.datasetId}/versions/${published.data.versionId}`), new URL(`https://gateway.test/api/datasets/${published.data.datasetId}/versions/${published.data.versionId}`)));
    expect(versionDetail.data.sources).toEqual(version.sources);
    expect(versionDetail.data.transformSql).toBe(sql);
    const dumped = JSON.stringify(dataset);
    for (const needle of ['storage_key', 's3://', 'test-secret', 'test-access', 'uploads/org-a/orders.csv', 'derived/']) {
      expect(dumped).not.toContain(needle);
    }
  });

  test('unresolvable sources degrade to nameless unavailable stubs', async () => {
    await seedUpload();
    connectorFetch(() => ({ schema: [], schema_truncated: false, row_count: 1, byte_size: 8, checksum_sha256: 'e'.repeat(64) }));
    const published = await body(await handleDatasets(env, actor(), request('POST', '/api/datasets', {
      name: 'Orphaned', sources: [{ id: 'orders', kind: 'upload', fileId: 'upload-a' }], sql: 'SELECT * FROM orders'
    }, { 'Idempotency-Key': 'orphan-key' }), new URL('https://gateway.test/api/datasets')));
    // Another member of the same org never sees the owner's upload name.
    const foreign = await body(await handleDatasets(env, actor('org-a', 'user-b'), request('GET', `/api/datasets/${published.data.datasetId}`), new URL(`https://gateway.test/api/datasets/${published.data.datasetId}`)));
    expect(foreign.data.versions[0].sources).toEqual([
      { kind: 'upload', id: 'orders', fileId: 'upload-a', available: false }
    ]);
    // Purged source degrades the same way for the owner (history keeps the ref, not the name).
    await env.DB.prepare('DELETE FROM agent_uploads WHERE id = ?').bind('upload-a').run();
    const owner = await body(await handleDatasets(env, actor(), request('GET', `/api/datasets/${published.data.datasetId}`), new URL(`https://gateway.test/api/datasets/${published.data.datasetId}`)));
    expect(owner.data.versions[0].sources).toEqual([
      { kind: 'upload', id: 'orders', fileId: 'upload-a', available: false }
    ]);
  });

  test('dataset_version sources resolve to dataset name and version number', async () => {
    await seedUpload();
    connectorFetch(() => ({ schema: [], schema_truncated: false, row_count: 1, byte_size: 8, checksum_sha256: 'e'.repeat(64) }));
    const first = await body(await handleDatasets(env, actor(), request('POST', '/api/datasets', {
      name: 'Base', sources: [{ id: 'orders', kind: 'upload', fileId: 'upload-a' }], sql: 'SELECT * FROM orders'
    }, { 'Idempotency-Key': 'base-key' }), new URL('https://gateway.test/api/datasets')));
    const second = await body(await handleDatasets(env, actor(), request('POST', '/api/datasets', {
      name: 'Derived', sources: [{ id: 'base', kind: 'dataset_version', datasetId: first.data.datasetId, versionId: first.data.versionId }], sql: 'SELECT * FROM base'
    }, { 'Idempotency-Key': 'derived-key' }), new URL('https://gateway.test/api/datasets')));
    const dataset = await body(await handleDatasets(env, actor('org-a', 'user-b'), request('GET', `/api/datasets/${second.data.datasetId}`), new URL(`https://gateway.test/api/datasets/${second.data.datasetId}`)));
    expect(dataset.data.versions[0].sources).toEqual([
      {
        kind: 'dataset_version', id: 'base', datasetId: first.data.datasetId, versionId: first.data.versionId,
        name: 'Base', versionNumber: 1, available: true
      }
    ]);
  });

  test('publish without lineage leaves empty lineage; malformed lineage is rejected', async () => {
    await seedUpload();
    connectorFetch(() => ({ schema: [], schema_truncated: false, row_count: 1, byte_size: 8, checksum_sha256: 'd'.repeat(64) }));
    const plain = await body(await handleDatasets(env, actor(), request('POST', '/api/datasets', {
      name: 'Plain', sources: [{ id: 'orders', kind: 'upload', fileId: 'upload-a' }], sql: 'SELECT * FROM orders'
    }, { 'Idempotency-Key': 'plain-key' }), new URL('https://gateway.test/api/datasets')));
    const dataset = await body(await handleDatasets(env, actor(), request('GET', `/api/datasets/${plain.data.datasetId}`), new URL(`https://gateway.test/api/datasets/${plain.data.datasetId}`)));
    expect(dataset.data.versions[0]).toMatchObject({ notebookId: null, cellHashes: [], metricId: null });

    const bad = await handleDatasets(env, actor(), request('POST', '/api/datasets', {
      name: 'Bad', sources: [{ id: 'orders', kind: 'upload', fileId: 'upload-a' }], sql: 'SELECT 1',
      notebookId: 'notebook-a', cellHashes: ['NOT VALID!!']
    }, { 'Idempotency-Key': 'bad-key' }), new URL('https://gateway.test/api/datasets'));
    expect(bad.status).toBe(400);
  });

  test('purge request is blocked while a semantic model pins the dataset version', async () => {
    await seedUpload();
    connectorFetch(() => ({ schema: [], schema_truncated: false, row_count: 1, byte_size: 8, checksum_sha256: 'c'.repeat(64) }));
    const published = await body(await handleDatasets(env, actor(), request('POST', '/api/datasets', {
      name: 'Pinned', sources: [{ id: 'orders', kind: 'upload', fileId: 'upload-a' }], sql: 'SELECT * FROM orders'
    }, { 'Idempotency-Key': 'pinned-dataset' }), new URL('https://gateway.test/api/datasets')));
    const version = await env.DB.prepare('SELECT version_number FROM workspace_dataset_versions WHERE id = ?')
      .bind(published.data.versionId).first<{ version_number: number }>();
    const table = `ds_${published.data.datasetId.replaceAll('-', '')}_v${version!.version_number}`;
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO semantic_models (id, org_id, data_connection_id, name, base_table, dimensions_json, created_by, created_at, updated_at)
       VALUES ('model-pinned', 'org-a', '__workspace_datasets__', 'Pinned model', ?, '[]', 'user-a', ?, ?)`
    ).bind(table, now, now).run();

    const versionPurge = await handleDatasets(env, actor(), request('POST', `/api/datasets/${published.data.datasetId}/purge-request`, {
      versionId: published.data.versionId
    }), new URL(`https://gateway.test/api/datasets/${published.data.datasetId}/purge-request`));
    expect(versionPurge.status).toBe(409);
    const datasetPurge = await handleDatasets(env, actor(), request('POST', `/api/datasets/${published.data.datasetId}/purge-request`, {}),
      new URL(`https://gateway.test/api/datasets/${published.data.datasetId}/purge-request`));
    expect(datasetPurge.status).toBe(409);
  });

  test('failed materialization tombstones its draft, preserves the failed run, and allows same-name retry', async () => {
    await seedUpload();
    connectorFetch(() => new Response('{}', { status: 500 }));
    const response = await handleDatasets(env, actor(), request('POST', '/api/datasets', {
      name: 'Failed', sources: [{ id: 'orders', kind: 'upload', fileId: 'upload-a' }], sql: 'SELECT * FROM orders'
    }, { 'Idempotency-Key': 'failed-key' }), new URL('https://gateway.test/api/datasets'));
    expect(response.status).toBe(502);
    const versions = await env.DB.prepare('SELECT status, storage_key FROM workspace_dataset_versions').all<{ status: string; storage_key: string }>();
    expect(versions.results).toHaveLength(1);
    expect(versions.results[0]?.status).toBe('failed');
    expect(s3Calls[0]).toBeInstanceOf(DeleteObjectCommand);
    expect(s3Calls[0].input.Key).toBe(versions.results[0]?.storage_key);
    expect(s3Calls[0].input.Key).toMatch(/^derived\/w_6f72672d61\/datasets\/[^/]+\/versions\/[^/]+\/data\.parquet$/);
    expect((await env.DB.prepare("SELECT status FROM workspace_datasets WHERE name = 'Failed'").first<{ status: string }>())?.status).toBe('deleted');
    expect((await env.DB.prepare("SELECT status FROM workspace_dataset_runs WHERE idempotency_key = 'failed-key'").first<{ status: string }>())?.status).toBe('failed');
    const list = await body(await handleDatasets(env, actor(), request('GET', '/api/datasets'), new URL('https://gateway.test/api/datasets')));
    expect(list.data).toEqual([]);

    connectorFetch(() => ({ schema: [], schema_truncated: false, row_count: 2, byte_size: 16, checksum_sha256: '1'.repeat(64) }));
    const retry = await handleDatasets(env, actor(), request('POST', '/api/datasets', {
      name: 'Failed', sources: [{ id: 'orders', kind: 'upload', fileId: 'upload-a' }], sql: 'SELECT * FROM orders'
    }, { 'Idempotency-Key': 'failed-recreate' }), new URL('https://gateway.test/api/datasets'));
    expect(retry.status).toBe(201);
    expect((await body(retry)).data.status).toBe('ready');
    expect((await env.DB.prepare("SELECT COUNT(*) AS count FROM workspace_datasets WHERE name = 'Failed' AND status <> 'deleted'").first<{ count: number }>())?.count).toBe(1);
    expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM workspace_dataset_runs WHERE status = ?').bind('failed').first<{ count: number }>())?.count).toBe(1);
  });

  test('failed versions are purgeable; missing targets do not consume confirmation or create runs', async () => {
    await seedUpload();
    connectorFetch(() => ({ schema: [], schema_truncated: false, row_count: 1, byte_size: 8, checksum_sha256: '2'.repeat(64) }));
    const created = await body(await handleDatasets(env, actor(), request('POST', '/api/datasets', {
      name: 'Failed version', sources: [{ id: 'orders', kind: 'upload', fileId: 'upload-a' }], sql: 'SELECT * FROM orders'
    }, { 'Idempotency-Key': 'ready-version' }), new URL('https://gateway.test/api/datasets')));
    const datasetId = created.data.datasetId as string;
    connectorFetch(() => new Response('{}', { status: 500 }));
    const failedBuild = await handleDatasets(env, actor(), request('POST', `/api/datasets/${datasetId}/versions`, {
      sources: [{ id: 'orders', kind: 'upload', fileId: 'upload-a' }], sql: 'SELECT * FROM orders'
    }, { 'Idempotency-Key': 'failed-version' }), new URL(`https://gateway.test/api/datasets/${datasetId}/versions`));
    expect(failedBuild.status).toBe(502);
    const failedVersion = await env.DB.prepare("SELECT id, storage_key FROM workspace_dataset_versions WHERE dataset_id = ? AND status = 'failed'")
      .bind(datasetId).first<{ id: string; storage_key: string }>();
    expect(failedVersion).not.toBeNull();

    const prep = await handleDatasets(env, actor(), request('POST', `/api/datasets/${datasetId}/purge-request`, { versionId: failedVersion!.id }),
      new URL(`https://gateway.test/api/datasets/${datasetId}/purge-request`));
    const confirmationId = (await body(prep)).data.confirmationId;
    const runsBefore = (await env.DB.prepare('SELECT COUNT(*) AS count FROM workspace_dataset_runs').first<{ count: number }>())?.count;
    const missing = await handleDatasets(env, actor(), request('DELETE', `/api/datasets/${datasetId}/versions/missing-version`, { confirmationId }),
      new URL(`https://gateway.test/api/datasets/${datasetId}/versions/missing-version`));
    expect(missing.status).toBe(404);
    expect((await env.DB.prepare('SELECT consumed_at FROM workspace_dataset_purge_requests WHERE id = ?').bind(confirmationId).first<{ consumed_at: string | null }>())?.consumed_at).toBeNull();
    expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM workspace_dataset_runs').first<{ count: number }>())?.count).toBe(runsBefore);

    const deleted = await handleDatasets(env, actor(), request('DELETE', `/api/datasets/${datasetId}/versions/${failedVersion!.id}`, { confirmationId }),
      new URL(`https://gateway.test/api/datasets/${datasetId}/versions/${failedVersion!.id}`));
    expect(deleted.status).toBe(200);
    expect((await env.DB.prepare('SELECT status FROM workspace_dataset_versions WHERE id = ?').bind(failedVersion!.id).first<{ status: string }>())?.status).toBe('purged');
    expect(s3Calls.map((call) => call.input.Key)).toContain(failedVersion!.storage_key);

    const purgedPrep = await handleDatasets(env, actor(), request('POST', `/api/datasets/${datasetId}/purge-request`, { versionId: failedVersion!.id }),
      new URL(`https://gateway.test/api/datasets/${datasetId}/purge-request`));
    expect(purgedPrep.status).toBe(404);
  });

  test('version purge preserves siblings; current-version purge is rejected; whole purge is confirmed', async () => {
    await seedUpload();
    let materialize = 0;
    connectorFetch(() => {
      materialize++;
      return { schema: [{ name: 'amount' }], schema_truncated: false, row_count: 2, byte_size: 10, checksum_sha256: String(materialize).padStart(64, 'c') };
    });
    const first = await body(await handleDatasets(env, actor(), request('POST', '/api/datasets', {
      name: 'Versions', sources: [{ id: 'orders', kind: 'upload', fileId: 'upload-a' }], sql: 'SELECT * FROM orders'
    }, { 'Idempotency-Key': 'version-1' }), new URL('https://gateway.test/api/datasets')));
    const datasetId = first.data.datasetId as string;
    const firstVersion = first.data.versionId as string;
    const second = await body(await handleDatasets(env, actor(), request('POST', `/api/datasets/${datasetId}/versions`, {
      sources: [{ id: 'orders', kind: 'upload', fileId: 'upload-a' }], sql: 'SELECT * FROM orders'
    }, { 'Idempotency-Key': 'version-2' }), new URL(`https://gateway.test/api/datasets/${datasetId}/versions`)));
    const secondVersion = second.data.versionId as string;
    const currentPrep = await handleDatasets(env, actor(), request('POST', `/api/datasets/${datasetId}/purge-request`, { versionId: secondVersion }), new URL(`https://gateway.test/api/datasets/${datasetId}/purge-request`));
    const currentRequestId = (await body(currentPrep)).data.confirmationId;
    const currentDelete = await handleDatasets(env, actor(), request('DELETE', `/api/datasets/${datasetId}/versions/${secondVersion}`, { confirmationId: currentRequestId }), new URL(`https://gateway.test/api/datasets/${datasetId}/versions/${secondVersion}`));
    expect(currentDelete.status).toBe(409);

    const siblingPrep = await handleDatasets(env, actor(), request('POST', `/api/datasets/${datasetId}/purge-request`, { versionId: firstVersion }), new URL(`https://gateway.test/api/datasets/${datasetId}/purge-request`));
    const siblingId = (await body(siblingPrep)).data.confirmationId;
    const siblingDelete = await handleDatasets(env, actor(), request('DELETE', `/api/datasets/${datasetId}/versions/${firstVersion}`, { confirmationId: siblingId }), new URL(`https://gateway.test/api/datasets/${datasetId}/versions/${firstVersion}`));
    expect(siblingDelete.status).toBe(200);
    const rows = await env.DB.prepare('SELECT id, status FROM workspace_dataset_versions WHERE dataset_id = ? ORDER BY version_number').bind(datasetId).all<{ id: string; status: string }>();
    expect(rows.results).toEqual([{ id: firstVersion, status: 'purged' }, { id: secondVersion, status: 'ready' }]);
    expect(s3Calls.map((call) => call.input.Key)).toEqual([`derived/w_6f72672d61/datasets/${datasetId}/versions/${firstVersion}/data.parquet`]);

    const wholePrep = await handleDatasets(env, actor(), request('POST', `/api/datasets/${datasetId}/purge-request`, {}), new URL(`https://gateway.test/api/datasets/${datasetId}/purge-request`));
    const wholeId = (await body(wholePrep)).data.confirmationId;
    const wholeDelete = await handleDatasets(env, actor(), request('DELETE', `/api/datasets/${datasetId}`, { confirmationId: wholeId }), new URL(`https://gateway.test/api/datasets/${datasetId}`));
    expect(wholeDelete.status).toBe(200);
    expect((await env.DB.prepare('SELECT status FROM workspace_datasets WHERE id = ?').bind(datasetId).first<{ status: string }>())?.status).toBe('deleted');
    expect((await env.DB.prepare("SELECT COUNT(*) AS count FROM agent_uploads WHERE id = 'upload-a'").first<{ count: number }>())?.count).toBe(1);
    expect(s3Calls.map((call) => call.input.Key)).toEqual([
      `derived/w_6f72672d61/datasets/${datasetId}/versions/${firstVersion}/data.parquet`,
      `derived/w_6f72672d61/datasets/${datasetId}/versions/${secondVersion}/data.parquet`
    ]);
  });

  test('failed purge remains retryable and confirmation is one-time and actor-bound', async () => {
    await seedUpload();
    connectorFetch(() => ({ schema: [], schema_truncated: false, row_count: 0, byte_size: 0, checksum_sha256: 'd'.repeat(64) }));
    const created = await body(await handleDatasets(env, actor(), request('POST', '/api/datasets', {
      name: 'Retry', sources: [{ id: 'orders', kind: 'upload', fileId: 'upload-a' }], sql: 'SELECT * FROM orders'
    }, { 'Idempotency-Key': 'retry-publish' }), new URL('https://gateway.test/api/datasets')));
    const id = created.data.datasetId as string;
    const prep = await handleDatasets(env, actor(), request('POST', `/api/datasets/${id}/purge-request`, {}), new URL(`https://gateway.test/api/datasets/${id}/purge-request`));
    const confirmationId = (await body(prep)).data.confirmationId;
    await env.DB.prepare('UPDATE workspace_dataset_purge_requests SET expires_at = ? WHERE id = ?')
      .bind('2000-01-01T00:00:00.000Z', confirmationId).run();
    const expired = await handleDatasets(env, actor(), request('DELETE', `/api/datasets/${id}`, { confirmationId }), new URL(`https://gateway.test/api/datasets/${id}`));
    expect(expired.status).toBe(400);
    const freshPrep = await handleDatasets(env, actor(), request('POST', `/api/datasets/${id}/purge-request`, {}), new URL(`https://gateway.test/api/datasets/${id}/purge-request`));
    const freshId = (await body(freshPrep)).data.confirmationId;
    const wrongActor = await handleDatasets(env, actor('org-a', 'user-b'), request('DELETE', `/api/datasets/${id}`, { confirmationId: freshId }), new URL(`https://gateway.test/api/datasets/${id}`));
    expect(wrongActor.status).toBe(400);
    s3Failure = true;
    const failed = await handleDatasets(env, actor(), request('DELETE', `/api/datasets/${id}`, { confirmationId: freshId }), new URL(`https://gateway.test/api/datasets/${id}`));
    expect(failed.status).toBe(502);
    const replay = await handleDatasets(env, actor(), request('DELETE', `/api/datasets/${id}`, { confirmationId: freshId }), new URL(`https://gateway.test/api/datasets/${id}`));
    expect(replay.status).toBe(400);
    s3Failure = false;
    const retryPrep = await handleDatasets(env, actor(), request('POST', `/api/datasets/${id}/purge-request`, {}), new URL(`https://gateway.test/api/datasets/${id}/purge-request`));
    const retryId = (await body(retryPrep)).data.confirmationId;
    const retried = await handleDatasets(env, actor(), request('DELETE', `/api/datasets/${id}`, { confirmationId: retryId }), new URL(`https://gateway.test/api/datasets/${id}`));
    expect(retried.status).toBe(200);
  });
});
