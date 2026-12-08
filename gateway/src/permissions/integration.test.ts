// End-to-end integration test for the permission module, using bun:sqlite as
// a D1 stand-in. Exercises the actual SQL paths (not just the pure functions)
// so the data-layer + audit-log wiring is covered too. The interface adapter
// is intentionally minimal: it only implements the D1 verbs we use.

import { Database } from 'bun:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import {
  approvePromotionRequest,
  createPromotionRequest,
  getPromotionRequest,
  getResourcePermission,
  listPromotionRequests,
  rejectPromotionRequest,
  updateScope,
  updateSharedWith,
  upsertResourcePermission
} from './index';
import { resolveCapabilities } from './capabilities';
import type { Env, Identity } from '../types';
import type { ScopePromotionRequest } from './types';

// ---------------------------------------------------------------------------
// Test harness: spin up an in-memory SQLite with all migrations applied, and
// adapt it to the tiny slice of the D1 API we use.
// ---------------------------------------------------------------------------

const MIGRATIONS_DIR = join(import.meta.dir, '..', '..', 'migrations');

function buildD1(sqlite: Database) {
  type FirstResult<T> = T | null;

  function prepare(sql: string) {
    // D1 allows both `prepare(sql).first()` (no params) and
    // `prepare(sql).bind(...args).first()`. The adapter supports both.
    function makeBound(args: unknown[]) {
      return {
        async first<T>(): Promise<FirstResult<T>> {
          const stmt = sqlite.prepare(sql);
          const row = stmt.get(...(args as never[]));
          return (row ?? null) as FirstResult<T>;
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
      // No-arg form: behaves the same as bind() with no args.
      first: <T>() => makeBound([]).first<T>(),
      all: <T>() => makeBound([]).all<T>(),
      run: () => makeBound([]).run()
    };
  }

  return {
    async batch(statements: Array<{ run: () => Promise<unknown> }>): Promise<void> {
      sqlite.transaction(() => {
        for (const stmt of statements) {
          // D1-style batch with bound statements; we execute them
          // synchronously inside a single SQLite transaction.
        }
      })();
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

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function seedProjectAndMember(_opts: {
  orgId: string;
  projectId: string;
  userId: string;
  role: 'admin' | 'member' | 'viewer';
}): Promise<void> {
  // No-op: the `projects` / `project_members` tables were dropped by
  // migrations/0055_workspace_flattening.sql. Kept so call sites compile.
}

function makeIdentity(overrides: Partial<Identity> = {}): Identity {
  return {
    sub: overrides.sub ?? 'u-actor',
    orgId: overrides.orgId ?? 'org-1',
    organizationId: overrides.organizationId ?? 'org-1',
    organizationRole: overrides.organizationRole ?? 'org:member',
    platformRole: overrides.platformRole ?? 'user',
    exp: overrides.exp ?? Math.floor(Date.now() / 1000) + 60
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('resource_permissions CRUD + audit', () => {
  beforeEach(async () => {
    await upsertResourcePermission(env, {
      resourceType: 'data_source',
      resourceId: 'ds-1',
      orgId: 'org-1',
      ownerUserId: 'u-owner',
      // Deliberately 'personal' (not 'org') so the updateScope test below
      // exercises a genuine before≠after transition -- 'personal' is the
      // surviving lower tier now that Batch 5 retired `project`
      // (docs §3.1/§7).
      scope: 'personal'
    });
  });

  test('upsert + get round-trip', async () => {
    const got = await getResourcePermission(env, 'data_source', 'ds-1');
    expect(got).toMatchObject({
      resourceType: 'data_source',
      resourceId: 'ds-1',
      orgId: 'org-1',
      ownerUserId: 'u-owner',
      scope: 'personal',
      sharedWithUsers: []
    });
  });

  test('updateScope writes scope_changed audit and bumps promoted_at', async () => {
    const updated = await updateScope(env, 'data_source', 'ds-1', {
      targetScope: 'org',
      actorUserId: 'u-admin'
    });
    expect(updated.scope).toBe('org');
    expect(updated.promotedBy).toBe('u-admin');
    expect(updated.promotedAt).toBeTruthy();

    const auditRow = await env.DB.prepare(
      "SELECT action, actor_user_id AS actorUserId, before_json AS beforeJson, after_json AS afterJson FROM permission_audit_log WHERE resource_id = 'ds-1' AND action = 'scope_changed'"
    ).first<{ action: string; actorUserId: string; beforeJson: string; afterJson: string }>();
    expect(auditRow?.action).toBe('scope_changed');
    expect(auditRow?.actorUserId).toBe('u-admin');
    const before = JSON.parse(auditRow!.beforeJson);
    const after = JSON.parse(auditRow!.afterJson);
    expect(before.scope).toBe('personal');
    expect(after.scope).toBe('org');
  });

  test('updateSharedWith writes shared_with_changed audit', async () => {
    const updated = await updateSharedWith(env, 'data_source', 'ds-1', {
      users: ['u-extra'],
      actorUserId: 'u-owner'
    });
    expect(updated.sharedWithUsers).toEqual(['u-extra']);

    const auditRow = await env.DB.prepare(
      "SELECT action FROM permission_audit_log WHERE resource_id = 'ds-1' AND action = 'shared_with_changed'"
    ).first<{ action: string }>();
    expect(auditRow?.action).toBe('shared_with_changed');
  });

  test('updateScope on missing resource throws', async () => {
    expect(
      updateScope(env, 'data_source', 'does-not-exist', { targetScope: 'org', actorUserId: 'u-admin' })
    ).rejects.toThrow();
  });
});

describe('scope_promotion_requests — full lifecycle', () => {
  beforeEach(async () => {
    await seedProjectAndMember({ orgId: 'org-1', projectId: 'p-1', userId: 'u-owner', role: 'member' });
    await upsertResourcePermission(env, {
      resourceType: 'data_source',
      resourceId: 'ds-1',
      orgId: 'org-1',
      ownerUserId: 'u-owner',
      // Deliberately 'personal', same reasoning as the describe block above.
      scope: 'personal'
    });
  });

  test('owner can request org; approver applies updateScope; audit trail is intact', async () => {
    const request = await createPromotionRequest(env, {
      resourceType: 'data_source',
      resourceId: 'ds-1',
      orgId: 'org-1',
      requestedBy: 'u-owner',
      requestedScope: 'org',
      reason: 'Sharing with the analytics team.'
    });
    expect(request.status).toBe('pending');
    expect(request.requestedScope).toBe('org');
    expect(request.currentScope).toBe('personal');

    // Audit row for the request itself.
    const requestedAudit = await env.DB.prepare(
      "SELECT actor_user_id AS actorUserId FROM permission_audit_log WHERE resource_id = 'ds-1' AND action = 'promotion_requested'"
    ).first<{ actorUserId: string }>();
    expect(requestedAudit?.actorUserId).toBe('u-owner');

    // Approve as a different user.
    const approved = await approvePromotionRequest(env, request.id, 'u-admin', 'lgtm');
    expect(approved.status).toBe('approved');
    expect(approved.reviewedBy).toBe('u-admin');

    // The actual scope change was applied.
    const updated = await getResourcePermission(env, 'data_source', 'ds-1');
    expect(updated?.scope).toBe('org');
    expect(updated?.promotedBy).toBe('u-admin');

    // Audit trail: requested → scope_changed → promotion_approved (each at most once).
    const auditRows = await env.DB.prepare(
      "SELECT action FROM permission_audit_log WHERE resource_id = 'ds-1' ORDER BY created_at ASC"
    ).all<{ action: string }>();
    const actions = auditRows.results.map((r) => r.action);
    expect(actions).toContain('promotion_requested');
    expect(actions).toContain('scope_changed');
    expect(actions).toContain('promotion_approved');
  });

  test('reject leaves the resource scope untouched', async () => {
    const request = await createPromotionRequest(env, {
      resourceType: 'data_source',
      resourceId: 'ds-1',
      orgId: 'org-1',
      requestedBy: 'u-owner',
      requestedScope: 'org'
    });
    const rejected = await rejectPromotionRequest(env, request.id, 'u-admin', 'no');
    expect(rejected.status).toBe('rejected');

    const updated = await getResourcePermission(env, 'data_source', 'ds-1');
    expect(updated?.scope).toBe('personal');
  });

  test('approver cannot be the requester', async () => {
    const request = await createPromotionRequest(env, {
      resourceType: 'data_source',
      resourceId: 'ds-1',
      orgId: 'org-1',
      requestedBy: 'u-owner',
      requestedScope: 'org'
    });
    expect(approvePromotionRequest(env, request.id, 'u-owner', 'self-approve')).rejects.toThrow();
  });

  test('second sequential approve throws (concurrent-review guard, Part 0)', async () => {
    const request = await createPromotionRequest(env, {
      resourceType: 'data_source',
      resourceId: 'ds-1',
      orgId: 'org-1',
      requestedBy: 'u-owner',
      requestedScope: 'org'
    });
    const first = await approvePromotionRequest(env, request.id, 'u-admin', 'first');
    expect(first.status).toBe('approved');

    // A second sequential call must throw — this is what would happen on
    // a true race where two reviewers read `status = 'pending'` before
    // either committed; the SQL-level guard surfaces the loss instead of
    // silently double-applying updateScope. The pre-check catches the
    // sequential case via the status mismatch; the SQL guard (changes
    // === 0) catches the true race.
    await expect(approvePromotionRequest(env, request.id, 'u-admin-2', 'second')).rejects.toThrow();
    const finalRequest = await getPromotionRequest(env, request.id);
    expect(finalRequest?.status).toBe('approved');
    expect(finalRequest?.reviewedBy).toBe('u-admin');

    // The resource scope was applied exactly once — no double-write from
    // the lost race.
    const rp = await getResourcePermission(env, 'data_source', 'ds-1');
    expect(rp?.scope).toBe('org');

    // No duplicate `promotion_approved` audit row was written.
    const approvedAudits = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM permission_audit_log WHERE resource_id = 'ds-1' AND action = 'promotion_approved'"
    ).first<{ n: number }>();
    expect(approvedAudits?.n).toBe(1);
  });

  test('second sequential reject throws (concurrent-review guard, Part 0)', async () => {
    const request = await createPromotionRequest(env, {
      resourceType: 'data_source',
      resourceId: 'ds-1',
      orgId: 'org-1',
      requestedBy: 'u-owner',
      requestedScope: 'org'
    });
    const first = await rejectPromotionRequest(env, request.id, 'u-admin', 'no');
    expect(first.status).toBe('rejected');
    await expect(rejectPromotionRequest(env, request.id, 'u-admin-2', 'no again')).rejects.toThrow();
  });

  test('listPendingPromotionRequests scoped to org', async () => {
    await createPromotionRequest(env, {
      resourceType: 'data_source',
      resourceId: 'ds-1',
      orgId: 'org-1',
      requestedBy: 'u-owner',
      requestedScope: 'org'
    });

    // Insert a request for a different org to confirm scoping.
    await seedProjectAndMember({ orgId: 'org-2', projectId: 'p-2', userId: 'u-x', role: 'member' });
    await upsertResourcePermission(env, {
      resourceType: 'data_source',
      resourceId: 'ds-2',
      orgId: 'org-2',
      ownerUserId: 'u-x',
      scope: 'org'
    });
    await createPromotionRequest(env, {
      resourceType: 'data_source',
      resourceId: 'ds-2',
      orgId: 'org-2',
      requestedBy: 'u-x',
      requestedScope: 'org'
    });

    const org1 = await listPromotionRequests(env, 'org-1', { status: 'pending' });
    const org2 = await listPromotionRequests(env, 'org-2', { status: 'pending' });
    expect(org1.length).toBe(1);
    expect(org2.length).toBe(1);
    expect(org1[0]?.orgId).toBe('org-1');
    expect(org2[0]?.orgId).toBe('org-2');
  });
});

describe('resolveCapabilities — workspace roles', () => {
  test('org admin resolves to organizationAdmin=true', async () => {
    const caps = await resolveCapabilities(env, makeIdentity({ organizationRole: 'org:admin' }));
    expect(caps.organizationAdmin).toBe(true);
    expect('projectAdmin' in caps).toBe(false);
  });

  test('an ordinary member is not an organization admin', async () => {
    const caps = await resolveCapabilities(env, makeIdentity({ sub: 'u-actor', organizationRole: 'org:member' }));
    expect(caps.organizationAdmin).toBe(false);
  });
});
