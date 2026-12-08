import type { Page } from '@playwright/test';

/**
 * Zitadel-era e2e auth stub (replaces the removed `@clerk/testing` flow).
 *
 * Seeds an `oidc-client-ts` session directly into localStorage and stubs the
 * three auth-bootstrap fetches (OIDC discovery, userinfo, and the gateway's
 * `/api/public/zitadel-config`) inside the page, so the SPA boots
 * authenticated with zero external auth traffic. All other requests fall
 * through to the real `fetch` — per-spec `page.route(...)` gateway mocks
 * keep working unchanged.
 *
 * Must run before the first navigation of the test (registers via
 * `addInitScript`, which only affects subsequent loads).
 */
export const E2E_AUTHORITY = 'https://auth.example.com';
export const E2E_CLIENT_ID = 'e2e-test-client';

export interface E2EStubUser {
  sub: string;
  name: string;
  email: string;
}

const DEFAULT_USER: E2EStubUser = {
  sub: 'u-e2e-test',
  name: 'E2E Tester',
  email: 'e2e@test.example.com'
};

export async function stubZitadelAuth(page: Page, user: E2EStubUser = DEFAULT_USER): Promise<void> {
  await page.addInitScript(
    ({
      authority,
      clientId,
      profile
    }: {
      authority: string;
      clientId: string;
      profile: E2EStubUser;
    }) => {
      window.localStorage.setItem(
        `oidc.user:${authority}:${clientId}`,
        JSON.stringify({
          id_token: 'e2e-stub-id-token',
          session_state: null,
          access_token: 'e2e-stub-access-token',
          refresh_token: 'e2e-stub-refresh-token',
          token_type: 'Bearer',
          scope: 'openid profile email offline_access',
          profile: { sub: profile.sub, name: profile.name, email: profile.email },
          expires_at: Math.floor(Date.now() / 1000) + 3600
        })
      );
      const json = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), {
          status,
          headers: { 'Content-Type': 'application/json' }
        });
      const realFetch = window.fetch.bind(window);
      window.fetch = ((input: unknown, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : (input as Request).url;
        if (url.includes('/.well-known/openid-configuration')) {
          return Promise.resolve(
            json({
              issuer: authority,
              authorization_endpoint: `${authority}/oauth/v2/authorize`,
              token_endpoint: `${authority}/oauth/v2/token`,
              userinfo_endpoint: `${authority}/userinfo`,
              jwks_uri: `${authority}/keys`
            })
          );
        }
        if (url.includes('/userinfo')) {
          return Promise.resolve(
            json({ sub: profile.sub, name: profile.name, email: profile.email })
          );
        }
        if (url.includes('/api/public/auth-config')) {
          return Promise.resolve(
            json({ success: true, data: { provider: 'zitadel', authority, clientId } })
          );
        }
        // Legacy endpoint name kept for older builds/specs.
        if (url.includes('/api/public/zitadel-config')) {
          return Promise.resolve(json({ success: true, data: { authority, clientId } }));
        }
        return realFetch(input as RequestInfo, init);
      }) as typeof fetch;
    },
    { authority: E2E_AUTHORITY, clientId: E2E_CLIENT_ID, profile: user }
  );
}
