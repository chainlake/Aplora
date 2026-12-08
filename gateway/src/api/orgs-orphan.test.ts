// Tests for invite -> delete -> re-invite orphan-org self-heal
// (reconcileOrphanPersonalOrg in org-admin.ts, wired into
// ensurePersonalOrgForUser in orgs.ts).
//
// Observed live 2026-10-10: user A accepted an invite, logged into the
// console (personal org auto-provisioned + org:admin granted), was then
// deleted and re-created as user B for the same email. B had zero
// Zitadel grants (authorizations cascade on user deletion) while the
// Postgres organizations row still pointed created_by at deleted A --
// project creation 403'd, and the next /api/orgs/mine would have
// provisioned a duplicate personal org.
//
// Uses bun:sqlite as a D1 stand-in (same harness as org-providers.test.ts)
// plus a URL-routed global fetch mock for the Zitadel calls. The
// `organizations` table is created directly: it lives in
// migrations-pg/0001_init.sql (Postgres), not in migrations/ (D1), so the
// all-files migration loop other tests use would not create it.

import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { handleOrgsMine } from './orgs';
import { reconcileOrphanPersonalOrg } from './org-admin';
import type { Env, Identity } from '../types';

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
    async batch(statements: D1PreparedStatement[]): Promise<unknown[]> {
      const results: unknown[] = [];
      for (const stmt of statements as Array<{ run: () => Promise<unknown> }>) {
        results.push(await stmt.run());
      }
      return results;
    },
    prepare
  } as unknown as D1Database;
}

const ORG_ID = 'org-orphan-1';
const OLD_SUB = 'user-deleted-1';
const NEW_SUB = 'user-new-1';
const EMAIL = 'new@example.com';
const PROJECT_ID = 'proj-chainlake-auth';

let sqlite: Database;
let env: Env;

beforeEach(() => {
  sqlite = new Database(':memory:');
  sqlite.exec(
    'CREATE TABLE organizations (id TEXT PRIMARY KEY, display_name TEXT NOT NULL, created_by TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, is_personal INTEGER NOT NULL DEFAULT 0, personal_email TEXT)'
  );
  sqlite.exec('CREATE TABLE org_provision_claims (user_id TEXT PRIMARY KEY, created_at TEXT NOT NULL)');
  env = {
    DB: buildD1(sqlite),
    AUTH_PROVIDER: 'zitadel',
    ZITADEL_AUTHORITY: 'https://auth.test',
    ZITADEL_SERVICE_ACCOUNT_PAT: 'sa-pat-for-tests',
    ZITADEL_AUTH_PROJECT_ID: PROJECT_ID
  } as unknown as Env;
});

afterEach(() => {
  sqlite.close();
});

function seedOrphanRow(displayName = 'My workspace', createdBy = OLD_SUB, marker: { isPersonal?: number; personalEmail?: string | null } = { isPersonal: 1, personalEmail: EMAIL }) {
  sqlite
    .prepare('INSERT INTO organizations (id, display_name, created_by, created_at, updated_at, is_personal, personal_email) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(ORG_ID, displayName, createdBy, '2026-10-10T00:00:00Z', '2026-10-10T00:00:00Z', marker.isPersonal ?? 0, marker.personalEmail ?? null);
}

function orgRow() {
  return sqlite.prepare('SELECT * FROM organizations WHERE id = ?').get(ORG_ID) as {
    id: string;
    display_name: string;
    created_by: string;
    is_personal: number;
    personal_email: string | null;
  };
}

function zeroGrantIdentity(): Identity {
  return {
    sub: NEW_SUB,
    orgId: `user:${NEW_SUB}`,
    organizationId: undefined,
    organizationRole: undefined,
    organizations: [],
    platformRole: 'user',
    exp: Math.floor(Date.now() / 1000) + 60
  } as unknown as Identity;
}

function authedRequest(): Request {
  return new Request('https://gateway/api/orgs/mine', {
    headers: { Authorization: 'Bearer user-jwt-for-tests' }
  });
}

interface ZitadelMock {
  email?: string;
  creatorAlive?: boolean;
  creatorInconclusive?: boolean;
  members?: unknown[];
  projectGrants?: unknown[];
  calls: string[];
}

async function withZitadelMock(mock: ZitadelMock, fn: () => Promise<void>): Promise<void> {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    if (url.includes('/auth/v1/users/me')) {
      return Response.json({ user: { human: { email: { email: mock.email ?? EMAIL } } } });
    }
    if (url.includes('/v2/users/')) {
      if (mock.creatorInconclusive) return Response.json({ code: 13, message: 'Internal error.' }, { status: 500 });
      if (mock.creatorAlive) return Response.json({ id: OLD_SUB });
      mock.calls.push('GetUserByID');
      return Response.json({ code: 5, message: 'User could not be found (QUERY-Dfbg2).' }, { status: 404 });
    }
    if (url.includes('AuthorizationService/ListAuthorizations')) {
      return Response.json({ authorizations: mock.members ?? [] });
    }
    if (url.includes('ProjectService/ListProjectGrants')) {
      return Response.json({ projectGrants: mock.projectGrants ?? [] });
    }
    if (url.includes('AuthorizationService/CreateAuthorization')) {
      mock.calls.push('CreateAuthorization');
      return Response.json({ id: 'authz-new-1', creationDate: '2026-10-10T00:00:00Z' });
    }
    if (url.includes('ProjectService/CreateProjectGrant')) {
      mock.calls.push('CreateProjectGrant');
      return Response.json({ id: 'grant-new-1', creationDate: '2026-10-10T00:00:00Z' });
    }
    if (url.includes('/v2/organizations')) {
      mock.calls.push('CreateOrganization');
      return Response.json({ organizationId: 'org-brand-new' });
    }
    throw new Error(`unexpected Zitadel call in test: ${url}`);
  }) as typeof fetch;
  try {
    await fn();
  } finally {
    globalThis.fetch = original;
  }
}

function activeProjectGrant() {
  return [{ grantedOrganizationId: ORG_ID, state: 'PROJECT_GRANT_STATE_ACTIVE' }];
}

describe('reconcileOrphanPersonalOrg', () => {
  test('adopts the orphan org end-to-end via handleOrgsMine and repoints created_by', async () => {
    seedOrphanRow();
    const mock: ZitadelMock = { members: [], projectGrants: activeProjectGrant(), calls: [] };
    await withZitadelMock(mock, async () => {
      const res = await handleOrgsMine(env, zeroGrantIdentity(), authedRequest());
      expect(res.status).toBe(200);
      const payload = (await res.json()) as { success: boolean; data: { organizations: Array<{ id: string; role: string }> } };
      expect(payload.success).toBe(true);
      expect(payload.data.organizations).toHaveLength(1);
      expect(payload.data.organizations[0].id).toBe(ORG_ID);
      expect(payload.data.organizations[0].role).toBe('org:admin');
    });
    expect(mock.calls).toContain('CreateAuthorization');
    expect(mock.calls).not.toContain('CreateOrganization');
    expect(orgRow().created_by).toBe(NEW_SUB);
    // Adoption stamps the R1 identity marker for future lookups.
    expect(orgRow().is_personal).toBe(1);
    expect(orgRow().personal_email).toBe(EMAIL);
  });

  test('adopts by R1 marker when the display name is the shared "My workspace"', async () => {
    // Post-Batch-1 personal workspaces all share the display name, so the
    // legacy name match cannot identify them -- the marker must.
    seedOrphanRow('My workspace', OLD_SUB, { isPersonal: 1, personalEmail: EMAIL });
    const mock: ZitadelMock = { members: [], projectGrants: activeProjectGrant(), calls: [] };
    await withZitadelMock(mock, async () => {
      const adopted = await reconcileOrphanPersonalOrg(env, NEW_SUB, EMAIL);
      expect(adopted).not.toBeNull();
      expect(adopted?.id).toBe(ORG_ID);
    });
    expect(mock.calls).toContain('CreateAuthorization');
    expect(orgRow().created_by).toBe(NEW_SUB);
  });

  test('does not adopt another user’s "My workspace" (marker is per-email)', async () => {
    // Same shared display name, but the marker belongs to someone else:
    // identity match fails AND the legacy name match fails (name is not
    // `{email}'s Org`), so no adoption.
    seedOrphanRow('My workspace', OLD_SUB, { isPersonal: 1, personalEmail: 'stranger@example.com' });
    const mock: ZitadelMock = { members: [], projectGrants: activeProjectGrant(), calls: [] };
    await withZitadelMock(mock, async () => {
      const adopted = await reconcileOrphanPersonalOrg(env, NEW_SUB, EMAIL);
      expect(adopted).toBeNull();
    });
    expect(mock.calls).not.toContain('CreateAuthorization');
    expect(orgRow().created_by).toBe(OLD_SUB);
  });

  test('skips adoption when the recorded creator still exists', async () => {
    seedOrphanRow();
    const mock: ZitadelMock = { creatorAlive: true, members: [], projectGrants: activeProjectGrant(), calls: [] };
    await withZitadelMock(mock, async () => {
      const adopted = await reconcileOrphanPersonalOrg(env, NEW_SUB, EMAIL);
      expect(adopted).toBeNull();
    });
    expect(mock.calls).not.toContain('CreateAuthorization');
    expect(orgRow().created_by).toBe(OLD_SUB);
  });

  test('skips adoption when the org still has other members', async () => {
    seedOrphanRow();
    const mock: ZitadelMock = {
      members: [
        {
          id: 'authz-other',
          organization: { id: ORG_ID },
          project: { id: PROJECT_ID },
          user: { id: 'user-teammate' },
          roles: [{ key: 'org:member' }],
          state: 'STATE_ACTIVE'
        }
      ],
      projectGrants: activeProjectGrant(),
      calls: []
    };
    await withZitadelMock(mock, async () => {
      const adopted = await reconcileOrphanPersonalOrg(env, NEW_SUB, EMAIL);
      expect(adopted).toBeNull();
    });
    expect(mock.calls).not.toContain('CreateAuthorization');
    expect(orgRow().created_by).toBe(OLD_SUB);
  });

  test('skips adoption when the creator lookup is inconclusive (fail closed)', async () => {
    seedOrphanRow();
    const mock: ZitadelMock = { creatorInconclusive: true, members: [], projectGrants: activeProjectGrant(), calls: [] };
    await withZitadelMock(mock, async () => {
      const adopted = await reconcileOrphanPersonalOrg(env, NEW_SUB, EMAIL);
      expect(adopted).toBeNull();
    });
    expect(mock.calls).not.toContain('CreateAuthorization');
    expect(orgRow().created_by).toBe(OLD_SUB);
  });

  test('repairs a missing project grant before adopting', async () => {
    seedOrphanRow();
    const mock: ZitadelMock = { members: [], projectGrants: [], calls: [] };
    await withZitadelMock(mock, async () => {
      const adopted = await reconcileOrphanPersonalOrg(env, NEW_SUB, EMAIL);
      expect(adopted).not.toBeNull();
      expect(adopted?.id).toBe(ORG_ID);
      expect(adopted?.role).toBe('org:admin');
    });
    expect(mock.calls).toContain('CreateProjectGrant');
    expect(mock.calls).toContain('CreateAuthorization');
    expect(orgRow().created_by).toBe(NEW_SUB);
  });

  test('returns null when no candidate row exists', async () => {
    const mock: ZitadelMock = { members: [], projectGrants: activeProjectGrant(), calls: [] };
    await withZitadelMock(mock, async () => {
      const adopted = await reconcileOrphanPersonalOrg(env, NEW_SUB, EMAIL);
      expect(adopted).toBeNull();
    });
    expect(mock.calls).not.toContain('CreateAuthorization');
  });
});
