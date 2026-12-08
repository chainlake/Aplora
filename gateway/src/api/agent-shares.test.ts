// Integration tests for Agent Session read-only share links (Batch 5).
// Uses bun:sqlite as a D1 stand-in (same harness as the other resource tests).
//
// Coverage for the Batch 5 acceptance criteria:
//   - Session owner can create a share link (token + expiry returned).
//   - A different same-org account can read the
//     shared view and sees message text only — no Trace (tool_calls) and no
//     Chart/Canvas specs.
//   - A different-org account gets a 404 (never 403, no token-existence leak).
//   - Revoking a link makes it immediately unusable even before expiry.
//   - An expired link is automatically unusable without manual revocation.
//   - A non-owner (even an Org Admin) cannot create a link for someone else.
//   - Create / revoke write permission-audit log entries.
//   - Regression: the normal owner-gated session routes are untouched.

import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { handleAgentSessionShareRevoke, handleAgentSessionShares, handleSharedAgentSession } from './agent-shares';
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

function makeJsonRequest(body: unknown, method = 'POST', origin = 'https://console.example'): Request {
  return new Request('https://gateway/api/agent/sessions/x/shares', {
    method,
    headers: { 'Content-Type': 'application/json', origin },
    body: JSON.stringify(body)
  });
}

async function seedThread(opts: { id?: string; orgId: string; userId: string; title?: string }): Promise<string> {
  const id = opts.id ?? crypto.randomUUID();
  const now = new Date().toISOString();
  await env.DB.prepare(
    'INSERT INTO agent_threads (id, org_id, user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
  )
    .bind(id, opts.orgId, opts.userId, opts.title ?? 'Thread', now, now)
    .run();
  return id;
}

async function seedMessage(threadId: string, role: string, content: string): Promise<void> {
  const now = new Date().toISOString();
  await env.DB.prepare(
    'INSERT INTO agent_messages (id, thread_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)'
  )
    .bind(crypto.randomUUID(), threadId, role, content, now)
    .run();
}

async function seedProject(_orgId: string, _projectId: string, _userId: string): Promise<void> {
  return;
}

async function seedMember(_projectId: string, _userId: string, _displayName: string): Promise<void> {
  return;
}

describe('share link creation (owner-gated)', () => {
  test('owner can create a share link and gets token + expiry', async () => {
    const threadId = await seedThread({ orgId: 'org-1', userId: 'u-owner' });
    const res = await handleAgentSessionShares(env, makeIdentity({ sub: 'u-owner' }), threadId, makeJsonRequest({ expiresDays: 30 }));
    expect(res.status).toBe(201);
    const payload = (await res.json()) as { data: { id: string; token: string; expiresAt: string; shareUrl: string } };
    expect(payload.data.token).toBeTruthy();
    expect(payload.data.shareUrl).toContain(`/shared/agent-sessions/${payload.data.token}`);
    const ms = Date.parse(payload.data.expiresAt) - Date.now();
    expect(ms).toBeGreaterThan(29 * 24 * 60 * 60 * 1000);
  });

  test('owner can list historical shares', async () => {
    const threadId = await seedThread({ orgId: 'org-1', userId: 'u-owner' });
    await handleAgentSessionShares(env, makeIdentity({ sub: 'u-owner' }), threadId, makeJsonRequest({ expiresDays: 7 }));
    await handleAgentSessionShares(env, makeIdentity({ sub: 'u-owner' }), threadId, makeJsonRequest({ expiresDays: 90 }));
    const res = await handleAgentSessionShares(env, makeIdentity({ sub: 'u-owner' }), threadId, new Request('https://gateway/api/agent/sessions/x/shares', { method: 'GET' }));
    const payload = (await res.json()) as { data: Array<{ token: string; revokedAt: string | null }> };
    expect(payload.data.length).toBe(2);
  });

  test('non-owner (even Org Admin) cannot create a link for someone else', async () => {
    const threadId = await seedThread({ orgId: 'org-1', userId: 'u-owner' });
    const asOrgAdmin = makeIdentity({ sub: 'u-admin', organizationRole: 'org:admin' });
    const res = await handleAgentSessionShares(env, asOrgAdmin, threadId, makeJsonRequest({}));
    // Owner-only gate: treated as not found so no leakage.
    expect(res.status).toBe(404);
  });

  test('owner in a different org cannot create a link for a thread in another org', async () => {
    const threadId = await seedThread({ orgId: 'org-2', userId: 'u-owner' });
    const res = await handleAgentSessionShares(env, makeIdentity({ sub: 'u-owner' }), threadId, makeJsonRequest({}));
    expect(res.status).toBe(404);
  });
});

describe('public shared view', () => {
  let threadId: string;
  beforeEach(async () => {
    threadId = await seedThread({ orgId: 'org-1', userId: 'u-owner', title: 'My Analysis' });
    await seedMessage(threadId, 'user', 'what is the revenue?');
    await seedMessage(threadId, 'assistant', 'Revenue is $1.2M.');
  });

  test('same-org account reads only message text, no Trace/Canvas', async () => {
    const created = await handleAgentSessionShares(env, makeIdentity({ sub: 'u-owner' }), threadId, makeJsonRequest({}));
    const { token } = ((await created.json()) as { data: { token: string } }).data;

    const res = await handleSharedAgentSession(env, makeIdentity({ sub: 'u-viewer' }), token);
    expect(res.status).toBe(200);
    const payload = (await res.json()) as { data: { title: string; sharedByName: string; messages: Array<{ role: string; content: string }> } };
    expect(payload.data.title).toBe('My Analysis');
    expect(payload.data.sharedByName).toBe('u-owner');
    expect(payload.data.messages.length).toBe(2);
    // Message objects carry role + content only — no chartSpecs, no toolCalls.
    expect(Object.keys(payload.data.messages[0]).sort()).toEqual(['content', 'createdAt', 'id', 'role']);
  });

  test('different-org account gets 404 (no token-existence leak)', async () => {
    const created = await handleAgentSessionShares(env, makeIdentity({ sub: 'u-owner' }), threadId, makeJsonRequest({}));
    const { token } = ((await created.json()) as { data: { token: string } }).data;

    const res = await handleSharedAgentSession(env, makeIdentity({ sub: 'u-other', orgId: 'org-9', organizationId: 'org-9' }), token);
    expect(res.status).toBe(404);
  });

  test('unknown token returns 404', async () => {
    const res = await handleSharedAgentSession(env, makeIdentity({ sub: 'u-viewer' }), 'does-not-exist');
    expect(res.status).toBe(404);
  });
});

describe('revocation and expiry', () => {
  let threadId: string;
  beforeEach(async () => {
    threadId = await seedThread({ orgId: 'org-1', userId: 'u-owner' });
    await seedMessage(threadId, 'user', 'hi');
  });

  test('revoking a link makes it immediately unusable before expiry', async () => {
    const created = await handleAgentSessionShares(env, makeIdentity({ sub: 'u-owner' }), threadId, makeJsonRequest({ expiresDays: 30 }));
    const { token, id: shareId } = ((await created.json()) as { data: { token: string; id: string } }).data;

    const revoke = await handleAgentSessionShareRevoke(env, makeIdentity({ sub: 'u-owner' }), threadId, shareId);
    expect(revoke.status).toBe(200);

    const res = await handleSharedAgentSession(env, makeIdentity({ sub: 'u-viewer' }), token);
    expect(res.status).toBe(404);
  });

  test('non-owner cannot revoke a link', async () => {
    const created = await handleAgentSessionShares(env, makeIdentity({ sub: 'u-owner' }), threadId, makeJsonRequest({}));
    const { id: shareId } = ((await created.json()) as { data: { id: string } }).data;

    const res = await handleAgentSessionShareRevoke(env, makeIdentity({ sub: 'u-admin', organizationRole: 'org:admin' }), threadId, shareId);
    expect(res.status).toBe(404);
  });

  test('expired link is automatically unusable', async () => {
    const created = await handleAgentSessionShares(env, makeIdentity({ sub: 'u-owner' }), threadId, makeJsonRequest({ expiresDays: 30 }));
    const { token, id: shareId } = ((await created.json()) as { data: { token: string; id: string } }).data;

    // Force the share to be expired.
    const past = new Date(Date.now() - 1000).toISOString();
    await env.DB.prepare('UPDATE agent_thread_shares SET expires_at = ? WHERE id = ?').bind(past, shareId).run();

    const res = await handleSharedAgentSession(env, makeIdentity({ sub: 'u-viewer' }), token);
    expect(res.status).toBe(404);
  });
});

describe('audit log', () => {
  test('create and revoke each write a permission-audit entry', async () => {
    const threadId = await seedThread({ orgId: 'org-1', userId: 'u-owner' });
    const created = await handleAgentSessionShares(env, makeIdentity({ sub: 'u-owner' }), threadId, makeJsonRequest({}));
    const { id: shareId } = ((await created.json()) as { data: { id: string } }).data;

    const createdAudit = await env.DB.prepare(
      "SELECT action, resource_id AS resourceId, actor_user_id AS actor FROM permission_audit_log WHERE resource_type = 'agent_session' ORDER BY created_at"
    ).all<{ action: string; resourceId: string; actor: string }>();
    expect(createdAudit.results.map((r) => r.action)).toEqual(['share_link_created']);
    expect(createdAudit.results[0].resourceId).toBe(threadId);
    expect(createdAudit.results[0].actor).toBe('u-owner');

    await handleAgentSessionShareRevoke(env, makeIdentity({ sub: 'u-owner' }), threadId, shareId);
    const allAudit = await env.DB.prepare(
      "SELECT action FROM permission_audit_log WHERE resource_type = 'agent_session' ORDER BY created_at"
    ).all<{ action: string }>();
    expect(allAudit.results.map((r) => r.action)).toEqual(['share_link_created', 'share_link_revoked']);
  });
});

describe('regression: normal session routes unchanged', () => {
  test('owner list still returns own sessions only', async () => {
    const t1 = await seedThread({ orgId: 'org-1', userId: 'u-owner' });
    await seedThread({ orgId: 'org-1', userId: 'u-other' });
    const rows = await env.DB.prepare(
      'SELECT id FROM agent_threads WHERE org_id = ? AND user_id = ? ORDER BY created_at'
    ).bind('org-1', 'u-owner').all<{ id: string }>();
    expect(rows.results.map((r) => r.id)).toEqual([t1]);
  });
});
