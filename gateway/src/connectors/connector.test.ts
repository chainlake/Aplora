// Tests for the shared data-source visibility layer that feeds both
// `getDefaultConnection` and the Settings list endpoint.
//
// The harness (bun:sqlite D1 stand-in + migration runner + seed helpers)
// mirrors src/api/data-connections.test.ts so the canView test-data
// construction patterns stay in one style across the two files.
//
// Focus is on the resolver itself: the pre-fix `getDefaultConnection` never
// consulted `resource_permissions`, so a same-org member could silently get a
// connection they had no visibility over. These tests lock in the new filter
// and the two distinguishable "no usable connection" errors.

import { Database } from 'bun:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { handleDataConnections, handleSharedWith } from '../api/data-connections';
import { __resetScopeChangeHooksForTesting as _reset } from '../permissions/scope-change-hooks';
import { upsertResourcePermission } from '../permissions';
import type { Env, Identity } from '../types';
import { datasetVersionStorageKey } from '../lib/workspace-dataset-keys';

// The dashboard / dashboard-variables suites replace `../connectors/connector`
// via bun's `mock.module`, which is process-global and keyed on the resolved
// module path. In the full suite (`bun test` with no path filter) that
// hard-coded fake (getDefaultConnection returning 'test-conn-id') can leak into
// this file's plain import, so these tests would run against the mock instead
// of the real permission logic. Same mechanism
// metrics.param-binding.e2e.test.ts already solved: import the connector
// through a query-busted specifier to get a FRESH, un-mocked instance of the
// real implementation. All getDefaultConnection / listVisibleDataConnections
// calls below use this instance.
const realConnector = await import('./connector.ts?connector-test-real');
const { ConnectorError, getDefaultConnection, getConnectionById, listVisibleDataConnections, queryConnector, queryConnectorMetadata } = realConnector;

const MIGRATIONS_DIR = join(import.meta.dir, '..', '..', 'migrations');

function buildD1(sqlite: Database) {
  function prepare(sql: string) {
    function makeBound(args: unknown[]) {
      return {
        async first<T>(): Promise<T | null> {
          const stmt = sqlite.prepare(sql);
          const row = stmt.get(...(args as never[]));
          return (row ?? null) as T | null;
        },
        async all<T>(): Promise<{ results: T[] }> {
          const stmt = sqlite.prepare(sql);
          const rows = stmt.all(...(args as never[]));
          return { results: rows as T[] };
        },
        async run(): Promise<{ meta: { changes: number } }> {
          const stmt = sqlite.prepare(sql);
          const result = stmt.run(...(args as never[]));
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
    async batch(): Promise<void> {},
    prepare
  } as unknown as D1Database;
}

function applyMigrations(sqlite: Database): void {
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith('.sql'))
    .sort();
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
  _reset();
});

afterEach(() => {
  _reset();
  sqlite.close();
});

function makeIdentity(overrides: Partial<Identity> = {}): Identity {
  return {
    sub: overrides.sub ?? 'u-actor',
    // Default to a synthetic personal namespace that differs from the real
    // organization id, mirroring a real Clerk login
    // (`Identity.orgId === 'user:<userId>'`, `Identity.organizationId ===
    // '<real org>'`). This is deliberate: the old `makeIdentity` set both to
    // the same value, which let the `ctx.orgId`/`organizationId` mix-up bug
    // pass every test by coincidence. Keeping them distinct means any future
    // regression that queries the personal namespace instead of the real org
    // fails these tests naturally.
    orgId: overrides.orgId ?? 'user:default-user',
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

async function createConnection(
  env: Env,
  sub: string,
  opts: { name: string; organizationRole?: string; organizationId?: string; config?: Record<string, unknown> }
): Promise<{ id: string }> {
  const response = await handleDataConnections(
    env,
    makeIdentity({ sub, organizationRole: opts.organizationRole ?? 'org:admin', organizationId: opts.organizationId }),
    makeJsonRequest({ name: opts.name, db_type: 'clickhouse', config: opts.config ?? {} }),
    new URL('https://gateway/api/data-connections')
  );
  expect(response.status).toBe(201);
  const payload = (await response.json()) as { data: { id: string } };
  return payload.data;
}

async function shareConnection(env: Env, ownerSub: string, id: string, sharedWithUsers: string[]): Promise<void> {
  const response = await handleSharedWith(
    env,
    makeIdentity({ sub: ownerSub }),
    id,
    makeJsonRequest({ sharedWithUsers }, 'PATCH')
  );
  expect(response.status).toBe(200);
}

describe('getDefaultConnection — visibility filter', () => {
  test('an org connection is returned to any org member (workspace flattening: no project scoping)', async () => {
    // Connections are org-scoped rows with org visibility; there is no
    // project tier anymore. The old `projectId` option is gone.
    const { id } = await createConnection(env, 'u-owner', { name: 'Org DB' });
    const conn = await getDefaultConnection(env, makeIdentity({ sub: 'u-owner' }));
    expect(conn.id).toBe(id);
    expect(conn.db_type).toBe('clickhouse');
    expect(conn.config).toEqual({});
  });

  test('actor with no visibility on the only connection receives the no-access error, not the connection', async () => {
    // The only remaining way an org member can fail to see a same-org
    // connection is `personal` scope owned by someone else.
    const { id } = await createConnection(env, 'u-owner', { name: 'Owner-only DB' });
    await env.DB.prepare("UPDATE resource_permissions SET scope = 'personal' WHERE resource_type = 'data_source' AND resource_id = ?")
      .bind(id)
      .run();
    await expect(
      getDefaultConnection(env, makeIdentity({ sub: 'u-stranger' }))
    ).rejects.toThrow('You do not have access to any data source configured in this workspace.');
  });

  test('shared_with_users grants visibility to another org member', async () => {
    const { id } = await createConnection(env, 'u-owner', { name: 'Shared DB' });
    await env.DB.prepare("UPDATE resource_permissions SET scope = 'personal' WHERE resource_type = 'data_source' AND resource_id = ?")
      .bind(id)
      .run();
    await shareConnection(env, 'u-owner', id, ['u-bystander']);
    const conn = await getDefaultConnection(env, makeIdentity({ sub: 'u-bystander' }));
    expect(conn.id).toBe(id);
  });

  test('with multiple connections it picks the visible one even when it is not the newest', async () => {
    const a = await createConnection(env, 'u-owner', { name: 'Visible DB', config: { host: 'visible.example.com' } });
    const b = await createConnection(env, 'u-other', { name: 'Newest Personal DB', config: { host: 'newest.example.com' } });
    // Make b strictly newer than a, and personal to u-other only.
    await env.DB.prepare('UPDATE data_connections SET created_at = ? WHERE id = ?').bind('2026-01-02T00:00:00.000Z', a.id).run();
    await env.DB.prepare('UPDATE data_connections SET created_at = ? WHERE id = ?').bind('2026-01-03T00:00:00.000Z', b.id).run();
    await env.DB.prepare(
      "UPDATE resource_permissions SET scope = 'personal' WHERE resource_type = 'data_source' AND resource_id = ?"
    ).bind(b.id).run();

    const conn = await getDefaultConnection(env, makeIdentity({ sub: 'u-owner' }));
    expect(conn.id).toBe(a.id);

    // Sanity: a naive newest-first ordering would have picked (b).
    const newest = await env.DB.prepare(
      'SELECT id FROM data_connections WHERE org_id = ? ORDER BY created_at DESC LIMIT 1'
    )
      .bind('org-1')
      .first<{ id: string }>();
    expect(newest?.id).toBe(b.id);
  });

  test('no connections at all keeps the original "not configured" error', async () => {
    await expect(
      getDefaultConnection(env, makeIdentity({ sub: 'u-empty', orgId: 'org-empty', organizationId: 'org-empty' }))
    ).rejects.toThrow('No data source is connected yet. Add one from Data Explorer to let me query your data.');
  });

  test('"not configured" and "no visible connections" errors are distinguishable', async () => {
    const { id } = await createConnection(env, 'u-owner', { name: 'Owner-only DB' });
    await env.DB.prepare("UPDATE resource_permissions SET scope = 'personal' WHERE resource_type = 'data_source' AND resource_id = ?")
      .bind(id)
      .run();
    const notConfigured = await getDefaultConnection(env, makeIdentity({ sub: 'u-empty', orgId: 'org-empty', organizationId: 'org-empty' }))
      .then(() => 'resolved')
      .catch((e: Error) => e.message);
    const noAccess = await getDefaultConnection(env, makeIdentity({ sub: 'u-stranger' }))
      .then(() => 'resolved')
      .catch((e: Error) => e.message);
    expect(notConfigured).toBe('No data source is connected yet. Add one from Data Explorer to let me query your data.');
    expect(noAccess).toBe('You do not have access to any data source configured in this workspace.');
    expect(notConfigured).not.toBe(noAccess);
  });

  test('platform-scoped connection is visible to a user from any org', async () => {
    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO data_connections (id, org_id, name, db_type, config_json, created_by, created_at, updated_at) VALUES (?, 'org-1', 'Platform DB', 'clickhouse', '{}', 'u-platform', ?, ?)"
    ).bind(id, now, now).run();
    await upsertResourcePermission(env, {
      resourceType: 'data_source',
      resourceId: id,
      orgId: 'org-1',
      ownerUserId: 'u-platform',
      scope: 'platform'
    });
    const conn = await getDefaultConnection(env, makeIdentity({ sub: 'u-cross', orgId: 'org-2', organizationId: 'org-2' }));
    expect(conn.id).toBe(id);
  });

  test('legacy row without a resource_permissions record falls back to visible (org-level)', async () => {
    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO data_connections (id, org_id, name, db_type, config_json, created_by, created_at, updated_at) VALUES (?, 'org-1', 'Legacy DB', 'clickhouse', '{}', NULL, ?, ?)"
    ).bind(id, now, now).run();
    const conn = await getDefaultConnection(env, makeIdentity({ sub: 'u-owner' }));
    expect(conn.id).toBe(id);
  });

  test('regression: connection stored under the real organizationId resolves despite a differing synthetic orgId', async () => {
    // A real Clerk session yields `Identity.orgId === 'user:<userId>'` (the
    // historical personal namespace) while `Identity.organizationId` is the
    // actual org. `createConnectionHandler` persists the connection under the
    // real org, so `getDefaultConnection` must scope its candidate query by
    // `organizationId`, never the synthetic `orgId`. With the old code path
    // the candidate query (`WHERE dc.org_id = ?`) searched for the synthetic
    // `user:u-real` string, matched nothing, and returned "No data source
    // configured" even though the connection existed — this test must fail on
    // that pre-fix behaviour and pass once the real org is used.
    const { id } = await createConnection(env, 'u-real', {
      name: 'Real Org ClickHouse',
      organizationRole: 'org:admin',
      organizationId: 'org-real'
    });
    const conn = await getDefaultConnection(
      env,
      makeIdentity({ sub: 'u-real', orgId: 'user:u-real', organizationId: 'org-real', organizationRole: 'org:admin' }),
      {}
    );
    expect(conn.id).toBe(id);
    expect(conn.db_type).toBe('clickhouse');
  });
});

describe('listVisibleDataConnections — shared helper', () => {
  test('returns the full candidate set plus only the rows the actor can view', async () => {
    const visibleConn = await createConnection(env, 'u-owner', { name: 'Visible DB', config: { host: 'visible.example.com' } });
    const invisibleConn = await createConnection(env, 'u-stranger', { name: 'Invisible DB', config: { host: 'invisible.example.com' } });
    // Workspace flattening: the only way to make a same-org connection
    // invisible to u-owner is `personal` scope owned by someone else.
    await env.DB.prepare("UPDATE resource_permissions SET scope = 'personal' WHERE resource_type = 'data_source' AND resource_id = ?")
      .bind(invisibleConn.id)
      .run();

    const { candidates, visible, resourcePermissions } = await listVisibleDataConnections(
      env,
      makeIdentity({ sub: 'u-owner' })
    );

    // Both rows are candidates (same org); only the org-scoped one is
    // visible to u-owner (the other is personal to u-stranger).
    expect(candidates.length).toBe(2);
    expect(visible.map((r) => r.name).sort()).toEqual(['Visible DB']);
    // resource_permissions is pre-loaded for every candidate.
    expect(resourcePermissions.get(visibleConn.id)?.scope).toBe('org');
  });
});

describe('workspace dataset synthetic source', () => {
  const datasetId = '123e4567-e89b-42d3-a456-426614174000';
  const versionId = '223e4567-e89b-42d3-a456-426614174000';

  async function seedReadyDataset(orgId = 'org-1', owner = 'u-owner'): Promise<void> {
    const now = new Date().toISOString();
    await env.DB.prepare(
      "INSERT INTO workspace_datasets (id, org_id, name, description, current_version_id, status, created_by, created_at, updated_at) VALUES (?, ?, 'Orders', NULL, ?, 'ready', ?, ?, ?)"
    ).bind(datasetId, orgId, versionId, owner, now, now).run();
    await env.DB.prepare(
      `INSERT INTO workspace_dataset_versions
        (id, dataset_id, org_id, version_number, storage_key, transform_sql, source_refs_json, schema_json, row_count, size_bytes, sha256, status, created_by, created_at)
       VALUES (?, ?, ?, 1, ?, 'SELECT 1', '[]', '{"fields":[{"name":"id","type":"BIGINT"}]}', 1, 10, 'hash', 'ready', ?, ?)`
    ).bind(versionId, datasetId, orgId, datasetVersionStorageKey(orgId, datasetId, versionId), owner, now).run();
    await upsertResourcePermission(env, { resourceType: 'dataset', resourceId: datasetId, orgId, ownerUserId: owner, scope: 'org' });
  }

  test('is org-visible without persistence and never outranks a real database', async () => {
    await seedReadyDataset();
    const { id: realId } = await createConnection(env, 'u-owner', { name: 'Real DB' });
    const member = makeIdentity({ sub: 'u-member' });
    const { visible } = await listVisibleDataConnections(env, member);
    expect(visible.some((item) => item.id === '__workspace_datasets__')).toBe(true);
    expect(await env.DB.prepare('SELECT id FROM data_connections WHERE id = ?').bind('__workspace_datasets__').first()).toBeNull();
    expect((await getDefaultConnection(env, member)).id).toBe(realId);
  });

  test('is denied cross-org and is the sole-source fallback when visible', async () => {
    await seedReadyDataset();
    await expect(getConnectionById(env, makeIdentity({ sub: 'u-cross', orgId: 'org-2', organizationId: 'org-2' }), '__workspace_datasets__'))
      .rejects.toThrow('You do not have access to any data source configured in this workspace.');
    const own = await getDefaultConnection(env, makeIdentity({ sub: 'u-member' }));
    expect(own.id).toBe('__workspace_datasets__');
    expect(own.workspaceDatasetCatalog?.versions.size).toBe(1);
  });

  test('rewrites authorized SQL at the Connector boundary and keeps bind values structured', async () => {
    await seedReadyDataset();
    env.MINIO_ENDPOINT = 'http://minio.test';
    env.MINIO_BUCKET = 'workspace-bucket';
    env.MINIO_ACCESS_KEY = 'server-access';
    env.MINIO_SECRET_KEY = 'server-secret';
    const conn = await getConnectionById(env, makeIdentity(), '__workspace_datasets__');
    const originalFetch = globalThis.fetch;
    let sent: Record<string, unknown> | null = null;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      sent = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Response.json({ columns: ['id'], column_types: ['BIGINT'], rows: [[7]], row_count: 1 });
    }) as typeof fetch;
    try {
      const result = await queryConnector(env, conn, 'SELECT * FROM datasets.ds_123e4567e89b42d3a456426614174000_v1 WHERE id = ?', [7]);
      expect(result.data).toEqual([{ id: 7 }]);
      expect(sent?.type).toBe('duckdb');
      expect(sent?.query_params).toEqual([7]);
      expect(sent?.sql).toContain(`s3://workspace-bucket/${datasetVersionStorageKey('org-1', datasetId, versionId)}`);
      expect(sent?.parameters).toEqual({ s3_endpoint: 'http://minio.test', s3_access_key: 'server-access', s3_secret_key: 'server-secret' });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('serves virtual metadata locally without a connector metadata request', async () => {
    await seedReadyDataset();
    const conn = await getConnectionById(env, makeIdentity(), '__workspace_datasets__');
    const tree = await queryConnectorMetadata(env, conn, '/connectors/metadata/tree');
    expect(tree).toEqual({ databases: [{ name: 'datasets', has_schemas: false }] });
    const tables = await queryConnectorMetadata(env, conn, '/connectors/metadata/tables', { database: 'datasets' });
    expect(tables).toEqual({ tables: [{ name: 'ds_123e4567e89b42d3a456426614174000_v1', type: 'table' }] });
  });

  test('blocks unsafe DuckDB functions before any Connector request, including URL bind arguments', async () => {
    await seedReadyDataset();
    env.MINIO_ENDPOINT = 'http://minio.test';
    env.MINIO_BUCKET = 'workspace-bucket';
    env.MINIO_ACCESS_KEY = 'server-access';
    env.MINIO_SECRET_KEY = 'server-secret';
    const conn = await getConnectionById(env, makeIdentity(), '__workspace_datasets__');
    const originalFetch = globalThis.fetch;
    let requests = 0;
    globalThis.fetch = (async () => {
      requests++;
      return Response.json({ columns: [], rows: [], row_count: 0 });
    }) as typeof fetch;
    const attacks = [
      'http_get(?)',
      "http_post('http://' || 'attacker.invalid')",
      'glob(?)',
      'file_exists(?)',
      'scan_csv(?)',
      'read_csv_auto(?)',
      'parquet_metadata(?)',
      'query_table(?)',
      'pragma_table_info(?)',
      'nextval(?)',
      'setval(?, 1)',
      'checkpoint()',
      'force_checkpoint()',
      'load_extension(?)',
      'duckdb_secrets()',
      'getenv(?)',
      'write_parquet(?, ?)'
    ];
    try {
      for (const call of attacks) {
        await expect(queryConnector(env, conn,
          `SELECT ${call} FROM ds_123e4567e89b42d3a456426614174000_v1`, ['https://attacker.invalid/file']))
          .rejects.toThrow(/functions are not allowed/);
      }
      expect(requests).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('sanitizes downstream Connector errors so object keys, SQL details, and logs never escape', async () => {
    await seedReadyDataset();
    env.MINIO_ENDPOINT = 'http://minio.test';
    env.MINIO_BUCKET = 'workspace-bucket';
    env.MINIO_ACCESS_KEY = 'server-access';
    env.MINIO_SECRET_KEY = 'server-secret';
    const conn = await getConnectionById(env, makeIdentity(), '__workspace_datasets__');
    const storageKey = datasetVersionStorageKey('org-1', datasetId, versionId);
    const uri = `s3://workspace-bucket/${storageKey}`;
    const originalFetch = globalThis.fetch;
    const originalError = console.error;
    const originalWarn = console.warn;
    const originalLog = console.log;
    const logs: unknown[][] = [];
    globalThis.fetch = (async () => Response.json({ detail: `DuckDB failed at ${uri}: raw SQL exception` }, { status: 500 })) as typeof fetch;
    console.error = ((...args: unknown[]) => { logs.push(args); }) as typeof console.error;
    console.warn = ((...args: unknown[]) => { logs.push(args); }) as typeof console.warn;
    console.log = ((...args: unknown[]) => { logs.push(args); }) as typeof console.log;
    try {
      let caught: unknown;
      try {
        await queryConnector(env, conn, 'SELECT * FROM ds_123e4567e89b42d3a456426614174000_v1');
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ConnectorError);
      const error = caught as InstanceType<typeof ConnectorError>;
      const publicError = {
        message: `Connected to (${error.connection.dbType}): ${error.detail}`,
        detail: error.detail,
        connection: error.connection
      };
      const exposed = [error.message, error.detail, error.stack, JSON.stringify(error.connection), JSON.stringify(publicError), String(error)].join('\n');
      expect(error.status).toBe(500);
      expect(error.connection).toEqual({ id: '__workspace_datasets__', dbType: 'duckdb', database: undefined, host: undefined });
      expect(exposed).not.toContain(uri);
      expect(exposed).not.toContain(storageKey);
      expect(exposed).not.toContain('raw SQL exception');
      expect(logs).toEqual([]);
    } finally {
      globalThis.fetch = originalFetch;
      console.error = originalError;
      console.warn = originalWarn;
      console.log = originalLog;
    }
  });
});

describe('getDefaultConnection — uploads implicit default', () => {
  async function seedUpload(sub: string, orgId: string): Promise<void> {
    const now = new Date().toISOString();
    // NOTE: the D1 test migration predates `updated_at` (pg-only drift);
    // omit it like the other suites do.
    await env.DB.prepare(
      `INSERT INTO agent_uploads (id, org_id, user_id, kind, name, table_slug, storage_key, schema_json, expires_at, is_ephemeral, created_at)
       VALUES (?, ?, ?, 'table', 'f.csv', 'f', 'k', '[]', ?, 0, ?)`
    )
      .bind(crypto.randomUUID(), orgId, sub, now, now)
      .run();
  }

  test('uploads-only actor gets the Files connection instead of "not configured"', async () => {
    await seedUpload('u-actor', 'org-1');
    const conn = await getDefaultConnection(
      env,
      makeIdentity({ sub: 'u-actor', orgId: 'org-1', organizationId: 'org-1' }),
      {}
    );
    expect(conn.id).toBe('__uploads__');
    expect(conn.db_type).toBe('uploads');
  });

  test('a real defaultable connection still wins over uploads', async () => {
    await seedUpload('u-owner', 'org-1');
    const { id } = await createConnection(env, 'u-owner', { name: 'Org DB' });
    const conn = await getDefaultConnection(
      env,
      makeIdentity({ sub: 'u-owner', orgId: 'org-1', organizationId: 'org-1' }),
      {}
    );
    expect(conn.id).toBe(id);
  });

  test('no uploads and no connections still reports "not configured"', async () => {
    await expect(
      getDefaultConnection(env, makeIdentity({ sub: 'u-nobody', orgId: 'org-1', organizationId: 'org-1' }))
    ).rejects.toThrow('No data source is connected yet');
  });
});

describe('transient connection errors', () => {
  test('socket-level failures are transient; HTTP semantics are not', async () => {
    const { isTransientConnectionError, toUserFacingConnectionError } = realConnector;
    expect(isTransientConnectionError(new Error('ECONNRESET: The socket connection was closed unexpectedly.'))).toBe(true);
    expect(isTransientConnectionError(new Error('ECONNREFUSED: Unable to connect.'))).toBe(true);
    expect(isTransientConnectionError(new Error('fetch failed'))).toBe(true);
    expect(isTransientConnectionError(new Error('Connector error (500): DuckDB S3 setup failed'))).toBe(false);
    expect(isTransientConnectionError(new Error('Connector error (400): Only read-only queries allowed'))).toBe(false);
    const friendly = toUserFacingConnectionError(new Error('ECONNRESET: boom'), { id: 'x', db_type: 'duckdb', config: {} });
    expect(friendly.message).not.toMatch(/ECONNRESET/);
    expect(friendly.message).toMatch(/temporarily unavailable/i);
  });
});
