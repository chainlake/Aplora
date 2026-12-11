import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import {
  handleGetOrgBilling,
  handleRequestOrgPlanChange,
  getBillingPeriod,
  checkQuotaExceeded
} from './org-billing';
import type { Env, Identity } from '../types';

const ORG = 'org-bill-1';
const SUB = 'user-bill-1';

type Row = Record<string, unknown>;

function buildEnv(opts: {
  provider: 'zitadel' | 'better-auth';
  db: (sql: string, args: unknown[]) => unknown;
}): Env {
  const fakeDb = {
    prepare: (sql: string) => ({
      bind: (...args: unknown[]) => ({
        first: async () => opts.db(sql, args) as Row | null,
        // Route .all() through the same canned-row callback: return an
        // array from the callback to emulate membership rows.
        all: async () => {
          const rows = opts.db(sql, args);
          return { results: Array.isArray(rows) ? rows : [] };
        },
        run: async () => ({ meta: { changes: 1 } })
      })
    })
  };
  return {
    DB: fakeDb,
    AUTH_PROVIDER: opts.provider,
    ZITADEL_AUTHORITY: 'https://auth.test',
    ZITADEL_AUTH_PROJECT_ID: 'proj-test',
    ZITADEL_SERVICE_ACCOUNT_PAT: 'sa-pat-for-tests'
  } as unknown as Env;
}

function identity(role: 'org:admin' | 'org:member'): Identity {
  return {
    sub: SUB,
    orgId: `user:${SUB}`,
    organizationId: ORG,
    organizations: [{ id: ORG, role }],
    platformRole: 'user',
    exp: Math.floor(Date.now() / 1000) + 60
  } as unknown as Identity;
}

function authedRequest(body?: unknown): Request {
  return new Request('https://gateway/api/orgs/org-bill-1/billing', {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: 'Bearer user-jwt-for-tests' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
}

let originalFetch: typeof globalThis.fetch;
const fetchCalls: string[] = [];

beforeEach(() => {
  fetchCalls.length = 0;
  originalFetch = globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

/** Zitadel metadata search stub: plan=pro, 4 members via authorizations. */
function stubZitadel(plan: string | null, memberCount: number) {
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    fetchCalls.push(url);
    if (url.includes('/oidc/token') || url.includes('/api/logs') || url.includes('/api/users/')) {
      throw new Error(`unexpected IdP call in Zitadel test: ${url}`);
    }
    if (url.includes('metadata/search')) {
      return Response.json({
        metadata:
          plan === null
            ? []
            : [{ key: 'chainlake_plan', value: Buffer.from(plan).toString('base64') }]
      });
    }
    if (url.includes('ListAuthorizations')) {
      return Response.json({
        authorizations: Array.from({ length: memberCount }, (_, i) => ({
          organization: { id: 'org-bill-1' },
          project: { id: 'proj-test' },
          roles: [],
          user: { id: `u${i}` }
        }))
      });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof globalThis.fetch;
}

function baseDb(sql: string): unknown {
  if (sql.includes('agent_model_invocations')) {
    return {
      inputTokens: 600_000,
      outputTokens: 400_000,
      totalTokens: 1_000_000,
      total: 1_000_000,
      invocationCount: 50
    };
  }
  if (sql.includes('FROM queries')) {
    return { queryCount: 900, rowsScanned: 1_000_000 };
  }
  if (sql.includes('FROM agent_uploads')) return { bytes: 512 * 1024 * 1024 };
  if (sql.includes('FROM workspace_dataset_versions')) return { bytes: 256 * 1024 * 1024 };
  if (sql.includes('FROM org_quotas')) return null;
  if (sql.includes('FROM org_plan_requests')) return null;
  if (sql.includes('FROM organizations')) return null;
  return null;
}

describe('handleGetOrgBilling (Zitadel)', () => {
  test('rolls up usage, applies free defaults, flags warning/exceeded', async () => {
    stubZitadel('free', 2);
    const env = buildEnv({ provider: 'zitadel', db: () => baseDb('') as never });
    // Route per-table canned rows by SQL content.
    const db = (sql: string) => {
      if (sql.includes('agent_model_invocations'))
        return {
          inputTokens: 3_600_000,
          outputTokens: 2_400_000,
          totalTokens: 6_000_000,
          total: 6_000_000,
          invocationCount: 50
        };
      if (sql.includes('FROM queries')) return { queryCount: 900, rowsScanned: 1_000_000 };
      if (sql.includes('FROM agent_uploads')) return { bytes: 512 * 1024 * 1024 };
      if (sql.includes('FROM workspace_dataset_versions')) return { bytes: 256 * 1024 * 1024 };
      return null;
    };
    const env2 = buildEnv({ provider: 'zitadel', db });
    const response = await handleGetOrgBilling(env2, identity('org:member'), authedRequest(), ORG);
    expect(response.status).toBe(200);
    const payload = (await response.json()) as { success: boolean; data: Record<string, unknown> };
    const data = payload.data as {
      plan: string;
      usage: Record<string, number>;
      quotas: Record<string, number>;
      status: Record<string, string>;
    };
    expect(data.plan).toBe('free');
    expect(data.usage.tokens_total).toBe(6_000_000);
    expect(data.usage.queries_run).toBe(900);
    expect(data.usage.storage_bytes).toBe(768 * 1024 * 1024);
    expect(data.usage.seats).toBe(2);
    expect(data.quotas.monthlyTokens).toBe(5_000_000);
    // 6M/5M exceeded, 900/1000 warning, 768MB/1GB ok, 2/3 ok.
    expect(data.status).toMatchObject({
      tokens: 'exceeded',
      queries: 'warning',
      storage: 'ok',
      seats: 'ok'
    });
    void env;
  });

  test('non-members are rejected', async () => {
    stubZitadel('free', 1);
    const env = buildEnv({ provider: 'zitadel', db: () => null });
    const outsider = { ...identity('org:member'), organizations: [] };
    const response = await handleGetOrgBilling(env, outsider as Identity, authedRequest(), ORG);
    expect(response.status).toBe(403);
  });

  test('missing quotas table falls back to plan defaults', async () => {
    stubZitadel('pro', 1);
    const env = buildEnv({
      provider: 'zitadel',
      db: (sql: string) => {
        if (sql.includes('org_quotas')) throw new Error('no such table: org_quotas');
        if (sql.includes('agent_model_invocations'))
          return { inputTokens: 0, outputTokens: 0, totalTokens: 0, total: 0, invocationCount: 0 };
        if (sql.includes('FROM queries')) return { queryCount: 0, rowsScanned: 0 };
        if (sql.includes('FROM agent_uploads') || sql.includes('FROM workspace_dataset_versions'))
          return { bytes: 0 };
        return null;
      }
    });
    const response = await handleGetOrgBilling(env, identity('org:member'), authedRequest(), ORG);
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      success: boolean;
      data: { plan: string; quotas: { monthlyTokens: number } };
    };
    expect(payload.data.plan).toBe('pro');
    expect(payload.data.quotas.monthlyTokens).toBe(100_000_000);
  });
});

describe('handleRequestOrgPlanChange', () => {
  function envWith(plan: string | null, pending: boolean) {
    stubZitadel(plan, 2);
    return buildEnv({
      provider: 'zitadel',
      db: (sql: string) => {
        if (sql.includes('FROM org_plan_requests')) {
          return pending ? { id: 'req-old' } : null;
        }
        if (sql.includes('agent_model_invocations'))
          return { inputTokens: 0, outputTokens: 0, totalTokens: 0, total: 0, invocationCount: 0 };
        if (sql.includes('FROM queries')) return { queryCount: 0, rowsScanned: 0 };
        if (sql.includes('FROM agent_uploads') || sql.includes('FROM workspace_dataset_versions'))
          return { bytes: 0 };
        return null;
      }
    });
  }

  test('admin can request an upgrade, reflected as pending', async () => {
    const env = envWith('free', false);
    const post = await handleRequestOrgPlanChange(
      env,
      identity('org:admin'),
      authedRequest({ target_plan: 'pro' }),
      ORG
    );
    expect(post.status).toBe(200);
    const created = (await post.json()) as {
      success: boolean;
      data: { status: string; target_plan: string };
    };
    expect(created.data).toMatchObject({ status: 'pending', target_plan: 'pro' });
  });

  test('members cannot request, invalid and duplicate requests fail', async () => {
    const env = envWith('free', false);
    const member = await handleRequestOrgPlanChange(
      env,
      identity('org:member'),
      authedRequest({ target_plan: 'pro' }),
      ORG
    );
    expect(member.status).toBe(403);
    const invalid = await handleRequestOrgPlanChange(
      env,
      identity('org:admin'),
      authedRequest({ target_plan: 'diamond' }),
      ORG
    );
    expect(invalid.status).toBe(400);
    const same = await handleRequestOrgPlanChange(
      env,
      identity('org:admin'),
      authedRequest({ target_plan: 'free' }),
      ORG
    );
    expect(same.status).toBe(400);
    const envDup = envWith('free', true);
    const dup = await handleRequestOrgPlanChange(
      envDup,
      identity('org:admin'),
      authedRequest({ target_plan: 'pro' }),
      ORG
    );
    expect(dup.status).toBe(409);
  });
});

describe('handleGetOrgBilling (better-auth)', () => {
  test('uses gateway plan row, member list and audit-free rollups', async () => {
    // better-auth resolves memberships from the gateway's own tables —
    // no IdP fetch happens; tripwire any unexpected network call.
    globalThis.fetch = (() => {
      throw new Error('unexpected fetch in better-auth billing test');
    }) as typeof globalThis.fetch;
    const env = buildEnv({
      provider: 'better-auth',
      db: (sql: string) => {
        if (sql.includes('FROM organizations')) return { plan: 'team' };
        if (sql.includes('FROM organization_memberships')) {
          return [{}, {}, {}, {}];
        }
        if (sql.includes('agent_model_invocations'))
          return {
            inputTokens: 10,
            outputTokens: 10,
            totalTokens: 20,
            total: 20,
            invocationCount: 2
          };
        if (sql.includes('FROM queries')) return { queryCount: 5, rowsScanned: 100 };
        if (sql.includes('FROM agent_uploads') || sql.includes('workspace_dataset_versions'))
          return { bytes: 0 };
        if (sql.includes('org_quotas'))
          return { monthlyTokens: null, monthlyQueries: null, storageBytes: null, seats: null };
        return null;
      }
    });
    const response = await handleGetOrgBilling(env, identity('org:member'), authedRequest(), ORG);
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      success: boolean;
      data: {
        plan: string;
        usage: { seats: number };
        quotas: { seats: number };
        status: { seats: string };
      };
    };
    expect(payload.data.plan).toBe('team');
    expect(payload.data.usage.seats).toBe(4);
    // Team seats are unlimited (-1): always ok.
    expect(payload.data.quotas.seats).toBe(-1);
    expect(payload.data.status.seats).toBe('ok');
  });
});

describe('getBillingPeriod', () => {
  test('anchors on the org creation day', () => {
    const period = getBillingPeriod(
      '2026-03-12T00:00:00.000Z',
      new Date('2026-11-19T12:00:00.000Z')
    );
    expect(period).toEqual({
      start_iso: '2026-11-12T00:00:00.000Z',
      end_iso: '2026-12-12T00:00:00.000Z',
      source: 'org-cycle'
    });
  });

  test('uses the previous anniversary before the anchor day', () => {
    const period = getBillingPeriod(
      '2026-03-12T00:00:00.000Z',
      new Date('2026-11-05T12:00:00.000Z')
    );
    expect(period.start_iso).toBe('2026-10-12T00:00:00.000Z');
    expect(period.end_iso).toBe('2026-11-12T00:00:00.000Z');
  });

  test('clamps month-end anchors', () => {
    const period = getBillingPeriod(
      '2026-01-31T00:00:00.000Z',
      new Date('2026-02-15T12:00:00.000Z')
    );
    // February has no 31st: cycle runs Jan 31 -> Feb 28.
    expect(period.start_iso).toBe('2026-01-31T00:00:00.000Z');
    expect(period.end_iso).toBe('2026-02-28T00:00:00.000Z');
  });

  test('falls back to natural month without a creation date', () => {
    const period = getBillingPeriod(null, new Date('2026-11-19T12:00:00.000Z'));
    expect(period).toEqual({
      start_iso: '2026-11-01T00:00:00.000Z',
      end_iso: '2026-12-01T00:00:00.000Z',
      source: 'natural-month'
    });
    expect(getBillingPeriod('not-a-date').source).toBe('natural-month');
  });
});

function quotaEnv(db: (sql: string) => unknown) {
  return buildEnv({ provider: 'better-auth', db });
}

function gatewayOrgDb(
  usage: { tokens: number; queries: number; bytes: number; members: number },
  quotas?: Record<string, number | null>,
  createdAt = '2026-03-12T00:00:00.000Z'
) {
  return (sql: string) => {
    if (sql.includes('FROM organizations')) return { plan: 'pro', created_at: createdAt };
    if (sql.includes('FROM organization_memberships')) return new Array(usage.members).fill({});
    if (sql.includes('FROM org_quotas')) return quotas ?? null;
    if (sql.includes('agent_model_invocations')) {
      return {
        inputTokens: usage.tokens,
        outputTokens: 0,
        totalTokens: usage.tokens,
        total: usage.tokens,
        invocationCount: 1
      };
    }
    if (sql.includes('FROM queries')) return { queryCount: usage.queries, rowsScanned: 0 };
    if (sql.includes('FROM agent_uploads')) return { bytes: usage.bytes };
    if (sql.includes('FROM workspace_dataset_versions')) return { bytes: 0 };
    if (sql.includes('FROM org_plan_requests')) return null;
    return null;
  };
}

describe('checkQuotaExceeded', () => {
  test('allows under quota, blocks at/over quota with enriched 402', async () => {
    const env = quotaEnv(gatewayOrgDb({ tokens: 100, queries: 5, bytes: 10, members: 0 }));
    globalThis.fetch = (() => {
      throw new Error('unexpected fetch in better-auth quota test');
    }) as typeof globalThis.fetch;

    expect(await checkQuotaExceeded(env, ORG, 'tokens')).toBeNull();
    const blocked = await checkQuotaExceeded(
      quotaEnv(gatewayOrgDb({ tokens: 100_000_001, queries: 5, bytes: 10, members: 0 })),
      ORG,
      'tokens'
    );
    expect(blocked?.status).toBe(402);
    const body = (await blocked?.json()) as {
      success: boolean;
      error: { code: string; meter: string; plan: string };
    };
    expect(body.error).toMatchObject({ code: 'quota_exceeded', meter: 'tokens', plan: 'pro' });
  });

  test('amount counts toward the check (upload size)', async () => {
    globalThis.fetch = (() => {
      throw new Error('unexpected fetch in better-auth quota test');
    }) as typeof globalThis.fetch;
    const env = quotaEnv(
      gatewayOrgDb({ tokens: 0, queries: 0, bytes: 50 * 1024 * 1024 * 1024 - 2, members: 0 })
    );
    // 1 byte fits (one byte of headroom left), 2 bytes hit the 50 GiB pro cap.
    expect(await checkQuotaExceeded(env, ORG, 'storage', 1)).toBeNull();
    const blocked = await checkQuotaExceeded(env, ORG, 'storage', 2);
    expect(blocked?.status).toBe(402);
  });

  test('unlimited seats never block; fail-open on DB errors', async () => {
    // better-auth resolves seats from organization_memberships rows below.
    globalThis.fetch = (() => {
      throw new Error('unexpected fetch in better-auth seats test');
    }) as typeof globalThis.fetch;
    // Team seats are unlimited even with 1000 members (memberships come
    // from the gateway DB now — 1000 stub rows).
    const teamEnv = buildEnv({
      provider: 'better-auth',
      db: (sql: string) => {
        if (sql.includes('FROM organizations'))
          return { plan: 'team', created_at: '2026-03-12T00:00:00.000Z' };
        if (sql.includes('FROM organization_memberships'))
          return new Array(1000).fill({ org_id: ORG, role: 'member' });
        if (sql.includes('FROM org_quotas')) return null;
        if (sql.includes('agent_model_invocations'))
          return { inputTokens: 0, outputTokens: 0, totalTokens: 0, total: 0, invocationCount: 0 };
        if (sql.includes('FROM queries')) return { queryCount: 0, rowsScanned: 0 };
        if (sql.includes('FROM agent_uploads') || sql.includes('FROM workspace_dataset_versions'))
          return { bytes: 0 };
        if (sql.includes('FROM org_plan_requests')) return null;
        return null;
      }
    });
    expect(await checkQuotaExceeded(teamEnv, ORG, 'seats', 1)).toBeNull();

    const brokenEnv = quotaEnv(() => {
      throw new Error('D1 is down');
    });
    expect(await checkQuotaExceeded(brokenEnv, ORG, 'tokens')).toBeNull();
  });
});
