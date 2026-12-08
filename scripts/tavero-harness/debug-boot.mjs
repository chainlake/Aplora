import { chromium } from 'playwright';

const AUTHORITY = 'http://127.0.0.1:8787';
const CLIENT_ID = 'tavero-client-1';

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
await context.addInitScript(
  ({ authority, clientId }) => {
    window.localStorage.setItem(
      `oidc.user:${authority}:${clientId}`,
      JSON.stringify({
        id_token: 'tavero-stub-id-token',
        session_state: null,
        access_token: 'tavero-stub-access-token',
        refresh_token: 'tavero-stub-refresh-token',
        token_type: 'Bearer',
        scope: 'openid profile email offline_access',
        profile: { sub: 'u-tavero', name: 'Tavero Reviewer', email: 'reviewer@example.com' },
        expires_at: Math.floor(Date.now() / 1000) + 3600
      })
    );
    window.localStorage.setItem('chainlake.active-org-id', 'org-bsc');
    window.localStorage.setItem('chainlake.primary-nav-state', 'expanded');
  },
  { authority: AUTHORITY, clientId: CLIENT_ID }
);
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(`console: ${m.text().slice(0, 200)}`);
});
await page.goto('http://localhost:5173/w/org-bsc/data-sources', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(8000);
console.log('URL:', page.url());
console.log('TITLE:', await page.title());
console.log('BODY TEXT:', (await page.locator('body').innerText()).slice(0, 600));
console.log('ERRORS:', JSON.stringify(errors.slice(0, 10), null, 1));
await page.screenshot({ path: '/tmp/opencode/debug-boot.png' });
await browser.close();
