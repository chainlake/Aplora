import { test, expect, type Page } from '@playwright/test';

/**
 * Shell smoke (no app header, MotherDuck-style).
 *
 * Covers the new chrome after the header removal: rail brand + search +
 * collapse toggle, Ask AI rail row + per-page toolbar button opening the
 * same drawer (8px floating-card geometry), and the bottom-left account
 * popup (profile + plan badge, then one Submenu row each for workspace,
 * notifications, theme, and language; settings / billing navigate;
 * sign out is direct).
 */
const AUTHORITY = 'https://auth.example.com';
const CLIENT_ID = 'test-client-1';
const USER_KEY = `oidc.user:${AUTHORITY}:${CLIENT_ID}`;
const OUT_DIR = 'e2e/screenshots';

/** Wait for the Ask AI drawer transition to settle (two identical
 * consecutive widths) so screenshots capture resting geometry, not
 * mid-flight opacity. */
async function settlePanel(page: Page, panel: ReturnType<Page['locator']>): Promise<void> {
  let lastWidth = -1;
  await expect
    .poll(
      async () => {
        const width = Math.round((await panel.boundingBox())?.width ?? 0);
        const settled = width > 0 && width === lastWidth ? width : -1;
        lastWidth = width;
        return settled;
      },
      { timeout: 8000 }
    )
    .toBeGreaterThan(0);
  await page.waitForTimeout(400);
}

const ORGS = [
  {
    id: 'org-bsc',
    name: 'BSC',
    role: 'org:admin',
    createdAt: '2026-10-10T02:55:05Z',
    updatedAt: '2026-10-15T00:00:00Z'
  }
];

const NOTIFICATIONS = [
  {
    id: 'n-1',
    type: 'refresh_failed',
    title: 'Refresh failed: nightly_orders',
    body: 'Dataset refresh',
    status: 'unread',
    createdAt: '2026-11-18T05:00:00Z',
    superseded: false,
    actions: []
  },
  {
    id: 'n-2',
    type: 'share',
    title: 'Mia shared “Q4 forecast” with you',
    body: 'Dashboard',
    status: 'unread',
    createdAt: '2026-11-18T04:00:00Z',
    superseded: false,
    actions: []
  }
];

async function stubApp(page: Page) {
  await page.addInitScript(
    ({ userKey, orgs, notifications }: { userKey: string; orgs: unknown; notifications: unknown }) => {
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
        if (url.includes('/userinfo')) {
          return Promise.resolve(json({ sub: 'u-test', name: 'Tester', email: 't@x.io' }));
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
          return Promise.resolve(json({ success: true, data: { organizations: orgs } }));
        }
        if (url.includes('/api/bootstrap')) {
          return Promise.resolve(
            json({
              success: true,
              data: {
                slices: {
                  organizations: { ok: true, data: { organizations: orgs } },
                  projects: { ok: true, data: [] },
                  capabilities: { ok: true, data: {} }
                },
                resolvedOrgId: 'org-bsc',
                suggestedProjectId: null
              }
            })
          );
        }
        if (url.includes('/api/notifications/unread-count')) {
          return Promise.resolve(json({ success: true, data: { count: 2 } }));
        }
        if (url.includes('/api/notifications') && method === 'GET') {
          return Promise.resolve(json({ success: true, data: { notifications } }));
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
          return Promise.resolve(json({ success: false, data: null }, 200));
        }
        return realFetch(input, init);
      }) as typeof fetch;
    },
    { userKey: USER_KEY, orgs: ORGS, notifications: NOTIFICATIONS }
  );
}

test('shell chrome: rail, account popup, Ask AI drawer', async ({ page }) => {
  // Desktop-only: expanded rail, top-row search, upward account popup.
  const width = page.viewportSize()?.width ?? 1280;
  test.skip(width < 1024, 'desktop shell chrome');
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await stubApp(page);
  await page.goto('http://localhost:5173/w/org-bsc/data-sources', {
    waitUntil: 'domcontentloaded'
  });
  await expect(page.getByRole('heading', { name: 'Data Sources' })).toBeVisible({
    timeout: 15000
  });

  // No app header anywhere.
  await expect(page.locator('header')).toHaveCount(0);

  // Rail top row: brand + search + collapse toggle.
  const rail = page.locator('nav[aria-label="Primary navigation"]');
  await expect(rail.getByRole('link', { name: 'Chainlake' })).toBeVisible();
  await expect(rail.getByRole('button', { name: 'Search · Ctrl+K' })).toBeVisible();
  await expect(rail.getByRole('button', { name: 'Collapse navigation' })).toBeVisible();

  // Collapse toggle stays top-right in both states; collapsed hides the
  // search icon (Ctrl+K + popup row remain the doors).
  await rail.getByRole('button', { name: 'Collapse navigation' }).click();
  await expect(rail.getByRole('button', { name: 'Expand navigation' })).toBeVisible();
  await expect(rail.getByRole('button', { name: 'Search · Ctrl+K' })).toHaveCount(0);
  await rail.getByRole('button', { name: 'Expand navigation' }).click();
  await expect(rail.getByRole('button', { name: 'Search · Ctrl+K' })).toBeVisible();

  // Ask AI in both doors: rail row + page toolbar button (same drawer).
  await expect(rail.getByRole('button', { name: 'Open AI Assistant' })).toBeVisible();

  // Open the drawer via the rail row.
  await rail.getByRole('button', { name: 'Open AI Assistant' }).click();
  const panel = page.locator("aside[data-slot='ask-ai-panel']:not([inert])");
  await expect(panel).toBeVisible({ timeout: 15000 });
  await page.waitForTimeout(600);
  const box = await panel.boundingBox();
  expect(box).not.toBeNull();
  const viewport = page.viewportSize() ?? { width: 1280, height: 800 };
  if (viewport.width >= 1280) {
    expect(Math.round(box!.y)).toBe(8);
    expect(Math.round(viewport.width - (box!.x + box!.width))).toBe(8);
    expect(Math.round(viewport.height - (box!.y + box!.height))).toBe(8);
  }
  await page.screenshot({ path: `${OUT_DIR}/shell-drawer-open-light.png` });

  // Account popup: profile + workspace section + notifications flyout.
  await page.getByRole('button', { name: 'Account menu' }).first().click();
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible({ timeout: 5000 });
  // Account popup: profile + Parent → Submenu → Selection rows.
  // Workspace lives one level down: the trigger shows the current
  // workspace, the flyout owns the list + All + New rows.
  await menu.getByRole('menuitem', { name: 'BSC' }).click();
  await expect(page.getByRole('menuitem', { name: 'All workspaces' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'New workspace' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(1, { timeout: 5000 });
  // Notifications open one level down — the main popup stays fixed height,
  // so no detail rows render here.
  await expect(menu.getByText('Refresh failed: nightly_orders')).toHaveCount(0);
  await menu.getByRole('menuitem', { name: /^Notifications/ }).click();
  await expect(page.getByText('Refresh failed: nightly_orders')).toBeVisible({ timeout: 5000 });
  await expect(page.getByRole('menuitem', { name: /View all/ })).toBeVisible();
  // Dismiss flyout first, then the main popup — one Escape each.
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(1, { timeout: 5000 });
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0, { timeout: 5000 });

  // Reopen fresh for the remaining rows (avoids stale submenu state).
  await page.getByRole('button', { name: 'Account menu' }).first().click();
  await expect(menu).toBeVisible({ timeout: 5000 });
  await expect(menu.getByRole('menuitem', { name: /^Billing$/ })).toBeVisible();
  // Theme lives one level down (System / Dark / Light radios).
  await menu.getByRole('menuitem', { name: /^Theme/ }).click();
  await expect(page.getByRole('menuitemradio', { name: 'Dark' })).toBeVisible();
  await expect(page.getByRole('menuitemradio', { name: 'System' })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: /Sign out/ })).toBeVisible();
  await page.screenshot({ path: `${OUT_DIR}/shell-account-popup-light.png` });

  // Dark theme via the popup, then capture the drawer in dark.
  await page.getByRole('menuitemradio', { name: 'Dark' }).click();
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${OUT_DIR}/shell-drawer-open-dark.png` });

  expect(errors).toEqual([]);
});

test('tablet shell: icon rail, popup, page Ask AI', async ({ page }) => {
  // Tablet forces the icon-only rail: brand + search hide, the collapse
  // toggle stays top-right, account is avatar-only.
  const width = page.viewportSize()?.width ?? 1280;
  test.skip(width < 768 || width >= 1024, 'tablet-only shell');
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await stubApp(page);
  await page.goto('http://localhost:5173/w/org-bsc/data-sources', {
    waitUntil: 'domcontentloaded'
  });
  await expect(page.getByRole('heading', { name: 'Data Sources' })).toBeVisible({
    timeout: 15000
  });
  await expect(page.locator('header')).toHaveCount(0);

  const rail = page.locator('nav[aria-label="Primary navigation"]');
  await expect(rail.getByRole('button', { name: 'Expand navigation' })).toBeVisible();
  await expect(rail.getByRole('button', { name: 'Search · Ctrl+K' })).toHaveCount(0);
  await expect(rail.getByRole('link', { name: 'Chainlake' })).toHaveCount(0);

  // Avatar-only account button still opens the full popup.
  await page.getByRole('button', { name: 'Account menu' }).first().click();
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible({ timeout: 5000 });
  await expect(menu.getByText('BSC')).toBeVisible();
  await menu.getByRole('menuitem', { name: /^Notifications/ }).click();
  await expect(page.getByText('Refresh failed: nightly_orders')).toBeVisible({ timeout: 5000 });
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await expect(menu.getByRole('menuitem', { name: /Sign out/ })).toBeVisible();
  await page.keyboard.press('Escape');

  // Page toolbar Ask AI still opens the drawer as an overlay.
  await page.getByRole('button', { name: 'Open AI Assistant' }).first().click();
  const panel = page.locator("aside[data-slot='ask-ai-panel']:not([inert])");
  await expect(panel).toBeVisible({ timeout: 15000 });
  await settlePanel(page, panel);
  await page.screenshot({ path: `${OUT_DIR}/shell-tablet-drawer-light.png` });

  expect(errors).toEqual([]);
});

test('phone shell: bottom nav owns search, Ask AI, account', async ({ page }) => {
  const width = page.viewportSize()?.width ?? 1280;
  test.skip(width >= 768, 'phone-only shell');
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await stubApp(page);
  await page.goto('http://localhost:5173/w/org-bsc/data-sources', {
    waitUntil: 'domcontentloaded'
  });
  await expect(page.getByRole('heading', { name: 'Data Sources' })).toBeVisible({
    timeout: 15000
  });
  await expect(page.locator('header')).toHaveCount(0);
  // No icon rail on phone — the bottom nav (same aria-label) owns primary nav.
  await expect(
    page.locator('nav[aria-label="Primary navigation"]').getByRole('link', { name: 'Chainlake' })
  ).toHaveCount(0);

  await page.getByRole('button', { name: 'More' }).click();
  const sheet = page.getByRole('dialog');
  await expect(sheet).toBeVisible({ timeout: 5000 });
  // Profile entry + sign out = the phone account surface (bottom of a
  // scrollable sheet — bring into view first).
  await expect(sheet.getByText('Tester')).toBeVisible();
  const signOutRow = sheet.getByRole('button', { name: /Sign out/ });
  await signOutRow.scrollIntoViewIfNeeded();
  await expect(signOutRow).toBeVisible();
  await expect(sheet.getByRole('button', { name: 'Open command menu' })).toBeVisible();
  await page.screenshot({ path: `${OUT_DIR}/shell-phone-more-light.png` });

  // Sheet Ask AI opens the drawer as a bottom sheet. Same detach-tolerant
  // click as the phone search test (trace/video contention on small runners).
  const askAi = sheet.getByRole('button', { name: 'Ask AI' });
  await expect
    .poll(
      async () => {
        try {
          await askAi.dispatchEvent('click');
          return true;
        } catch {
          return false;
        }
      },
      { timeout: 15000 }
    )
    .toBe(true);
  const panel = page.locator("aside[data-slot='ask-ai-panel']:not([inert])");
  await expect(panel).toBeVisible({ timeout: 15000 });
  // Let the sheet close and the drawer transition settle before capturing.
  await settlePanel(page, panel);
  await page.screenshot({ path: `${OUT_DIR}/shell-phone-drawer-light.png` });

  expect(errors).toEqual([]);
});
