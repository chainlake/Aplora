// Integration tests for the unified App artifact — Batch App-1 (REST).
//
// Covers the acceptance criteria:
//   - POST /api/apps creates the apps row + version_no=1 draft + personal
//     permission row; kind validation rejects unknown kinds and
//     kind-specific spec requirements (chart needs data.snapshot).
//   - GET /api/apps lists visible apps (owner sees own personal; other users
//     don't; org scope is visible to members).
//   - PATCH /api/apps/:id appends a draft version; stale baseVersionNo -> 409.
//   - POST /api/apps/:id/publish snapshots a new published version + audit.
//   - POST /api/apps/:id/rollback restores a version as a NEW published
//     version and resets the draft (history is never rewritten).
//   - DELETE removes the app (+versions via FK) and its permission row.
//
// Uses bun:sqlite with all migrations applied as the D1 stand-in (same
// harness shape as charts.test.ts / permissions/integration.test.ts).

import { Database } from 'bun:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { handleApps } from './apps';
import { getResourcePermission } from '../permissions';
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
  return {
    async batch(statements: unknown[]): Promise<unknown[]> {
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

function makeRequest(method: string, path: string, body?: unknown): { request: Request; url: URL } {
  const url = new URL(`https://gateway${path}`);
  const request = new Request(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { request, url };
}

const CUSTOM_SPEC = {
  title: 'Hello',
  source: '<html><body><h1>Hello</h1></body></html>'
};

const CHART_SPEC = {
  title: 'Sales',
  source: '<html><body><div id="c"></div></body></html>',
  data: { snapshot: { columns: [{ name: 'm', type: 'number' }], rows: [{ m: 1 }] } }
};

async function createCustomApp(
  sub = 'u-owner',
  scope: string | undefined = undefined
): Promise<string> {
  const { request, url } = makeRequest('POST', '/api/apps', {
    title: 'Hello',
    kind: 'custom',
    spec: CUSTOM_SPEC,
    ...(scope ? { scope } : {})
  });
  const res = await handleApps(env, makeIdentity({ sub }), request, url);
  expect(res.status).toBe(201);
  const data = ((await res.json()) as { data: { id: string; versionNo: number } }).data;
  expect(data.versionNo).toBe(1);
  return data.id;
}

describe('POST /api/apps', () => {
  test('creates app + v1 draft + personal permission row', async () => {
    const id = await createCustomApp();
    const rp = await getResourcePermission(env, 'app', id);
    expect(rp?.scope).toBe('personal');
    const row = sqlite.prepare('SELECT title, kind, status FROM apps WHERE id = ?').get(id) as {
      title: string;
      kind: string;
      status: string;
    };
    expect(row).toMatchObject({ title: 'Hello', kind: 'custom', status: 'draft' });
    const versions = sqlite
      .prepare('SELECT COUNT(*) AS n FROM app_versions WHERE app_id = ?')
      .get(id) as { n: number };
    expect(versions.n).toBe(1);
  });

  test('rejects unknown kind', async () => {
    const { request, url } = makeRequest('POST', '/api/apps', {
      title: 'X',
      kind: 'nope',
      spec: CUSTOM_SPEC
    });
    const res = await handleApps(env, makeIdentity(), request, url);
    expect(res.status).toBe(400);
  });

  test('chart kind requires data.snapshot', async () => {
    const { request, url } = makeRequest('POST', '/api/apps', {
      title: 'Bad chart',
      kind: 'chart',
      spec: { title: 'Bad chart', source: '<html></html>' }
    });
    const res = await handleApps(env, makeIdentity(), request, url);
    expect(res.status).toBe(400);
  });

  test('chart kind with snapshot succeeds', async () => {
    const { request, url } = makeRequest('POST', '/api/apps', {
      title: 'Sales',
      kind: 'chart',
      spec: CHART_SPEC
    });
    const res = await handleApps(env, makeIdentity(), request, url);
    expect(res.status).toBe(201);
  });
});

describe('GET /api/apps + GET /api/apps/:id', () => {
  test('list shows own personal app, hides other users personal apps', async () => {
    await createCustomApp('u-owner');
    await createCustomApp('u-other');
    const { request, url } = makeRequest('GET', '/api/apps');
    const res = await handleApps(env, makeIdentity({ sub: 'u-owner' }), request, url);
    expect(res.status).toBe(200);
    const data = ((await res.json()) as { data: Array<{ createdBy: string }> }).data;
    expect(data.map((a) => a.createdBy)).toEqual(['u-owner']);
  });

  test('org-scoped app is visible to another member', async () => {
    await createCustomApp('u-owner', 'org');
    const { request, url } = makeRequest('GET', '/api/apps');
    const res = await handleApps(env, makeIdentity({ sub: 'u-other' }), request, url);
    expect(res.status).toBe(200);
    const data = ((await res.json()) as { data: unknown[] }).data;
    expect(data.length).toBe(1);
  });

  test('get returns draft spec + versionNo', async () => {
    const id = await createCustomApp();
    const { request, url } = makeRequest('GET', `/api/apps/${id}`);
    const res = await handleApps(env, makeIdentity(), request, url);
    expect(res.status).toBe(200);
    const data = ((await res.json()) as { data: { versionNo: number; spec: { title: string } } })
      .data;
    expect(data.versionNo).toBe(1);
    expect(data.spec.title).toBe('Hello');
  });

  test('get of another users personal app is 404', async () => {
    const id = await createCustomApp('u-owner');
    const { request, url } = makeRequest('GET', `/api/apps/${id}`);
    const res = await handleApps(env, makeIdentity({ sub: 'u-other' }), request, url);
    expect(res.status).toBe(404);
  });
});

describe('PATCH /api/apps/:id (draft iteration)', () => {
  test('appends v2 on matching baseVersionNo', async () => {
    const id = await createCustomApp();
    const { request, url } = makeRequest('PATCH', `/api/apps/${id}`, {
      spec: { ...CUSTOM_SPEC, source: '<html><body><h1>v2</h1></body></html>' },
      baseVersionNo: 1
    });
    const res = await handleApps(env, makeIdentity(), request, url);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { data: { versionNo: number } }).data.versionNo).toBe(2);
  });

  test('stale baseVersionNo is 409', async () => {
    const id = await createCustomApp();
    const first = makeRequest('PATCH', `/api/apps/${id}`, {
      spec: { ...CUSTOM_SPEC, source: '<html>v2</html>' },
      baseVersionNo: 1
    });
    expect((await handleApps(env, makeIdentity(), first.request, first.url)).status).toBe(200);
    const second = makeRequest('PATCH', `/api/apps/${id}`, {
      spec: { ...CUSTOM_SPEC, source: '<html>v3</html>' },
      baseVersionNo: 1
    });
    const res = await handleApps(env, makeIdentity(), second.request, second.url);
    expect(res.status).toBe(409);
  });

  test('other user cannot edit (403)', async () => {
    const id = await createCustomApp('u-owner');
    const { request, url } = makeRequest('PATCH', `/api/apps/${id}`, {
      spec: CUSTOM_SPEC,
      baseVersionNo: 1
    });
    const res = await handleApps(env, makeIdentity({ sub: 'u-other' }), request, url);
    expect(res.status).toBe(404);
  });
});

describe('publish + versions + rollback', () => {
  test('publish snapshots a new published version + audit', async () => {
    const id = await createCustomApp();
    const { request, url } = makeRequest('POST', `/api/apps/${id}/publish`, { note: 'first' });
    const res = await handleApps(env, makeIdentity(), request, url);
    expect(res.status).toBe(201);
    expect(((await res.json()) as { data: { versionNo: number } }).data.versionNo).toBe(2);
    const status = (
      sqlite.prepare('SELECT status FROM apps WHERE id = ?').get(id) as { status: string }
    ).status;
    expect(status).toBe('published');
    const audit = sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM permission_audit_log WHERE resource_id = ? AND action = 'version_published'"
      )
      .get(id) as { n: number };
    expect(audit.n).toBe(1);
  });

  test('versions history lists newest first with isCurrent', async () => {
    const id = await createCustomApp();
    const pub = makeRequest('POST', `/api/apps/${id}/publish`, {});
    await handleApps(env, makeIdentity(), pub.request, pub.url);
    const { request, url } = makeRequest('GET', `/api/apps/${id}/versions`);
    const res = await handleApps(env, makeIdentity(), request, url);
    const data = ((await res.json()) as { data: Array<{ versionNo: number; isCurrent: boolean }> })
      .data;
    expect(data.map((v) => v.versionNo)).toEqual([2, 1]);
    expect(data.find((v) => v.versionNo === 2)?.isCurrent).toBe(true);
  });

  test('rollback creates a NEW version and resets the draft', async () => {
    const id = await createCustomApp();
    const patch = makeRequest('PATCH', `/api/apps/${id}`, {
      spec: { ...CUSTOM_SPEC, source: '<html>v2</html>' },
      baseVersionNo: 1
    });
    await handleApps(env, makeIdentity(), patch.request, patch.url);
    const rb = makeRequest('POST', `/api/apps/${id}/rollback`, { versionNo: 1 });
    const res = await handleApps(env, makeIdentity(), rb.request, rb.url);
    expect(res.status).toBe(201);
    const data = ((await res.json()) as { data: { versionNo: number; spec: { source: string } } })
      .data;
    expect(data.versionNo).toBe(3);
    expect(data.spec.source).toContain('Hello');
    const draft = (
      sqlite.prepare('SELECT spec_json AS s FROM apps WHERE id = ?').get(id) as { s: string }
    ).s;
    expect(draft).toContain('Hello');
  });
});

describe('DELETE /api/apps/:id', () => {
  test('removes app, versions and permission row', async () => {
    const id = await createCustomApp();
    const { request, url } = makeRequest('DELETE', `/api/apps/${id}`);
    const res = await handleApps(env, makeIdentity(), request, url);
    expect(res.status).toBe(200);
    expect(sqlite.prepare('SELECT id FROM apps WHERE id = ?').get(id)).toBeFalsy();
    expect(
      (
        sqlite.prepare('SELECT COUNT(*) AS n FROM app_versions WHERE app_id = ?').get(id) as {
          n: number;
        }
      ).n
    ).toBe(0);
    expect(await getResourcePermission(env, 'app', id)).toBeNull();
  });
});
