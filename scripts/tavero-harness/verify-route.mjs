import { chromium } from 'playwright';

// Verifies the REAL dev server content for a route (guards against scanning
// a stale/misconfigured server): loads with the seeded Tavero session,
// waits, screenshots, prints first heading + body snippet.
const route = process.argv[2] ?? '/w/org-bsc/data-sources';
const out = process.argv[3] ?? '/tmp/opencode/verify.png';

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
await context.addInitScript(() => {
  window.localStorage.setItem(
    'oidc.user:http://127.0.0.1:8787:tavero-client-1',
    JSON.stringify({
      id_token: 'x',
      access_token: 'x',
      refresh_token: 'x',
      token_type: 'Bearer',
      scope: 'openid profile email',
      profile: { sub: 'u', name: 'Tavero Reviewer', email: 'reviewer@example.com' },
      expires_at: Math.floor(Date.now() / 1000) + 3600
    })
  );
  window.localStorage.setItem('chainlake.active-org-id', 'org-bsc');
  window.localStorage.setItem('chainlake.primary-nav-state', 'expanded');
});
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message.slice(0, 120)));
await page.goto(`http://127.0.0.1:5173${route}`, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(9000);
await page.screenshot({ path: out });
const h1 = await page.locator('h1').first().textContent().catch(() => '(no h1)');
console.log('URL:', page.url());
console.log('H1:', h1);
console.log(
  'BODY:',
  ((await page.locator('body').innerText()).slice(0, 300) ?? '').replace(/\n+/g, ' | ')
);
console.log('PAGEERRORS:', JSON.stringify(errors.slice(0, 5)));
await browser.close();
