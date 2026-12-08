// Thread list pagination / search and rename ordering guards.
// Uses bun:sqlite as a D1 stand-in (same harness as agent-shares.test.ts).
//
// Covers:
//   - Legacy GET (no paging params) still returns the full array, pinned
//     first, then by recency.
//   - Paged GET (`limit`) returns `{ threads, nextCursor }`; walking the
//     cursor yields every row exactly once, in list order.
//   - `q` filters titles case-insensitively (and `%`/`_` stay literal).
//   - Malformed cursors are 400s, not 500s.
//   - PATCH with an unchanged title does NOT bump updated_at (opening rename
//     and cancelling must never reorder the list); a real rename does;
//     pin-only PATCH preserves updated_at.

import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { decodeThreadCursor, handleAgentThread, handleAgentThreads } from './agent';
import type { Env, Identity } from '../types';

const MIGRATIONS_DIR = join(import.meta.dir, '..', '..', 'migrations');

function buildD1(sqlite: Database) {
  function prepare(sql: string) {
    function bindBound(args: unknown[]) {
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
        return bindBound(args);
      },
      first: <T>() => bindBound([]).first<T>(),
      all: <T>() => bindBound([]).all<T>(),
      run: () => bindBound([]).run()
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

function getUrl(path: string): URL {
  return new URL(`https://gateway${path}`);
}

async function seedThread(opts: {
  id?: string;
  title: string;
  pinned?: boolean;
  updatedAt: string;
  projectId?: string | null;
}): Promise<string> {
  // Batch 5: `agent_threads.project_id` is dropped. `projectId` stays in the
  // opts (and `?projectId=` in request URLs) as accepted-but-ignored legacy
  // input; the handler scoping is org-wide now.
  const id = opts.id ?? crypto.randomUUID();
  await env.DB.prepare(
    'INSERT INTO agent_threads (id, org_id, user_id, title, pinned, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  )
    .bind(id, 'org-1', 'u-owner', opts.title, opts.pinned ? 1 : 0, opts.updatedAt, opts.updatedAt)
    .run();
  return id;
}

async function seedMessage(threadId: string, role: 'user' | 'assistant', content: string, createdAt?: string): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO agent_messages (id, thread_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)'
  )
    .bind(crypto.randomUUID(), threadId, role, content, createdAt ?? new Date().toISOString())
    .run();
}

async function readThread(id: string): Promise<{ title: string; updatedAt: string; pinned: number }> {
  const row = await env.DB.prepare(
    'SELECT title, updated_at AS updatedAt, pinned FROM agent_threads WHERE id = ?'
  ).bind(id).first<{ title: string; updatedAt: string; pinned: number }>();
  if (!row) throw new Error(`missing thread ${id}`);
  return row;
}

interface ThreadRow {
  id: string;
  title: string;
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
}

// Deterministic past timestamps: `minute` minutes before "now", so a real
// rename (which stamps `new Date()`) always compares greater.
const T = (minute: number): string => new Date(Date.now() - (90 - minute) * 60_000).toISOString();

describe('GET /ai-chat/threads', () => {
  test('legacy response stays a pinned-first, recency-ordered array', async () => {
    await seedThread({ title: 'old', updatedAt: T(1) });
    await seedThread({ title: 'new', updatedAt: T(3) });
    await seedThread({ title: 'pinned-old', pinned: true, updatedAt: T(0) });
    await seedThread({ title: 'mid', updatedAt: T(2) });

    const res = await handleAgentThreads(env, makeIdentity(), new Request(getUrl('/ai-chat/threads?projectId=p1')), getUrl('/ai-chat/threads?projectId=p1'));
    const body = (await res.json()) as { success: boolean; data: ThreadRow[] };
    expect(body.success).toBe(true);
    expect(Array.isArray(body.data)).toBe(true);
    expect(body.data.map((row) => row.title)).toEqual(['pinned-old', 'new', 'mid', 'old']);
    expect(body.data[0].pinned).toBe(true);
  });

  test('cursor walk returns every row exactly once, in list order', async () => {
    const titles = ['t0', 't1', 't2', 't3', 't4'];
    for (let i = 0; i < titles.length; i += 1) {
      await seedThread({ title: titles[i], updatedAt: T(i) });
    }
    // One pinned row must stay ahead of the whole walk.
    await seedThread({ title: 'pinned', pinned: true, updatedAt: T(0) });

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    for (;;) {
      const qs = cursor
        ? `?projectId=p1&limit=2&cursor=${encodeURIComponent(cursor)}`
        : '?projectId=p1&limit=2';
      const pageUrl = getUrl(`/ai-chat/threads${qs}`);
      const res = await handleAgentThreads(env, makeIdentity(), new Request(pageUrl), pageUrl);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { success: boolean; data: { threads: ThreadRow[]; nextCursor: string | null } };
      expect(body.success).toBe(true);
      expect(body.data.threads.length).toBeLessThanOrEqual(2);
      for (const row of body.data.threads) seen.push(row.title);
      pages += 1;
      if (!body.data.nextCursor) break;
      // Cursors must decode to the shape the next page consumes.
      expect(decodeThreadCursor(body.data.nextCursor)).not.toBeNull();
      cursor = body.data.nextCursor;
      if (pages > 10) throw new Error('pagination did not terminate');
    }
    expect(seen).toEqual(['pinned', 't4', 't3', 't2', 't1', 't0']);
  });

  test('q filters titles case-insensitively; % stays literal', async () => {
    await seedThread({ title: 'Deploy Checklist', updatedAt: T(1) });
    await seedThread({ title: 'draft 100% review', updatedAt: T(2) });
    await seedThread({ title: 'unrelated', updatedAt: T(3) });

    const search = async (q: string): Promise<string[]> => {
      const path = `/ai-chat/threads?projectId=p1&q=${encodeURIComponent(q)}`;
      const res = await handleAgentThreads(env, makeIdentity(), new Request(getUrl(path)), getUrl(path));
      const body = (await res.json()) as { success: boolean; data: { threads: ThreadRow[]; nextCursor: string | null } };
      return body.data.threads.map((row) => row.title);
    };
    expect(await search('deploy')).toEqual(['Deploy Checklist']);
    expect(await search('100%')).toEqual(['draft 100% review']);
    expect(await search('nothing-here')).toEqual([]);
  });

  test('malformed cursor is a 400, not a 500', async () => {
    const path = '/ai-chat/threads?projectId=p1&limit=2&cursor=!!!not-base64!!!';
    const res = await handleAgentThreads(env, makeIdentity(), new Request(getUrl(path)), getUrl(path));
    expect(res.status).toBe(400);
  });

  test('limit clamps and non-numeric limit is a 400', async () => {
    await seedThread({ title: 'only', updatedAt: T(1) });
    const bad = '/ai-chat/threads?projectId=p1&limit=nope';
    expect((await handleAgentThreads(env, makeIdentity(), new Request(getUrl(bad)), getUrl(bad))).status).toBe(400);
    const huge = '/ai-chat/threads?projectId=p1&limit=99999';
    const res = await handleAgentThreads(env, makeIdentity(), new Request(getUrl(huge)), getUrl(huge));
    const body = (await res.json()) as { success: boolean; data: { threads: ThreadRow[]; nextCursor: string | null } };
    expect(body.data.threads).toHaveLength(1);
    expect(body.data.nextCursor).toBeNull();
  });

  test('list rows carry preview snippet + message count', async () => {
    const withMessages = await seedThread({ title: 'chatty', updatedAt: T(2) });
    await seedMessage(withMessages, 'user', 'How do I reset my password please?', T(10));
    await seedMessage(withMessages, 'assistant', 'Here is how you reset it...', T(11));
    await seedMessage(withMessages, 'user', 'Thanks!', T(12));
    const empty = await seedThread({ title: 'empty', updatedAt: T(3) });
    void empty;

    const res = await handleAgentThreads(env, makeIdentity(), new Request(getUrl('/ai-chat/threads?projectId=p1&limit=10')), getUrl('/ai-chat/threads?projectId=p1&limit=10'));
    const body = (await res.json()) as {
      success: boolean;
      data: { threads: Array<ThreadRow & { preview: string | null; messageCount: number }>; nextCursor: string | null };
    };
    const chatty = body.data.threads.find((row) => row.title === 'chatty');
    expect(chatty?.preview).toBe('Thanks!');
    expect(chatty?.messageCount).toBe(3);
    const emptyRow = body.data.threads.find((row) => row.title === 'empty');
    expect(emptyRow?.preview).toBeNull();
    expect(emptyRow?.messageCount).toBe(0);
  });
});

describe('PATCH /ai-chat/threads/:id', () => {
  test('unchanged title keeps updatedAt; new title bumps it; pin-only keeps it', async () => {
    const id = await seedThread({ title: 'keep me', updatedAt: T(10) });
    const before = await readThread(id);

    const patch = async (payload: unknown): Promise<{ title: string; updatedAt: string; pinned: boolean }> => {
      const path = `/ai-chat/threads/${id}?projectId=p1`;
      const res = await handleAgentThread(
        env,
        makeIdentity(),
        id,
        new Request(getUrl(path), { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }),
        getUrl(path)
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { success: boolean; data: { title: string; updatedAt: string; pinned: boolean } };
      return body.data;
    };

    // No-op rename: byte-identical title must not move the row.
    const same = await patch({ title: 'keep me' });
    expect(same.updatedAt).toBe(before.updatedAt);
    expect((await readThread(id)).updatedAt).toBe(before.updatedAt);

    // Real rename bumps.
    const renamed = await patch({ title: 'changed' });
    expect(renamed.title).toBe('changed');
    expect(Date.parse(renamed.updatedAt)).toBeGreaterThan(Date.parse(before.updatedAt));

    // Pin-only preserves.
    const afterRename = await readThread(id);
    const pinned = await patch({ pinned: true });
    expect(pinned.pinned).toBe(true);
    expect(pinned.updatedAt).toBe(afterRename.updatedAt);
  });
});
