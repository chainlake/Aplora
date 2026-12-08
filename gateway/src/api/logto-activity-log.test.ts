import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { handleLogtoActivityLog } from './logto-routes';
import { handleListMyUserChanges } from './self-service';
import type { Env, Identity } from '../types';

const SUB = 'user-1';

function logtoEnv(): Env {
  return {
    AUTH_PROVIDER: 'logto',
    LOGTO_ENDPOINT: 'https://logto.test',
    LOGTO_MANAGEMENT_CLIENT_ID: 'activity-test-client',
    LOGTO_MANAGEMENT_CLIENT_SECRET: 'activity-test-secret'
  } as unknown as Env;
}

function zitadelEnv(): Env {
  return { ZITADEL_AUTHORITY: 'https://auth.test' } as unknown as Env;
}

function identity(): Identity {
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

let originalFetch: typeof globalThis.fetch;

beforeEach(() => {
  originalFetch = globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

const LOGS_FIXTURE = [
  {
    id: 'evt-1',
    key: 'UpdateApplicationMfa',
    createdAt: '2026-11-10T12:00:00.000Z',
    payload: { userId: SUB, applicationId: 'app-1' }
  },
  {
    id: 'evt-2',
    key: 'DeleteUser',
    createdAt: '2026-11-09T12:00:00.000Z',
    payload: { userId: 'other-user' }
  },
  {
    id: 'evt-3',
    key: 'UpdateUser',
    createdAt: '2026-11-08T12:00:00.000Z',
    payload: { userId: SUB, before: { plan: 'free', seats: 1 }, after: { plan: 'pro', seats: 1 } }
  }
];

const USER_FIXTURE = {
  id: SUB,
  name: 'Test User',
  username: 'mike',
  primaryEmail: 'mike@example.com',
  avatar: 'https://cdn.test/a.png'
};

function stubLogtoFetch() {
  globalThis.fetch = (async (input: unknown, init?: { method?: string }) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.endsWith('/oidc/token') && method === 'POST') {
      return Response.json({ access_token: 'm2m-token-for-tests', expires_in: 3600 });
    }
    if (url.includes('/api/logs')) {
      return Response.json(LOGS_FIXTURE);
    }
    if (url.includes(`/api/users/${SUB}`)) {
      return Response.json(USER_FIXTURE);
    }
    throw new Error(`unexpected fetch in activity test: ${method} ${url}`);
  }) as typeof globalThis.fetch;
}

describe('handleLogtoActivityLog', () => {
  test('returns only the caller events, normalized for the console timeline', async () => {
    stubLogtoFetch();
    const response = await handleLogtoActivityLog(logtoEnv(), identity());
    expect(response.status).toBe(200);
    const payload = (await response.json()) as { success: boolean; data: { events: Array<Record<string, unknown>> } };
    expect(payload.success).toBe(true);
    // evt-2 belongs to another user and must not leak into self-service.
    expect(payload.data.events.map((event) => event.id)).toEqual(['evt-1', 'evt-3']);

    const updated = payload.data.events[0] as Record<string, unknown>;
    expect(updated).toMatchObject({
      id: 'evt-1',
      createdAt: '2026-11-10T12:00:00.000Z',
      key: 'UpdateApplicationMfa',
      action: 'updated',
      actionLabel: 'Updated',
      resourceName: 'Application MFA',
      resourceType: 'Application',
      source: 'Logto',
      resourceId: 'app-1',
      actorId: SUB,
      actorName: 'Test User',
      actorEmail: 'mike@example.com'
    });

    const planChange = payload.data.events[1] as { changes: Array<{ path: string; before: string; after: string }> };
    expect(planChange.changes).toEqual([{ path: 'Plan', before: 'free', after: 'pro' }]);
  });

  test('Logto outage surfaces as a 502, not a leak', async () => {
    globalThis.fetch = (() => Promise.reject(new Error('connection refused'))) as typeof globalThis.fetch;
    const response = await handleLogtoActivityLog(logtoEnv(), identity());
    expect(response.status).toBe(502);
  });
});

describe('handleListMyUserChanges (Zitadel normalized fields)', () => {
  test('adds id/action/resource/summary alongside legacy fields', async () => {
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      if (!url.includes('/changes/_search')) throw new Error(`unexpected fetch: ${url}`);
      return Response.json({
        result: [
          {
            changeDate: '2026-11-10T12:00:00Z',
            eventType: { key: 'user.human.password.changed', localizedMessage: 'Password changed' },
            editorDisplayName: 'Mike',
            editorPreferredLoginName: 'mike@example.com'
          }
        ]
      });
    }) as typeof globalThis.fetch;
    const request = new Request('https://gateway/api/profile/activity', {
      headers: { Authorization: 'Bearer user-jwt-for-tests' }
    });
    const response = await handleListMyUserChanges(zitadelEnv(), identity(), request);
    expect(response.status).toBe(200);
    const payload = (await response.json()) as { success: boolean; data: { events: Array<Record<string, unknown>> } };
    expect(payload.data.events).toHaveLength(1);
    expect(payload.data.events[0]).toMatchObject({
      description: 'Password changed',
      action: 'updated',
      actionLabel: 'Updated',
      resourceName: 'Password',
      source: 'Zitadel',
      summary: 'Password changed',
      actorName: 'Mike'
    });
  });
});
