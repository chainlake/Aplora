import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Env, Identity } from '../types';
import { handleCatalog } from './catalog';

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
    organizationId: orgId,
    organizationRole: 'org:member',
    organizations: [{ id: orgId, role: 'org:member' }],
    platformRole: 'user',
    exp: 4_102_444_800
  };
}

function request(path: string): Request {
  return new Request(`https://gateway.test${path}`, { method: 'GET' });
}

async function body(response: Response): Promise<any> {
  return response.json();
}

describe('unified catalog', () => {
  let sqlite: Database;
  let env: Env;
  let realFetch: typeof fetch | undefined;

  beforeEach(() => {
    sqlite = new Database(':memory:');
    applyMigrations(sqlite);
    env = {
      DB: makeDb(sqlite),
      CONNECTOR_ORIGIN: 'https://connector.test',
      CONNECTOR_INTERNAL_TOKEN: 'internal-test'
    } as Env;
    realFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch!;
    sqlite.close();
  });

  function mockConnector(handler: (url: URL) => unknown) {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const value = handler(new URL(String(input)));
      return Response.json(value);
    }) as typeof fetch;
  }

  function healthyConnector() {
    mockConnector((url) => {
      if (url.pathname.endsWith('/tree')) {
        return { databases: [{ name: 'analytics', has_schemas: false }, { name: 'shop', has_schemas: true }] };
      }
      if (url.pathname.endsWith('/schemas')) {
        return url.searchParams.get('database') === 'shop' ? { schemas: ['public'] } : { schemas: [] };
      }
      if (url.pathname.endsWith('/tables')) {
        const database = url.searchParams.get('database');
        const schema = url.searchParams.get('schema');
        if (database === 'analytics') return { tables: [{ name: 'events', type: 'table' }] };
        if (database === 'shop' && schema === 'public') {
          return { tables: [{ name: 'orders', type: 'table' }, { name: 'top_customers', type: 'view' }] };
        }
        return { tables: [] };
      }
      return {};
    });
  }

  async function seedOrg(): Promise<void> {
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO data_connections (id, org_id, name, db_type, config_json, created_by, created_at, updated_at)
       VALUES ('dc-pg', 'org-a', 'Orders PG', 'postgresql', '{}', 'user-a', ?, ?)`
    ).bind(now, now).run();
    await env.DB.prepare(
      `INSERT INTO resource_permissions (id, resource_type, resource_id, org_id, owner_user_id, scope, shared_with_users, created_at, updated_at)
       VALUES ('rp-dc', 'data_source', 'dc-pg', 'org-a', 'user-a', 'org', '[]', ?, ?)`
    ).bind(now, now).run();
    await env.DB.prepare(
      `INSERT INTO workspace_datasets (id, org_id, name, description, current_version_id, status, created_by, created_at, updated_at)
       VALUES ('ds-rev', 'org-a', 'Revenue', 'Monthly revenue', NULL, 'ready', 'user-a', ?, ?)`
    ).bind(now, now).run();
    await env.DB.prepare(
      `INSERT INTO resource_permissions (id, resource_type, resource_id, org_id, owner_user_id, scope, shared_with_users, created_at, updated_at)
       VALUES ('rp-ds', 'dataset', 'ds-rev', 'org-a', 'user-a', 'org', '[]', ?, ?)`
    ).bind(now, now).run();
    await env.DB.prepare(
      `INSERT INTO semantic_models (id, org_id, data_connection_id, name, base_table, dimensions_json, created_by, created_at, updated_at)
       VALUES ('m-orders', 'org-a', 'dc-pg', 'Orders', 'analytics.orders', '[]', 'user-a', ?, ?)`
    ).bind(now, now).run();
    await env.DB.prepare(
      `INSERT INTO resource_permissions (id, resource_type, resource_id, org_id, owner_user_id, scope, shared_with_users, created_at, updated_at)
       VALUES ('rp-m', 'semantic_model', 'm-orders', 'org-a', 'user-a', 'org', '[]', ?, ?)`
    ).bind(now, now).run();
    await env.DB.prepare(
      `INSERT INTO metrics (id, org_id, model_id, name, aggregation, expression, filters_json, source, created_by, created_at, updated_at)
       VALUES ('met-rev', 'org-a', 'm-orders', 'Total revenue', 'sum', 'amount', '[]', 'manual', 'user-a', ?, ?)`
    ).bind(now, now).run();
    await env.DB.prepare(
      `INSERT INTO volume_folders (id, org_id, parent_id, name, path, created_by, created_at, updated_at)
       VALUES ('fold-docs', 'org-a', NULL, 'docs', 'docs', 'user-a', ?, ?)`
    ).bind(now, now).run();
    await env.DB.prepare(
      `INSERT INTO agent_uploads (id, org_id, user_id, name, mime, size_bytes, storage_key, kind, status, schema_json, expires_at, created_at, source, is_ephemeral, folder_id, table_slug, description)
       VALUES ('up-orders', 'org-a', 'user-a', 'orders.csv', 'text/csv', 12, 'uploads/org-a/orders.csv', 'table', 'ready', NULL, '9999-12-31T00:00:00.000Z', ?, 'api', 0, 'fold-docs', 'orders', 'seed orders')`
    ).bind(now).run();
    await env.DB.prepare(
      `INSERT INTO data_connections (id, org_id, name, db_type, config_json, created_by, created_at, updated_at)
       VALUES ('dc-foreign', 'org-b', 'Other DB', 'mysql', '{}', 'user-x', ?, ?)`
    ).bind(now, now).run();
  }

  test('tree exposes system catalogs plus visible foreign catalogs with lazy schemas', async () => {
    await seedOrg();
    healthyConnector();
    const res = await body(await handleCatalog(env, actor(), request('/api/catalog/tree'), new URL('https://gateway.test/api/catalog/tree')));
    expect(res.success).toBe(true);
    const catalogs = res.data.catalogs as Array<{ name: string; kind: string; schemas: Array<{ name: string; objects: unknown[] | null; lazy: boolean }> }>;
    expect(catalogs.map((c) => c.name)).toEqual(['chainlake', 'volume', 'Orders PG']);
    const chainlake = catalogs[0]!;
    expect(chainlake.schemas.map((s) => s.name)).toEqual(['datasets', 'metrics']);
    expect(chainlake.schemas[0]!.lazy).toBe(false);
    expect(chainlake.schemas[0]!.objects).toMatchObject([
      { name: 'Revenue', kind: 'table', source: { type: 'dataset', id: 'ds-rev' } }
    ]);
    expect(chainlake.schemas[1]!.objects).toMatchObject([
      { name: 'Orders', kind: 'model', source: { type: 'model', id: 'm-orders' } },
      {
        name: 'Total revenue',
        kind: 'metric',
        source: { type: 'metric', id: 'met-rev' },
        parent: { type: 'model', id: 'm-orders' }
      }
    ]);
    const volume = catalogs[1]!;
    expect(volume.schemas.map((s) => s.name)).toContain('docs');
    expect(volume.schemas.every((s) => s.lazy)).toBe(true);
    const foreign = catalogs[2]!;
    expect(foreign.kind).toBe('foreign');
    expect(foreign.schemas.map((s) => s.name).sort()).toEqual(['analytics', 'shop.public']);
    expect(foreign.schemas.every((s) => s.lazy)).toBe(true);
    // Other workspace's connection is invisible.
    expect(catalogs.some((c) => c.name === 'Other DB')).toBe(false);
  });

  test('search finds managed, semantic, and volume assets with FQNs', async () => {
    await seedOrg();
    healthyConnector();
    const res = await body(await handleCatalog(env, actor(), request('/api/catalog/search?q=rev'), new URL('https://gateway.test/api/catalog/search?q=rev')));
    expect(res.success).toBe(true);
    const items = res.data.items as Array<{ kind: string; fqn: string }>;
    const fqns = items.map((i) => i.fqn);
    expect(fqns).toContain('chainlake.datasets.Revenue');
    expect(fqns).toContain('chainlake.metrics.Total revenue');
    expect(items.find((i) => i.fqn === 'chainlake.datasets.Revenue')).toMatchObject({ kind: 'table' });
  });

  test('search fans out to foreign tables and honors the kind filter', async () => {
    await seedOrg();
    healthyConnector();
    const tables = await body(await handleCatalog(env, actor(), request('/api/catalog/search?q=order&kind=table'), new URL('https://gateway.test/api/catalog/search?q=order&kind=table')));
    const fqns = (tables.data.items as Array<{ fqn: string; kind: string }>).map((i) => i.fqn);
    expect(fqns).toContain('Orders PG.shop.public.orders');
    expect(tables.data.items.find((i: { fqn: string }) => i.fqn === 'Orders PG.shop.public.orders')).toMatchObject({
      catalog: 'Orders PG',
      database: 'shop',
      schema: 'shop.public',
      kind: 'table'
    });
    expect(tables.data.items.every((i: { kind: string }) => i.kind === 'table')).toBe(true);
    const views = await body(await handleCatalog(env, actor(), request('/api/catalog/search?q=top&kind=view'), new URL('https://gateway.test/api/catalog/search?q=top&kind=view')));
    expect((views.data.items as Array<{ fqn: string }>).map((i) => i.fqn)).toContain('Orders PG.shop.public.top_customers');
  });

  test('search degrades gracefully when the connector is down', async () => {
    await seedOrg();
    globalThis.fetch = (async () => { throw new Error('socket hang up'); }) as typeof fetch;
    const res = await body(await handleCatalog(env, actor(), request('/api/catalog/search?q=rev'), new URL('https://gateway.test/api/catalog/search?q=rev')));
    expect(res.success).toBe(true);
    const fqns = (res.data.items as Array<{ fqn: string }>).map((i) => i.fqn);
    expect(fqns).toContain('chainlake.datasets.Revenue');
    expect(fqns.some((f) => f.startsWith('Orders PG.'))).toBe(false);
  });

  test('search rejects an unknown kind filter', async () => {
    await seedOrg();
    const res = await handleCatalog(env, actor(), request('/api/catalog/search?q=x&kind=nope'), new URL('https://gateway.test/api/catalog/search?q=x&kind=nope'));
    expect(res.status).toBe(400);
  });

  test('volume files resolve to volume FQNs with folder schemas', async () => {
    await seedOrg();
    healthyConnector();
    const res = await body(await handleCatalog(env, actor(), request('/api/catalog/search?q=orders&kind=volume'), new URL('https://gateway.test/api/catalog/search?q=orders&kind=volume')));
    expect((res.data.items as Array<{ fqn: string; kind: string }>)).toMatchObject([
      { fqn: 'volume.docs/orders.csv', kind: 'volume' }
    ]);
  });
});
