import { beforeAll, describe, expect, test } from 'bun:test';
import { LogtoIdentityProvider } from './logto-provider';
import { IdentityError, mapWorkspaceRole } from './types';
import type { Env } from '../types';

const ENDPOINT = 'http://logto.test';
const ISSUER = `${ENDPOINT}/oidc`;
const RESOURCE = 'https://api.example.com';

function base64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function encodeJson(value: unknown): string {
  return base64Url(new TextEncoder().encode(JSON.stringify(value)));
}

async function makeToken(
  privateKey: CryptoKey,
  kid: string,
  claims: Record<string, unknown>
): Promise<string> {
  const header = encodeJson({ alg: 'RS256', typ: 'JWT', kid });
  const payload = encodeJson(claims);
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    privateKey,
    new TextEncoder().encode(`${header}.${payload}`)
  );
  return `${header}.${payload}.${base64Url(new Uint8Array(signature))}`;
}

function env(overrides: Partial<Env> = {}): Env {
  return {
    LOGTO_ENDPOINT: ENDPOINT,
    LOGTO_ISSUER: ISSUER,
    LOGTO_API_RESOURCE: RESOURCE,
    ...overrides
  } as Env;
}

let privateKey: CryptoKey;
let jwk: JsonWebKey;

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify']
  );
  privateKey = pair.privateKey;
  jwk = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as JsonWebKey;
  jwk.kid = 'test-key';
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    if (url === `${ISSUER}/.well-known/openid-configuration`) {
      return Response.json({ issuer: ISSUER, jwks_uri: `${ISSUER}/jwks` });
    }
    if (url === `${ISSUER}/jwks`) {
      return Response.json({ keys: [jwk] });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
});



describe('Logto identity provider', () => {
  test('verifies a Logto JWT and maps organizations/roles to Identity', async () => {
    const token = await makeToken(privateKey, 'test-key', {
      iss: ISSUER,
      sub: 'user-1',
      aud: RESOURCE,
      exp: Math.floor(Date.now() / 1000) + 3600,
      client_id: 'console-app',
      organizations: [
        { id: 'org-1', name: 'Acme', roles: ['org_admin'] },
        { id: 'org-2', name: 'Beta', roles: ['org_member'] }
      ],
      platform_admin: true
    });
    const identity = await new LogtoIdentityProvider().resolveIdentity(
      env(),
      new Request('https://gateway/api/orgs/mine', {
        headers: { Authorization: `Bearer ${token}`, 'X-Org-Id': 'org-1' }
      })
    );
    expect(identity.sub).toBe('user-1');
    expect(identity.orgId).toBe('user:user-1');
    expect(identity.organizationId).toBe('org-1');
    expect(identity.organizationRole).toBe('org:admin');
    expect(identity.organizations).toEqual([
      { id: 'org-1', name: 'Acme', role: 'org:admin' },
      { id: 'org-2', name: 'Beta', role: 'org:member' }
    ]);
    expect(identity.platformRole).toBe('platform_admin');
  });

  test('prefers the chainlake_organizations custom claim', async () => {
    const token = await makeToken(privateKey, 'test-key', {
      iss: ISSUER,
      sub: 'user-1',
      aud: RESOURCE,
      exp: Math.floor(Date.now() / 1000) + 3600,
      organizations: [{ id: 'org-raw', name: 'Raw', roles: ['org_member'] }],
      chainlake_organizations: [
        { id: 'org-1', name: 'Chainlake', roles: ['org_admin'] }
      ],
      platform_admin: true
    });
    const identity = await new LogtoIdentityProvider().resolveIdentity(
      env(),
      new Request('https://gateway/api/orgs/mine', {
        headers: { Authorization: `Bearer ${token}`, 'X-Org-Id': 'org-1' }
      })
    );
    expect(identity.organizations).toEqual([{ id: 'org-1', name: 'Chainlake', role: 'org:admin' }]);
    expect(identity.platformRole).toBe('platform_admin');
  });

  test('rejects a token with the wrong audience', async () => {
    const token = await makeToken(privateKey, 'test-key', {
      iss: ISSUER,
      sub: 'user-1',
      aud: 'https://other-api.example',
      exp: Math.floor(Date.now() / 1000) + 3600
    });
    await expect(
      new LogtoIdentityProvider().resolveIdentity(
        env(),
        new Request('https://gateway/api/orgs/mine', { headers: { Authorization: `Bearer ${token}` } })
      )
    ).rejects.toBeInstanceOf(IdentityError);
  });

  test('rejects an expired token', async () => {
    const token = await makeToken(privateKey, 'test-key', {
      iss: ISSUER,
      sub: 'user-1',
      aud: RESOURCE,
      exp: Math.floor(Date.now() / 1000) - 1
    });
    await expect(
      new LogtoIdentityProvider().resolveIdentity(
        env(),
        new Request('https://gateway/api/orgs/mine', { headers: { Authorization: `Bearer ${token}` } })
      )
    ).rejects.toBeInstanceOf(IdentityError);
  });

  test('maps provider role names to domain roles', () => {
    expect(mapWorkspaceRole('org_admin')).toBe('admin');
    expect(mapWorkspaceRole('org:admin')).toBe('admin');
    expect(mapWorkspaceRole('org_member')).toBe('member');
    expect(mapWorkspaceRole('viewer')).toBe('viewer');
    expect(mapWorkspaceRole('anything-else')).toBe('member');
  });
});

describe('Logto organization customData (billing mirror)', () => {
  const mgmtEnv = () =>
    env({
      LOGTO_MANAGEMENT_CLIENT_ID: 'customdata-test-client',
      LOGTO_MANAGEMENT_CLIENT_SECRET: 'customdata-test-secret',
      LOGTO_INTERNAL_URL: ENDPOINT
    });

  test('reads and merges customData without clobbering other keys', async () => {
    const calls: Array<{ method?: string; url: string; body?: unknown }> = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: { method?: string; body?: string }) => {
      const url = String(input);
      const rawBody = typeof init?.body === 'string' ? init.body : undefined;
      calls.push({
        method: init?.method ?? 'GET',
        url,
        body: rawBody && rawBody.startsWith('{') ? JSON.parse(rawBody) : rawBody
      });
      if (url.endsWith('/oidc/token')) return Response.json({ access_token: 'customdata-token', expires_in: 3600 });
      if (url.includes('/api/organizations/org-1') && (!init?.method || init.method === 'GET')) {
        return Response.json({ id: 'org-1', customData: { plan: 'free', theme: 'dark' } });
      }
      if (url.includes('/api/organizations/org-1') && init?.method === 'PATCH') {
        return Response.json({ id: 'org-1' });
      }
      throw new Error(`unexpected fetch: ${init?.method ?? 'GET'} ${url}`);
    }) as typeof globalThis.fetch;
    try {
      const provider = new LogtoIdentityProvider();
      const current = await provider.getWorkspaceCustomData(mgmtEnv(), 'org-1');
      expect(current).toMatchObject({ plan: 'free', theme: 'dark' });
      await provider.setWorkspaceCustomData(mgmtEnv(), 'org-1', { ...current, plan: 'pro' });
      const patch = calls.find((call) => call.method === 'PATCH');
      expect(patch?.body).toEqual({ customData: { plan: 'pro', theme: 'dark' } });
    } finally {
      globalThis.fetch = original;
    }
  });
});
