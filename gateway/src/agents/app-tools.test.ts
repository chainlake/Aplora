// Unit tests for the unified App artifact agent runners (Batch App-3).
// Uses bun:sqlite with all migrations applied as the D1 stand-in.

import { Database } from 'bun:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { runGetAppSpec, runPatchApp, runRenderApp } from './app-tools';
import type { Env, Identity } from '../types';

const MIGRATIONS_DIR = join(import.meta.dir, '..', '..', 'migrations');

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

let sqlite: Database;
let env: Env;

beforeEach(() => {
  sqlite = new Database(':memory:');
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  for (const f of files) {
    sqlite.exec(readFileSync(join(MIGRATIONS_DIR, f), 'utf-8'));
  }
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

const HTML = '<html><body><h1>Hi</h1></body></html>';

describe('runRenderApp', () => {
  test('creates a persisted v1 draft', async () => {
    const res = await runRenderApp(env, makeIdentity(), 'thread-1', {
      title: 'Hello',
      kind: 'custom',
      spec: { title: 'Hello', source: HTML }
    });
    expect(res.ok).toBe(true);
    expect(res.versionNo).toBe(1);
    expect(typeof res.appId).toBe('string');
    const row = sqlite
      .prepare('SELECT thread_id AS t FROM apps WHERE id = ?')
      .get(res.appId as string) as { t: string };
    expect(row.t).toBe('thread-1');
  });

  test('rejects unknown kind', async () => {
    const res = await runRenderApp(env, makeIdentity(), 't', {
      title: 'X',
      kind: 'nope',
      spec: {}
    });
    expect(res.ok).toBe(false);
  });

  test('chart kind without snapshot is rejected', async () => {
    const res = await runRenderApp(env, makeIdentity(), 't', {
      title: 'C',
      kind: 'chart',
      spec: { title: 'C', source: HTML }
    });
    expect(res.ok).toBe(false);
  });
});

describe('runGetAppSpec + runPatchApp', () => {
  test('read returns draft + baseVersion, patch appends v2, stale rebase works', async () => {
    const created = await runRenderApp(env, makeIdentity(), 't', {
      title: 'Hello',
      kind: 'custom',
      spec: { title: 'Hello', source: HTML }
    });
    expect(created.ok).toBe(true);
    const appId = created.appId as string;

    const got = await runGetAppSpec(env, makeIdentity(), { appId });
    expect(got.ok).toBe(true);
    expect(got.baseVersion).toBe(1);
    expect(got.readOnly).toBe(false);

    const patched = await runPatchApp(env, makeIdentity(), {
      appId,
      spec: { title: 'Hello', source: '<html><body><h1>v2</h1></body></html>' },
      baseVersion: 1
    });
    expect(patched.ok).toBe(true);
    expect(patched.versionNo).toBe(2);

    const stale = await runPatchApp(env, makeIdentity(), {
      appId,
      spec: { title: 'Hello', source: '<html>v3</html>' },
      baseVersion: 1
    });
    expect(stale.ok).toBe(false);
    expect(stale.stale).toBe(true);
    expect(stale.baseVersion).toBe(2);
  });
});
