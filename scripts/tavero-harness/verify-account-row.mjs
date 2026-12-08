/**
 * Screenshots: one-row trigger + popup with MotherDuck-style plan badge
 * in the profile header. Short/long names x free/pro x light/dark at 1280.
 */
import { chromium } from 'playwright';
import fs from 'node:fs';

const OUT = 'docs/ui-ux-audit/screenshots/account-area';
fs.mkdirSync(OUT, { recursive: true });

const ORGS = [{ id: 'org-bsc', name: 'BSC', role: 'org:admin' }];

async function stub(page, { name, plan }) {
  await page.addInitScript(
    ({ userKey, orgs, displayName, planTier }) => {
      window.localStorage.setItem('chainlake.primary-nav-state', 'expanded');
      window.localStorage.setItem('chainlake.active-org-id', 'org-bsc');
      window.localStorage.setItem(
        userKey,
        JSON.stringify({
          id_token: 'x', access_token: 'x', refresh_token: 'x', token_type: 'Bearer',
          scope: 'openid profile email', profile: { sub: 'u', name: 'stub', email: 't@x.io' },
          expires_at: Math.floor(Date.now() / 1000) + 3600
        })
      );
      const json = (data, status = 200) =>
        new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
      const realFetch = window.fetch.bind(window);
      window.fetch = ((input, init) => {
        const url = typeof input === 'string' ? input : input.url;
        const method = init?.method ?? 'GET';
        if (url.includes('/.well-known/openid-configuration')) return Promise.resolve(json({ issuer: 'x' }));
        if (url.includes('/api/public/auth-config')) return Promise.resolve(json({ success: true,
          data: { provider: 'zitadel', authority: 'https://auth.example.com', clientId: 'test-client-1' } }));
        if (url.includes('/userinfo')) return Promise.resolve(json({ sub: 'u', name: 'stub', email: 't@x.io' }));
        if (url.includes('/api/orgs/mine')) return Promise.resolve(json({ success: true, data: { organizations: orgs } }));
        if (url.includes('/api/bootstrap')) return Promise.resolve(json({ success: true, data: {
          slices: { organizations: { ok: true, data: { organizations: orgs } },
            projects: { ok: true, data: [] }, capabilities: { ok: true, data: {} } },
          resolvedOrgId: 'org-bsc', suggestedProjectId: null } }));
        if (url.includes('/api/profile') && method === 'GET') return Promise.resolve(json({ success: true, data: { displayName, email: 't@x.io' } }));
        if (url.includes('/api/orgs/org-bsc/plan')) return Promise.resolve(json({ success: true, data: { plan: planTier } }));
        if (url.includes('/api/notifications/unread-count')) return Promise.resolve(json({ success: true, data: { count: 0 } }));
        if (url.includes('/api/auth/capabilities')) return Promise.resolve(json({ success: true,
          data: { organizationAdmin: true, platformAdmin: false, projectAdmin: true } }));
        if (url.includes('/api/') || url.includes('auth.example.com')) return Promise.resolve(json({ success: false, data: null }, 200));
        return realFetch(input, init);
      });
    },
    { userKey: 'oidc.user:https://auth.example.com:test-client-1', orgs: ORGS, displayName: name, planTier: plan }
  );
}

const browser = await chromium.launch();
for (const theme of ['light', 'dark']) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  if (theme === 'dark') {
    await context.addInitScript(() => {
      try { localStorage.setItem('theme', 'dark'); } catch {}
    });
  }
  for (const [label, name, plan] of [
    ['short-free', 'Jo', 'free'],
    ['long-pro', 'Alexandria Montgomery-Worthington III', 'pro']
  ]) {
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message.slice(0, 120)));
    await stub(page, { name, plan });
    await page.goto('http://localhost:5173/w/org-bsc/data-sources', { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: 'Data Sources' }).waitFor({ timeout: 15000 });
    if (theme === 'dark') {
      await page.evaluate(() => document.documentElement.classList.add('dark'));
      await page.waitForTimeout(400);
    }
    // Wait for the mocked profile to win over the OIDC fallback name.
    await page.locator('nav[aria-label="Primary navigation"]').getByText(name).first().waitFor({ timeout: 10000 });
    await page.waitForTimeout(300);
    await page.locator('nav[aria-label="Primary navigation"] > div').last().screenshot({ path: `${OUT}/row-${label}-${theme}.png` });
    await page.getByRole('button', { name: 'Account menu' }).first().click();
    await page.getByRole('menu').waitFor({ timeout: 5000 });
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${OUT}/popup-${label}-${theme}.png` });
    if (errors.length) console.log('ERRORS', label, theme, errors);
    await page.close();
  }
  await context.close();
}
console.log('done');
await browser.close();
