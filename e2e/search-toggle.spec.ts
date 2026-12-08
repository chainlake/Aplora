import { test, expect, type Page } from '@playwright/test';

// Regression test: the rail search button and the account popup's
// command-menu row must open the kbar palette on click. Ctrl+K kept
// working through kbar's own shortcut, but clicks go through
// requestKBarOpen, which previously had no consumer after the lazy
// provider mounted — the click silently did nothing.
const AUTHORITY = 'https://auth.example.com';
const CLIENT_ID = 'test-client-1';
const USER_KEY = `oidc.user:${AUTHORITY}:${CLIENT_ID}`;

async function stubApp(page: Page) {
  await page.addInitScript(
    ({ userKey }: { userKey: string }) => {
      window.localStorage.setItem('chainlake.primary-nav-state', 'expanded');
      window.localStorage.setItem(
        userKey,
        JSON.stringify({
          id_token: 'stub-id',
          session_state: null,
          access_token: 'stub-at',
          refresh_token: 'stub-rt',
          token_type: 'Bearer',
          scope: 'openid profile email offline_access',
          profile: { sub: 'u-test', name: 'Tester', email: 't@x.io' },
          expires_at: Math.floor(Date.now() / 1000) + 3600
        })
      );
      const ORGS = [
        {
          id: 'org-bsc',
          name: 'BSC',
          role: 'org:admin',
          createdAt: '2026-10-10T02:55:05Z',
          updatedAt: '2026-10-15T10:00:00Z'
        }
      ];
      const json = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), {
          status,
          headers: { 'Content-Type': 'application/json' }
        });
      const realFetch = window.fetch.bind(window);
      window.fetch = ((input: any, init?: any) => {
        const url = typeof input === 'string' ? input : input.url;
        const method = init?.method ?? 'GET';
        if (url.includes('/.well-known/openid-configuration')) {
          return Promise.resolve(
            json({
              issuer: 'https://auth.example.com',
              authorization_endpoint: 'https://auth.example.com/oauth/v2/authorize',
              token_endpoint: 'https://auth.example.com/oauth/v2/token',
              userinfo_endpoint: 'https://auth.example.com/userinfo',
              jwks_uri: 'https://auth.example.com/keys'
            })
          );
        }
        if (url.includes('/userinfo')) {
          return Promise.resolve(json({ sub: 'u-test', name: 'Tester', email: 't@x.io' }));
        }
        if (url.includes('/api/public/auth-config')) {
          return Promise.resolve(
            json({
              success: true,
              data: {
                provider: 'zitadel',
                authority: 'https://auth.example.com',
                clientId: 'test-client-1'
              }
            })
          );
        }
        if (url.includes('/api/public/zitadel-config')) {
          return Promise.resolve(
            json({
              success: true,
              data: { authority: 'https://auth.example.com', clientId: 'test-client-1' }
            })
          );
        }
        if (url.includes('/api/orgs/mine')) {
          return Promise.resolve(json({ success: true, data: { organizations: ORGS } }));
        }
        if (url.includes('/api/bootstrap')) {
          return Promise.resolve(
            json({
              success: true,
              data: {
                slices: {
                  organizations: { ok: true, data: { organizations: ORGS } },
                  projects: { ok: true, data: [] },
                  capabilities: { ok: true, data: {} }
                },
                resolvedOrgId: 'org-bsc',
                suggestedProjectId: null
              }
            })
          );
        }
        if (url.includes('/api/projects') && method === 'GET' && !url.includes('?')) {
          return Promise.resolve(json({ success: true, data: [] }));
        }
        if (url.includes('/api/auth/capabilities')) {
          return Promise.resolve(
            json({
              success: true,
              data: { organizationAdmin: true, platformAdmin: false, projectAdmin: true }
            })
          );
        }
        if (url.includes('/api/') || url.includes('auth.example.com')) {
          return Promise.resolve(json({ success: false, error: { message: 'stubbed' } }, 404));
        }
        return realFetch(input, init);
      }) as typeof fetch;
    },
    { userKey: USER_KEY }
  );
}

test('rail search button opens kbar on click', async ({ page }) => {
  // Expanded rail exists only on desktop (>=1024px): tablet forces the
  // icon rail (search hidden, Ctrl+K + popup remain) and phone uses the
  // bottom nav + More sheet.
  const width = page.viewportSize()?.width ?? 1280;
  test.skip(width < 1024, 'desktop-only rail search button');
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await stubApp(page);
  await page.goto('http://localhost:5173/w/org-bsc/data-sources', { waitUntil: 'domcontentloaded' });
  // Rail search (top row of the PrimaryRail, next to the brand wordmark).
  const search = page.getByRole('button', { name: 'Search · Ctrl+K' });
  await expect(search).toBeVisible({ timeout: 15000 });
  // Let background idle work settle so the focus assertion below measures
  // only the kbar open.
  await page.waitForTimeout(7000);
  await search.click({ timeout: 10000 });
  const kbarInput = page.locator('input[placeholder="Type a command or search…"]');
  await expect(kbarInput).toBeVisible({ timeout: 10000 });
  await expect(kbarInput).toBeFocused({ timeout: 10000 });
  expect(errors).toEqual([]);
});

test('phone More sheet search opens kbar', async ({ page }) => {
  const width = page.viewportSize()?.width ?? 1280;
  test.skip(width >= 768, 'phone-only More sheet');
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await stubApp(page);
  await page.goto('http://localhost:5173/w/org-bsc/data-sources', { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: 'Data Sources' })).toBeVisible({
    timeout: 15000
  });
  await page.getByRole('button', { name: 'More' }).click();
  // Sheet buttons can detach under CPU contention (trace/video encoding on
  // small runners): re-resolve + dispatch until it lands instead of a
  // single stability-checked click.
  const cmd = page.getByRole('button', { name: 'Open command menu' });
  await expect(cmd).toBeVisible({ timeout: 10000 });
  await expect
    .poll(
      async () => {
        try {
          await cmd.dispatchEvent('click');
          return true;
        } catch {
          return false;
        }
      },
      { timeout: 15000 }
    )
    .toBe(true);
  const kbarInput = page.locator('input[placeholder="Type a command or search…"]');
  await expect(kbarInput).toBeVisible({ timeout: 10000 });
  await expect(kbarInput).toBeFocused({ timeout: 10000 });
  expect(errors).toEqual([]);
});

test('organizations area rail search opens kbar on click', async ({ page }) => {
  // The rail (with global search) renders on every page now, including the
  // organizations area — the account popup no longer carries a command-menu
  // row.
  const width = page.viewportSize()?.width ?? 1280;
  test.skip(width < 1024, 'desktop-only rail search button');
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await stubApp(page);
  await page.goto('http://localhost:5173/organizations', { waitUntil: 'domcontentloaded' });
  await page.waitForURL(/\/organizations$/, { timeout: 20000 });
  await page.getByRole('button', { name: 'Search · Ctrl+K' }).click({ timeout: 10000 });
  const kbarInput = page.locator('input[placeholder="Type a command or search…"]');
  await expect(kbarInput).toBeVisible({ timeout: 10000 });
  await expect(kbarInput).toBeFocused({ timeout: 10000 });
  expect(errors).toEqual([]);
});
