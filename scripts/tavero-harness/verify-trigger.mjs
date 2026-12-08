/**
 * Measures the account trigger row at 200px rail width:
 * container/row/name widths, truncation, overflow, badge + chevron visibility.
 * Scenarios: short/long name × free/pro × light/dark.
 */
import { chromium } from 'playwright';
import fs from 'node:fs';

const OUT = 'docs/ui-ux-audit/screenshots/account-trigger';
fs.mkdirSync(OUT, { recursive: true });

const ORGS = [{ id: 'org-bsc', name: 'BSC', role: 'org:admin' }];

async function stub(page, { name, plan }) {
  await page.addInitScript(
    ({ userKey, orgs, displayName, planTier }) => {
      window.localStorage.setItem('chainlake.primary-nav-state', 'expanded');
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
            slices: { organizations: { ok: true, data: { organizations: orgs } },
              projects: { ok: true, data: [] }, capabilities: { ok: true, data: {} } },
            resolvedOrgId: 'org-bsc', suggestedProjectId: null } }));
        }
        if (url.includes('/api/profile') && (!init || (init.method ?? 'GET') === 'GET')) {
          return Promise.resolve(json({ success: true,
            data: { displayName, email: 'reviewer@example.com' } }));
        }
        if (url.includes('/api/orgs/org-bsc/plan')) {
          return Promise.resolve(json({ success: true, data: { plan: planTier } }));
        }
        if (url.includes('/api/notifications/unread-count')) {
          return Promise.resolve(json({ success: true, data: { count: 0 } }));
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
    { userKey: 'oidc.user:https://auth.example.com:test-client-1', orgs: ORGS, displayName: name, planTier: plan }
  );
}

const browser = await chromium.launch();
const results = [];
for (const theme of ['light', 'dark']) {
  for (const [label, name, plan] of [
    ['short-free', 'Jo', 'free'],
    ['long-free', 'Alexandria Montgomery-Worthington III', 'free'],
    ['long-pro', 'Alexandria Montgomery-Worthington III', 'pro']
  ]) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    if (theme === 'dark') {
      await context.addInitScript(() => {
        try { localStorage.setItem('theme', 'dark'); } catch {}
      });
    }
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
    const trigger = page.getByRole('button', { name: 'Account menu' }).first();
    const m = await trigger.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const nameEl = [...el.querySelectorAll('span')].find((s) =>
        s.className.includes('truncate') && s.textContent && s.textContent.length > 2);
      const nr = nameEl ? nameEl.getBoundingClientRect() : null;
      return {
        triggerW: Math.round(r.width), triggerH: Math.round(r.height),
        scrollW: el.scrollWidth, clientW: el.clientWidth,
        nameW: nr ? Math.round(nr.width) : -1,
        nameScrollW: nameEl ? nameEl.scrollWidth : -1,
        nameText: nameEl ? nameEl.textContent : null,
        truncated: nameEl ? nameEl.scrollWidth > nameEl.clientWidth + 1 : null
      };
    });
    const badgeVisible = await page.locator('button[name="Account menu"] span').last().isVisible().catch(() => null);
    results.push({ theme, label, plan, ...m, errors: errors.slice(0, 3) });
    await page.locator('nav[aria-label="Primary navigation"]').screenshot({ path: `${OUT}/trigger-${label}-${theme}.png` });
    await context.close();
  }
}
console.log(JSON.stringify(results, null, 1));
await browser.close();
