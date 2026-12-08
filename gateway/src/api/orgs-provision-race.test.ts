// Regression tests for the concurrent-provisioning race in
// ensurePersonalOrgForUser (orgs.ts), observed live 2026-10-10: two
// concurrent GET /api/orgs/mine from one brand-new user both passed the
// created_by guard within ~100ms and each provisioned a personal org
// (two orgs, two org:admin grants, one confused user).
//
// Provisioning is serialized per user through org_provision_claims
// (migrations-pg/0001_init.sql): first INSERT wins, losers poll for the
// winner's row. These tests reproduce the race with a gated mock and
// prove a single org comes out of it.

import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { handleOrgsMine } from './orgs';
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

const SUB = 'user-race-1';
const EMAIL = 'race@example.com';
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

function zeroGrantIdentity(): Identity {
  return {
    sub: SUB,
    orgId: `user:${SUB}`,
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

interface RaceMock {
  calls: string[];
  gateCreate?: boolean;
  releaseGate?: () => void;
}

async function withRaceMock(mock: RaceMock, fn: () => Promise<void>): Promise<void> {
  const original = globalThis.fetch;
  let gate: Promise<void> | null = null;
  if (mock.gateCreate) {
    gate = new Promise<void>((resolve) => {
      mock.releaseGate = resolve;
    });
  }
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/auth/v1/users/me')) {
      return Response.json({ user: { human: { email: { email: EMAIL } } } });
    }
    if (url.includes('AuthorizationService/ListAuthorizations')) {
      return Response.json({ authorizations: [] });
    }
    if (url.includes('ProjectService/CreateProjectGrant')) {
      mock.calls.push('CreateProjectGrant');
      return Response.json({ id: 'grant-1', creationDate: '2026-10-10T00:00:00Z' });
    }
    if (url.includes('AuthorizationService/CreateAuthorization')) {
      mock.calls.push('CreateAuthorization');
      return Response.json({ id: 'authz-1', creationDate: '2026-10-10T00:00:00Z' });
    }
    if (url.endsWith('/v2/organizations') && init?.method === 'POST') {
      mock.calls.push('CreateOrganization');
      if (gate) await gate;
      return Response.json({ organizationId: '394440577334119999' });
    }
    if (url.includes('/v2/organizations/')) {
      return Response.json({});
    }
    throw new Error(`unexpected Zitadel call in test: ${url}`);
  }) as typeof fetch;
  try {
    await fn();
  } finally {
    globalThis.fetch = original;
  }
}

function orgRowsForSub() {
  return sqlite.prepare('SELECT * FROM organizations WHERE created_by = ?').all(SUB) as Array<{ id: string }>;
}

function claimRows() {
  return sqlite.prepare('SELECT * FROM org_provision_claims').all() as unknown[];
}

describe('personal-org provisioning race', () => {
  test('two concurrent first-logins yield exactly one org, both callers get it', async () => {
    const mock: RaceMock = { calls: [], gateCreate: true };
    await withRaceMock(mock, async () => {
      const inFlight = Promise.all([
        handleOrgsMine(env, zeroGrantIdentity(), authedRequest()),
        handleOrgsMine(env, zeroGrantIdentity(), authedRequest())
      ]);
      // Let both requests reach the claim/create stage, then let the
      // winner through. The loser must observe the winner's row in its
      // poll loop instead of creating a second org.
      await new Promise((resolve) => setTimeout(resolve, 300));
      mock.releaseGate?.();
      const [resA, resB] = await inFlight;
      expect(resA.status).toBe(200);
      expect(resB.status).toBe(200);
      const bodyA = (await resA.json()) as { data: { organizations: Array<{ id: string }> } };
      const bodyB = (await resB.json()) as { data: { organizations: Array<{ id: string }> } };
      expect(bodyA.data.organizations).toHaveLength(1);
      expect(bodyB.data.organizations).toHaveLength(1);
      expect(bodyA.data.organizations[0].id).toBe('394440577334119999');
      expect(bodyB.data.organizations[0].id).toBe('394440577334119999');
    });
    expect(mock.calls.filter((c) => c === 'CreateOrganization')).toHaveLength(1);
    expect(orgRowsForSub()).toHaveLength(1);
    expect(claimRows()).toHaveLength(0);
  });

  test('a stale claim (crashed holder) is reclaimed instead of blocking forever', async () => {
    sqlite
      .prepare('INSERT INTO org_provision_claims (user_id, created_at) VALUES (?, ?)')
      .run(SUB, new Date(Date.now() - 3600_000).toISOString());
    const mock: RaceMock = { calls: [] };
    await withRaceMock(mock, async () => {
      const res = await handleOrgsMine(env, zeroGrantIdentity(), authedRequest());
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: { organizations: Array<{ id: string }> } };
      expect(body.data.organizations).toHaveLength(1);
      expect(body.data.organizations[0].id).toBe('394440577334119999');
    });
    expect(mock.calls).toContain('CreateOrganization');
    expect(orgRowsForSub()).toHaveLength(1);
    expect(claimRows()).toHaveLength(0);
  });
});
