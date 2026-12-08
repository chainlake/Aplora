// Batch 1-Step 2: validation tests for the official UIMessage endpoint.
// No LLM calls — only the 400/404 guards before model resolution.
import { Database } from 'bun:sqlite';
import { beforeEach, describe, expect, test } from 'bun:test';

import { handleAgentStreamV2 } from './agent-v2';
import type { Env, Identity } from '../types';

function buildD1(sqlite: Database) {
  function prepare(sql: string) {
    function makeBound(args: unknown[]) {
      return {
        async first<T>(): Promise<T | null> {
          const stmt = sqlite.prepare(sql);
          return ((stmt.get(...(args as never[])) ?? null) as T | null);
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
      bind: (...args: unknown[]) => makeBound(args),
      first: <T>() => makeBound([]).first<T>(),
      all: <T>() => makeBound([]).all<T>(),
      run: () => makeBound([]).run()
    };
  }
  return { async batch(): Promise<void> {}, prepare } as unknown as D1Database;
}

let sqlite: Database;
let env: Env;

function makeIdentity(): Identity {
  return { sub: 'u-owner', orgId: 'org-1' } as Identity;
}

function v2Request(body: unknown): Request {
  return new Request('https://gateway/api/ai-chat/stream-v2', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

const uiMessage = (text: string) => ({
  id: 'msg-1',
  role: 'user' as const,
  parts: [{ type: 'text', text }]
});

beforeEach(() => {
  sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE agent_threads (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, user_id TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE agent_messages (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL);
  `);
  env = { DB: buildD1(sqlite) } as unknown as Env;
});

describe('handleAgentStreamV2 validation', () => {
  test('rejects missing messages', async () => {
    const res = await handleAgentStreamV2(env, makeIdentity(), v2Request({ threadId: 't1' }));
    expect(res.status).toBe(400);
  });

  test('rejects unknown thread', async () => {
    const res = await handleAgentStreamV2(
      env,
      makeIdentity(),
      v2Request({ threadId: 'missing', messages: [uiMessage('hi')] })
    );
    expect(res.status).toBe(404);
  });

  test('mints a thread when none is supplied', async () => {
    // Model resolution fails without gateway config — but the thread row
    // must already exist by then (lazy create-on-first-send).
    await handleAgentStreamV2(env, makeIdentity(), v2Request({ messages: [uiMessage('hi')] })).catch(
      () => {}
    );
    const row = await env.DB.prepare(
      "SELECT id, title FROM agent_threads WHERE user_id = 'u-owner'"
    ).first<{ id: string; title: string }>();
    expect(row?.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(row?.title).toBe('hi');
  });

  test('rejects non-array attachments', async () => {
    const res = await handleAgentStreamV2(
      env,
      makeIdentity(),
      v2Request({ threadId: 't1', messages: [uiMessage('hi')], attachments: 'nope' })
    );
    expect(res.status).toBe(400);
  });

  test('rejects malformed attachment fileId', async () => {
    const res = await handleAgentStreamV2(
      env,
      makeIdentity(),
      v2Request({ threadId: 't1', messages: [uiMessage('hi')], attachments: [{ fileId: 'not-a-uuid' }] })
    );
    expect(res.status).toBe(400);
  });

  test('rejects too many attachments', async () => {
    const many = Array.from({ length: 11 }, (_, i) => ({ fileId: `35ab9c99-3a7a-4464-8760-08afca87ef${String(i).padStart(2, '0')}` }));
    const res = await handleAgentStreamV2(
      env,
      makeIdentity(),
      v2Request({ threadId: 't1', messages: [uiMessage('hi')], attachments: many })
    );
    expect(res.status).toBe(400);
  });

  test('rejects non-array mentions', async () => {
    const res = await handleAgentStreamV2(
      env,
      makeIdentity(),
      v2Request({ threadId: 't1', messages: [uiMessage('hi')], mentions: 'nope' })
    );
    expect(res.status).toBe(400);
  });

  test('persists the user turn before streaming', async () => {
    const now = new Date().toISOString();
    await env.DB.prepare(
      'INSERT INTO agent_threads (id, org_id, user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind('t1', 'org-1', 'u-owner', 't', now, now).run();
    // Model resolution will fail without gateway config — but the user
    // message must already be persisted by then.
    await handleAgentStreamV2(
      env,
      makeIdentity(),
      v2Request({ threadId: 't1', messages: [uiMessage('hello')] })
    ).catch(() => {});
    const row = await env.DB.prepare(
      "SELECT content FROM agent_messages WHERE thread_id = ? AND role = 'user'"
    ).bind('t1').first<{ content: string }>();
    expect(row?.content).toBe('hello');
  });
});
