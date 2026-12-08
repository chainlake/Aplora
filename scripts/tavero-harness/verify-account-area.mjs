/**
 * Visual verification for the two-line account area: identity stack +
 * right-side subscription action, short/long names, free/pro/team,
 * admin/member, light/dark, 1280/768.
 */
import { chromium } from 'playwright';
import fs from 'node:fs';

const OUT = 'docs/ui-ux-audit/screenshots/account-area';
fs.mkdirSync(OUT, { recursive: true });

const ORGS = [
  { id: 'org-bsc', name: 'BSC', role: 'org:admin', createdAt: '2026-10-10T02:55:05Z' },
  { id: 'org-atlas', name: 'Atlas', role: 'org:member', createdAt: '2026-09-01T00:00:00Z' }
];

async function stub(page, { name, plan, orgId, role }) {
  await page.addInitScript(
    ({ userKey, orgs, displayName, planTier, activeOrg }) => {
      window.localStorage.setItem('chainlake.primary-nav-state', 'expanded');
      window.localStorage.setItem('chainlake.active-org-id', activeOrg);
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
        if (url.includes('/.well-known/openid-configuration')) {
          return Promise.resolve(json({ issuer: 'https://auth.example.com' }));
        }
        if (url.includes('/api/public/auth-config')) {
          return Promise.resolve(json({ success: true,
            data: { provider: 'zitadel', authority: 'https://auth.example.com', clientId: 'test-client-1' } }));
        }
        if (url.includes('/userinfo')) {
          return Promise.resolve(json({ sub: 'u', name: 'stub', email: 't@x.io' }));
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
        if (url.includes('/api/profile') && method === 'GET') {
          return Promise.resolve(json({ success: true, data: { displayName, email: 't@x.io' } }));
        }
        if (url.includes('/api/orgs/org-bsc/plan') || url.includes('/api/orgs/org-atlas/plan')) {
          return Promise.resolve(json({ success: true, data: { plan: planTier } }));
        }
        if (url.includes('/api/notifications/unread-count')) {
          return Promise.resolve(json({ success: true, data: { count: 0 } }));
        }
        if (url.includes('/api/auth/capabilities')) {
          return Promise.resolve(json({ success: true,
            data: { organizationAdmin: role === 'admin', platformAdmin: false, projectAdmin: true } }));
        }
        if (url.includes('/api/') || url.includes('auth.example.com')) {
          return Promise.resolve(json({ success: false, data: null }, 200));
        }
        return realFetch(input, init);
      });
    },
    { userKey: 'oidc.user:https://auth.example.com:test-client-1', orgs: ORGS, displayName: name, planTier: plan, activeOrg: orgId }
  );
}

const browser = await chromium.launch();
const results = [];
const scenarios = [
  ['free-admin', 'Jo', 'free', 'org-bsc', 'admin'],
  ['free-long', 'Alexandria Montgomery-Worthington III', 'free', 'org-bsc', 'admin'],
  ['pro-admin', 'Jo', 'pro', 'org-bsc', 'admin'],
  ['team-member', 'Jo', 'team', 'org-atlas', 'member']
];
for (const width of [1280, 768]) {
  for (const theme of ['light', 'dark']) {
    const context = await browser.newContext({ viewport: { width, height: 800 } });
    if (theme === 'dark') {
      await context.addInitScript(() => {
        try { localStorage.setItem('theme', 'dark'); } catch {}
      });
    }
    for (const [label, name, plan, orgId, role] of scenarios) {
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message.slice(0, 120)));
      await stub(page, { name, plan, orgId, role });
      await page.goto(`http://localhost:5173/w/${orgId}/data-sources`, { waitUntil: 'domcontentloaded' });
      await page.getByRole('heading', { name: 'Data Sources' }).waitFor({ timeout: 15000 });
      if (theme === 'dark') {
        await page.evaluate(() => document.documentElement.classList.add('dark'));
        await page.waitForTimeout(400);
      }
      const row = page.locator('nav[aria-label="Primary navigation"] > div').last();
      const m = await row.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return { w: Math.round(r.width), h: Math.round(r.height), ow: el.scrollWidth > el.clientWidth + 1 };
      });
      results.push({ width, theme, label, ...m, errors: errors.slice(0, 3) });
      await row.screenshot({ path: `${OUT}/area-${label}-${width}-${theme}.png` });
      await page.close();
    }
    await context.close();
  }
}
console.log(JSON.stringify(results, null, 1));
await browser.close();
