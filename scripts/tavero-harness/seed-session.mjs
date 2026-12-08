/**
 * Seeds .tavero/session.json (Playwright storageState) so `tavero scan` runs
 * authenticated without real credentials:
 *  - oidc-client-ts session in localStorage (mirrors e2e/helpers/zitadel-auth.ts)
 *  - persisted UI prefs: active workspace, expanded rail
 *
 * Requires: stub gateway on :8787, gateway-env dev server on :5173.
 * Run: node scripts/tavero-harness/seed-session.mjs [baseUrl]
 *   baseUrl must EXACTLY match the origin Tavero scans (storageState is
 *   origin-bound). Prefer 127.0.0.1 over localhost: Tavero's preflight
 *   check can fail on `localhost` where ::1 takes precedence, which makes
 *   it spawn a second (gateway-less) dev server and scan the wrong app.
 *
 * The stub session lives 30 days (oidc-client-ts treats an expired
 * `expires_at` as signed-out and redirects to the stub authority, which
 * renders as a no-react page). Re-seed if scans start landing on login.
 */
import { chromium } from 'playwright';

const BASE = process.argv[2] ?? 'http://127.0.0.1:5173';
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
        // 30-day stub TTL (see header): an expired session redirects to the
        // stub authority and scans render as no-react pages.
        expires_at: Math.floor(Date.now() / 1000) + 30 * 24 * 3600
      })
    );
    window.localStorage.setItem('chainlake.active-org-id', 'org-bsc');
    window.localStorage.setItem('chainlake.primary-nav-state', 'expanded');
  },
  { authority: AUTHORITY, clientId: CLIENT_ID }
);
const page = await context.newPage();
await page.goto(`${BASE}/w/org-bsc/data-sources`, { waitUntil: 'domcontentloaded' });
await page.locator('nav[aria-label="Primary navigation"]').waitFor({ state: 'visible', timeout: 30000 });
await page.getByRole('heading', { name: 'Data Sources' }).waitFor({ state: 'visible', timeout: 30000 });
await context.storageState({ path: '.tavero/session.json' });
await browser.close();
console.log('wrote .tavero/session.json');
