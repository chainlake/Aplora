/**
 * Report screenshots: account popup + each submenu flyout, 1280/768 × light/dark.
 * Same stub harness as e2e/account-popup.spec.ts. Output: docs/ui-ux-audit/screenshots/.
 */
import { chromium } from 'playwright';
import fs from 'node:fs';

const OUT = 'docs/ui-ux-audit/screenshots';
fs.mkdirSync(OUT, { recursive: true });

const ORGS = [
  { id: 'org-bsc', name: 'BSC', role: 'org:admin', createdAt: '2026-10-10T02:55:05Z' },
  { id: 'org-atlas', name: 'Atlas', role: 'org:member', createdAt: '2026-09-01T00:00:00Z' }
];
const NOTIFICATIONS = [
  {
    id: 'n-1', type: 'refresh_failed', title: 'Refresh failed: nightly_orders',
    body: 'Dataset refresh', status: 'unread', createdAt: '2026-11-18T05:00:00Z',
    superseded: false, actions: []
  }
];

const browser = await chromium.launch();
for (const width of [1280, 768]) {
  const context = await browser.newContext({ viewport: { width, height: 800 } });
  await context.addInitScript(
    ({ orgs, notifications }) => {
      window.localStorage.setItem('chainlake.primary-nav-state', 'expanded');
      window.localStorage.setItem(
        'oidc.user:https://auth.example.com:test-client-1',
        JSON.stringify({
          id_token: 'stub-id', access_token: 'stub-at', refresh_token: 'stub-rt',
          token_type: 'Bearer', scope: 'openid profile email offline_access',
          profile: { sub: 'u', name: 'Tavero Reviewer', email: 'reviewer@example.com' },
          expires_at: Math.floor(Date.now() / 1000) + 3600
        })
      );
      const json = (data, status = 200) =>
        new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
      const realFetch = window.fetch.bind(window);
      window.fetch = ((input, init) => {
        const url = typeof input === 'string' ? input : input.url;
        const method = init?.method ?? 'GET';
        if (url.includes('/.well-known/openid-configuration')) {
          return Promise.resolve(json({ issuer: 'https://auth.example.com',
            authorization_endpoint: 'https://auth.example.com/oauth/v2/authorize',
            token_endpoint: 'https://auth.example.com/oauth/v2/token',
            userinfo_endpoint: 'https://auth.example.com/userinfo', jwks_uri: 'https://auth.example.com/keys' }));
        }
        if (url.includes('/api/public/auth-config')) {
          return Promise.resolve(json({ success: true,
            data: { provider: 'zitadel', authority: 'https://auth.example.com', clientId: 'test-client-1' } }));
        }
        if (url.includes('/userinfo')) {
          return Promise.resolve(json({ sub: 'u', name: 'Tavero Reviewer', email: 'reviewer@example.com' }));
        }
        if (url.includes('/api/orgs/mine')) {
          return Promise.resolve(json({ success: true, data: { organizations: orgs } }));
        }
        if (url.includes('/api/bootstrap')) {
          return Promise.resolve(json({ success: true, data: {
            slices: {
              organizations: { ok: true, data: { organizations: orgs } },
              projects: { ok: true, data: [] }, capabilities: { ok: true, data: {} }
            }, resolvedOrgId: 'org-bsc', suggestedProjectId: null } }));
        }
        if (url.includes('/api/notifications/unread-count')) {
          return Promise.resolve(json({ success: true, data: { count: 1 } }));
        }
        if (url.includes('/api/notifications') && method === 'GET') {
          return Promise.resolve(json({ success: true, data: { notifications } }));
        }
        if (url.includes('/api/auth/capabilities')) {
          return Promise.resolve(json({ success: true,
            data: { organizationAdmin: true, platformAdmin: false, projectAdmin: true } }));
        }
        if (url.includes('/api/') || url.includes('auth.example.com')) {
          return Promise.resolve(json({ success: false, data: null }, 200));
        }
        return realFetch(input, init);
      });
    },
    { orgs: ORGS, notifications: NOTIFICATIONS }
  );
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message.slice(0, 120)));
  for (const theme of ['light', 'dark']) {
    if (theme === 'dark') {
      await page.emulateMedia({ colorScheme: 'dark' });
    }
    await page.goto('http://localhost:5173/w/org-bsc/data-sources', { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: 'Data Sources' }).waitFor({ timeout: 15000 });
    if (theme === 'dark') {
      // next-themes starts light in a fresh context; flip via the popup itself.
      await page.getByRole('button', { name: 'Account menu' }).first().click();
      await page.getByRole('menuitem', { name: /^Theme/ }).click();
      await page.getByRole('menuitemradio', { name: 'Dark' }).click();
      await page.waitForTimeout(800);
    }
    const snap = async (name, action) => {
      await page.getByRole('button', { name: 'Account menu' }).first().click();
      await page.getByRole('menu').waitFor({ timeout: 5000 });
      if (action) {
        await action();
        await page.waitForTimeout(500);
      }
      await page.screenshot({ path: `${OUT}/popup-${name}-${width}-${theme}.png` });
      await page.keyboard.press('Escape');
      await page.waitForTimeout(300);
      // ensure fully closed before next snap
      for (let i = 0; i < 3; i++) {
        if ((await page.getByRole('menu').count()) === 0) break;
        await page.keyboard.press('Escape');
        await page.waitForTimeout(200);
      }
    };
    await snap('base', null);
    await snap('workspace', () => page.getByRole('menuitem', { name: 'BSC' }).click());
    await snap('theme', () => page.getByRole('menuitem', { name: /^Theme/ }).click());
    await snap('language', () => page.getByRole('menuitem', { name: 'Language' }).click());
    await snap('notifications', () => page.getByRole('menuitem', { name: /^Notifications/ }).click());
  }
  console.log(width, 'errors:', JSON.stringify(errors.slice(0, 5)));
  await context.close();
}
await browser.close();
console.log('done');
