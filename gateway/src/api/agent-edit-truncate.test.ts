// Tests for truncateThreadToCount (edit-and-resend history truncation).
// Uses bun:sqlite as a D1 stand-in (same harness as agent-shares.test.ts).
//
// Editing an earlier message and resending previously only truncated the
// client's in-memory state — the DB kept every message ever sent, so
// navigating away and back (a fresh thread load) replayed the original,
// pre-edit history. truncateThreadToCount is the fix: given the number of
// messages that should remain (which the client always knows from its own
// message list — see comment in agent.ts on why this is count-based rather
// than id-based), it deletes everything after that point, scoped to the
// owning thread, before the new content is inserted.

import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { truncateThreadToCount } from './agent';
import type { Env } from '../types';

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
});

afterEach(() => {
  sqlite.close();
});

async function seedThread(opts: { orgId: string; userId: string }): Promise<string> {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await env.DB.prepare(
    'INSERT INTO agent_threads (id, org_id, user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
  )
    .bind(id, opts.orgId, opts.userId, 'Thread', now, now)
    .run();
  return id;
}

// Strictly increasing timestamps (ISO strings compare lexicographically and
// sort correctly for ORDER BY created_at), mirroring real message order.
let clock = Date.parse('2026-01-01T00:00:00.000Z');
function nextTimestamp(): string {
  clock += 1000;
  return new Date(clock).toISOString();
}

async function seedMessage(threadId: string, role: string, content: string): Promise<string> {
  const id = crypto.randomUUID();
  await env.DB.prepare(
    'INSERT INTO agent_messages (id, thread_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)'
  )
    .bind(id, threadId, role, content, nextTimestamp())
    .run();
  return id;
}

async function messageContents(threadId: string): Promise<string[]> {
  const rows = await env.DB
    .prepare('SELECT content FROM agent_messages WHERE thread_id = ? ORDER BY created_at')
    .bind(threadId)
    .all<{ content: string }>();
  return rows.results.map((row) => row.content);
}

describe('truncateThreadToCount', () => {
  test('keeps the first N messages, deletes everything after', async () => {
    const threadId = await seedThread({ orgId: 'org-1', userId: 'u-1' });
    await seedMessage(threadId, 'user', 'first question');
    await seedMessage(threadId, 'assistant', 'first answer');
    await seedMessage(threadId, 'user', 'second question (to be edited)');
    await seedMessage(threadId, 'assistant', 'second answer');
    await seedMessage(threadId, 'user', 'third question');
    await seedMessage(threadId, 'assistant', 'third answer');

    // Editing the 3rd message (0-indexed position 2) means 2 messages
    // precede it — mirrors what the client sends as keepMessageCount.
    await truncateThreadToCount(env, threadId, 2);

    expect(await messageContents(threadId)).toEqual(['first question', 'first answer']);
  });

  test('keepCount 0 — editing the very first message clears the whole thread', async () => {
    const threadId = await seedThread({ orgId: 'org-1', userId: 'u-1' });
    await seedMessage(threadId, 'user', 'hello, how are you');
    await seedMessage(threadId, 'assistant', 'Hello! I\u2019m doing great.');
    await seedMessage(threadId, 'user', 'hello. who are you');

    await truncateThreadToCount(env, threadId, 0);

    expect(await messageContents(threadId)).toEqual([]);
  });

  test('keepCount >= current length is a no-op', async () => {
    const threadId = await seedThread({ orgId: 'org-1', userId: 'u-1' });
    await seedMessage(threadId, 'user', 'hello');
    await seedMessage(threadId, 'assistant', 'hi there');

    await truncateThreadToCount(env, threadId, 5);

    expect(await messageContents(threadId)).toEqual(['hello', 'hi there']);
  });

  test('negative or non-integer keepCount is ignored rather than deleting everything', async () => {
    const threadId = await seedThread({ orgId: 'org-1', userId: 'u-1' });
    await seedMessage(threadId, 'user', 'hello');
    await seedMessage(threadId, 'assistant', 'hi there');

    await truncateThreadToCount(env, threadId, -1);
    await truncateThreadToCount(env, threadId, 1.5);

    expect(await messageContents(threadId)).toEqual(['hello', 'hi there']);
  });

  test('scoped to the owning thread — a different thread\'s messages are untouched', async () => {
    const threadA = await seedThread({ orgId: 'org-1', userId: 'u-1' });
    const threadB = await seedThread({ orgId: 'org-1', userId: 'u-1' });
    await seedMessage(threadA, 'user', 'A: first');
    await seedMessage(threadA, 'assistant', 'A: reply');
    await seedMessage(threadB, 'user', 'B: first');
    await seedMessage(threadB, 'assistant', 'B: reply');

    await truncateThreadToCount(env, threadA, 0);

    expect(await messageContents(threadA)).toEqual([]);
    expect(await messageContents(threadB)).toEqual(['B: first', 'B: reply']);
  });
});
