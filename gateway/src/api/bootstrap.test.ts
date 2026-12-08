// Tests for GET /api/bootstrap: the landing-page fan-out that collapses
// the serial orgs -> capabilities -> agent chain into a single round
// trip. The handler takes an injected `dispatch` (the same route()
// dispatcher in production), so these tests stub it per pathname —
// no database needed.
//
// Workspace flattening: no project slices and no `suggestedProjectId`.

import { describe, expect, test } from 'bun:test';

import { handleBootstrap } from './bootstrap';
import type { Env, Identity } from '../types';

const env = {} as Env;
const ctx = { organizationId: 'org-1', sub: 'user-1', orgId: 'user:user-1' } as Identity;

function ok(data: unknown): Response {
  return Response.json({ success: true, data });
}

function stubDispatch(routes: Record<string, Response | Error>): (request: Request) => Promise<Response> {
  const calls: string[] = [];
  const dispatch = (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    calls.push(`${url.pathname}${url.search}`);
    const stub = routes[url.pathname];
    if (stub instanceof Error) return Promise.reject(stub);
    if (stub) return Promise.resolve(stub);
    return Promise.resolve(Response.json({ success: false, error: { message: 'not found' } }, { status: 404 }));
  };
  (dispatch as unknown as { calls: string[] }).calls = calls;
  return dispatch;
}

async function readBootstrap(query: string, dispatch: (request: Request) => Promise<Response>) {
  const request = new Request(`https://gateway.local/api/bootstrap${query}`, {
    headers: { Authorization: 'Bearer test-token', 'X-Org-Id': 'org-1' }
  });
  const response = await handleBootstrap(env, ctx, request, new URL(request.url), dispatch);
  return (await response.json()) as {
    success: boolean;
    data: {
      slices: Record<string, { ok: boolean; data?: unknown; error?: string }>;
      resolvedOrgId: string | null;
    };
  };
}

describe('handleBootstrap', () => {
  test('resolves org-level slices and echoes resolvedOrgId', async () => {
    const dispatch = stubDispatch({
      '/api/orgs/mine': ok({ organizations: [{ id: 'org-1' }] }),
      '/api/auth/capabilities': ok({ organizationAdmin: true }),
      '/api/ai-chat/status': ok({ enabled: true }),
      '/api/ai-chat/models': ok([]),
      '/api/ai-chat/threads': ok([]),
      '/api/data-connections': ok([])
    });
    const body = await readBootstrap('', dispatch);
    expect(body.success).toBe(true);
    expect(body.data.resolvedOrgId).toBe('org-1');
    expect(body.data.slices['organizations']).toEqual({ ok: true, data: { organizations: [{ id: 'org-1' }] } });
    expect(body.data.slices['capabilities']).toEqual({ ok: true, data: { organizationAdmin: true } });
    expect(body.data.slices['agentStatus']).toEqual({ ok: true, data: { enabled: true } });
  });

  test('returns org-scoped slices without project keys', async () => {
    const dispatch = stubDispatch({
      '/api/orgs/mine': ok({ organizations: [] }),
      '/api/auth/capabilities': ok({}),
      '/api/ai-chat/status': ok({ enabled: true }),
      '/api/ai-chat/models': ok([]),
      '/api/ai-chat/threads': ok([]),
      '/api/data-connections': ok([])
    });
    const body = await readBootstrap('', dispatch);
    expect(body.success).toBe(true);
    const keys = Object.keys(body.data.slices).sort();
    expect(keys).toEqual([
      'agentModels',
      'agentStatus',
      'agentThreads',
      'capabilities',
      'connections',
      'organizations'
    ]);
    const calls = (dispatch as unknown as { calls: string[] }).calls;
    expect(calls).toContain('/api/ai-chat/threads');
    expect(calls.some((c) => c.includes('projectId'))).toBe(false);
  });

  test('a failing slice does not fail the whole bootstrap', async () => {
    const dispatch = stubDispatch({
      '/api/orgs/mine': ok({ organizations: [] }),
      '/api/auth/capabilities': ok({}),
      '/api/ai-chat/status': Response.json({ success: false, error: { message: 'nope' } }, { status: 400 })
    });
    const body = await readBootstrap('', dispatch);
    expect(body.success).toBe(true);
    expect(body.data.slices['agentStatus']).toEqual({ ok: false, error: 'nope' });
    expect(body.data.slices['organizations']?.ok).toBe(true);
  });

  test('a dispatch throw becomes a slice error, not a 500', async () => {
    const dispatch = stubDispatch({
      '/api/orgs/mine': ok({ organizations: [] }),
      '/api/auth/capabilities': ok({}),
      '/api/ai-chat/status': new Error('db down')
    });
    const body = await readBootstrap('', dispatch);
    expect(body.success).toBe(true);
    expect(body.data.slices['agentStatus']?.ok).toBe(false);
  });

  test('picks the org with the most recent activity when no org header was sent', async () => {
    // Fresh-device landing: no X-Org-Id, several grants, so
    // ctx.organizationId is undefined. Grant order is arbitrary — the
    // console must land where the work is (org-new), not on whichever
    // grant Zitadel listed first (org-empty).
    const seenOrgs: Array<string | null> = [];
    const dispatch = async (request: Request): Promise<Response> => {
      const url = new URL(request.url);
      if (url.pathname === '/api/data-connections' && !url.search) {
        seenOrgs.push(request.headers.get('X-Org-Id'));
      }
      if (url.pathname === '/api/orgs/mine') {
        return ok({ organizations: [{ id: 'org-empty' }, { id: 'org-new' }] });
      }
      return ok({});
    };
    const envWithDb = {
      DB: {
        prepare: (_sql: string) => ({
          bind: (..._args: unknown[]) => ({
            first: async () => ({ orgId: 'org-new' }),
            all: async () => ({ results: [] }),
            run: async () => ({ meta: { changes: 0 } })
          })
        })
      }
    } as unknown as Env;
    const freshCtx = {
      sub: 'user-1',
      orgId: 'user:user-1',
      organizationId: undefined,
      organizations: [
        { id: 'org-empty', role: 'org:member' },
        { id: 'org-new', role: 'org:admin' }
      ],
      platformRole: 'user',
      exp: Math.floor(Date.now() / 1000) + 60
    } as unknown as Identity;
    const request = new Request('https://gateway.local/api/bootstrap', {
      headers: { Authorization: 'Bearer test-token' }
    });
    const response = await handleBootstrap(envWithDb, freshCtx, request, new URL(request.url), dispatch);
    const body = (await response.json()) as {
      success: boolean;
      data: { resolvedOrgId: string | null };
    };
    expect(body.success).toBe(true);
    expect(body.data.resolvedOrgId).toBe('org-new');
    expect(seenOrgs).toContain('org-new');
  });

  test('falls back silently when the recent-activity lookup fails', async () => {
    // env.DB missing entirely (like the other tests in this file that
    // pass `{} as Env`): must not throw, resolvedOrgId stays null and the
    // console keeps its previous first-grant behavior.
    const dispatch = stubDispatch({
      '/api/orgs/mine': ok({ organizations: [{ id: 'org-a' }, { id: 'org-b' }] }),
      '/api/auth/capabilities': ok({})
    });
    const freshCtx = {
      sub: 'user-1',
      orgId: 'user:user-1',
      organizationId: undefined,
      organizations: [
        { id: 'org-a', role: 'org:member' },
        { id: 'org-b', role: 'org:member' }
      ],
      platformRole: 'user',
      exp: Math.floor(Date.now() / 1000) + 60
    } as unknown as Identity;
    const request = new Request('https://gateway.local/api/bootstrap', {
      headers: { Authorization: 'Bearer test-token' }
    });
    const response = await handleBootstrap(env, freshCtx, request, new URL(request.url), dispatch);
    const body = (await response.json()) as {
      success: boolean;
      data: { resolvedOrgId: string | null };
    };
    expect(body.success).toBe(true);
    expect(body.data.resolvedOrgId).toBeNull();
  });

  test('forwards Authorization and X-Org-Id to sub-requests', async () => {
    const seen: Record<string, string | null>[] = [];
    const dispatch = async (request: Request): Promise<Response> => {
      seen.push({ auth: request.headers.get('Authorization'), org: request.headers.get('X-Org-Id') });
      return ok({});
    };
    await readBootstrap('', dispatch);
    expect(seen.length).toBeGreaterThan(0);
    for (const headers of seen) {
      expect(headers.auth).toBe('Bearer test-token');
      expect(headers.org).toBe('org-1');
    }
  });
});
