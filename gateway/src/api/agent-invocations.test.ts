// Tests for GET /api/agent/invocations (org inference log, Batch 4).
// Uses bun:sqlite as a D1 stand-in with the real migrations.
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { handleAgentInvocations } from './agent-invocations';
import type { Env, Identity } from '../types';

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

function identity(): Identity {
  return {
    sub: 'u-1',
    orgId: 'org-1',
    organizationId: 'org-1',
    organizationRole: 'org:admin',
    platformRole: 'user',
    exp: Math.floor(Date.now() / 1000) + 60
  } as unknown as Identity;
}

function seed() {
  const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
  sqlite.exec(`INSERT INTO agent_threads (id, org_id, user_id, title, created_at, updated_at)
    VALUES ('t-1', 'org-1', 'u-9', 't', '${at(60)}', '${at(60)}')`);
  sqlite.exec(`INSERT INTO agent_threads (id, org_id, user_id, title, created_at, updated_at)
    VALUES ('t-2', 'org-2', 'u-9', 't', '${at(60)}', '${at(60)}')`);
  sqlite.exec(`INSERT INTO agent_model_invocations
    (id, org_id, session_id, provider, model_id, input_tokens, output_tokens, total_tokens, status, duration_ms, created_at)
    VALUES
    ('i-new', 'org-1', 't-1', 'opencode', 'gpt-6-luna', 100, 20, 120, 'ok', 2090, '${at(5)}'),
    ('i-old', 'org-1', 't-1', 'opencode', 'gpt-6-luna', 10, 5, 15, 'ok', 1500, '${at(50)}'),
    ('i-err', 'org-1', 't-1', 'opencode', 'muse-spark-1.3-contributor', 0, 0, 0, 'error', 300, '${at(20)}'),
    ('i-other-org', 'org-2', 't-2', 'opencode', 'gpt-6-luna', 1, 1, 2, 'ok', 100, '${at(5)}')`);
}

async function get(query: string) {
  const request = new Request(`https://gateway.local/api/agent/invocations${query}`, {
    headers: { Authorization: 'Bearer x' }
  });
  const response = await handleAgentInvocations(env, identity(), request, new URL(request.url));
  return (await response.json()) as {
    success: boolean;
    data: { invocations: Record<string, unknown>[]; nextCursor: string | null };
  };
}

beforeEach(() => {
  sqlite = new Database(':memory:');
  applyMigrations(sqlite);
  env = { DB: buildD1(sqlite) } as Env;
  seed();
});

afterEach(() => {
  sqlite.close();
});

describe('handleAgentInvocations', () => {
  test('lists newest-first scoped to the org with user join', async () => {
    const body = await get('?limit=50');
    expect(body.success).toBe(true);
    const ids = body.data.invocations.map((row) => row.id);
    expect(ids).toEqual(['i-new', 'i-err', 'i-old']);
    expect(body.data.invocations[0].user_id).toBe('u-9');
    expect(body.data.nextCursor).toBeNull();
  });

  test('filters by status and paginates with cursor', async () => {
    const first = await get('?status=error&limit=10');
    expect(first.data.invocations.map((row) => row.id)).toEqual(['i-err']);
    const page1 = await get('?limit=2');
    expect(page1.data.invocations.map((row) => row.id)).toEqual(['i-new', 'i-err']);
    expect(typeof page1.data.nextCursor).toBe('string');
    const page2 = await get(`?limit=2&cursor=${encodeURIComponent(page1.data.nextCursor as string)}`);
    expect(page2.data.invocations.map((row) => row.id)).toEqual(['i-old']);
    expect(page2.data.nextCursor).toBeNull();
  });

  test('clamps an ancient since to the 30-day window instead of failing', async () => {
    const body = await get('?since=2020-01-01T00:00:00Z&limit=50');
    expect(body.success).toBe(true);
    // Clamped to [30d ago, now]: recent rows still match (not unbounded).
    expect(body.data.invocations.map((row) => row.id)).toEqual(['i-new', 'i-err', 'i-old']);
  });
});
