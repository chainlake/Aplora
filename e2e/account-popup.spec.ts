import { test, expect, type Page } from '@playwright/test';

/**
 * Account popup submenu contract (Parent → Submenu → Selection).
 *
 * Guards the P0 account-menu remediation: workspace, theme, language and
 * notifications each live one level down in a flyout with consistent
 * placement, while settings/billing navigate and sign-out stays direct.
 * One Escape closes the flyout, a second closes the popup.
 */
const AUTHORITY = 'https://auth.example.com';
const CLIENT_ID = 'test-client-1';
const USER_KEY = `oidc.user:${AUTHORITY}:${CLIENT_ID}`;

const ORGS = [
  { id: 'org-bsc', name: 'BSC', role: 'org:admin', createdAt: '2026-10-10T02:55:05Z' },
  { id: 'org-atlas', name: 'Atlas', role: 'org:member', createdAt: '2026-09-01T00:00:00Z' }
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
  }
];

async function stubApp(page: Page, overrides?: { profileName?: string; planTier?: string }) {
  await page.addInitScript(
    ({
      userKey,
      orgs,
      notifications,
      profileName,
      planTier
    }: {
      userKey: string;
      orgs: unknown;
      notifications: unknown;
      profileName: string;
      planTier: string;
    }) => {
      window.localStorage.setItem('chainlake.primary-nav-state', 'expanded');
      window.localStorage.setItem(
        userKey,
        JSON.stringify({
          id_token: 'stub-id',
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
      window.fetch = ((input: unknown, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : (input as Request).url;
        const method = (init as RequestInit | undefined)?.method ?? 'GET';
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
        if (url.includes('/api/orgs/mine')) {
          return Promise.resolve(json({ success: true, data: { organizations: orgs } }));
        }
        if (url.includes('/api/profile') && method === 'GET') {
          return Promise.resolve(
            json({ success: true, data: { displayName: profileName, email: 't@x.io' } })
          );
        }
        if (url.includes('/api/orgs/org-bsc/plan')) {
          return Promise.resolve(json({ success: true, data: { plan: planTier } }));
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
          return Promise.resolve(json({ success: true, data: { count: 1 } }));
        }
        if (url.includes('/api/notifications') && method === 'GET') {
          return Promise.resolve(json({ success: true, data: { notifications } }));
        }
        if (url.includes('/api/auth/capabilities')) {
          return Promise.resolve(
            json({
              success: false,
              data: { organizationAdmin: true, platformAdmin: false, projectAdmin: true }
            })
          );
        }
        if (url.includes('/api/') || url.includes('auth.example.com')) {
          return Promise.resolve(json({ success: false, data: null }, 200));
        }
        return realFetch(input as RequestInfo, init);
      }) as typeof fetch;
    },
    { userKey: USER_KEY, orgs: ORGS, notifications: NOTIFICATIONS, profileName: 'Tester', planTier: 'free', ...overrides }
  );
}

async function openPopup(page: Page) {
  await page.getByRole('button', { name: 'Account menu' }).first().click();
  await expect(page.getByRole('menu')).toBeVisible({ timeout: 5000 });
}

test('account popup submenus: workspace, theme, language, notifications', async ({ page }) => {
  // Phone uses the bottom nav (no rail popup) — desktop + tablet only.
  test.skip((page.viewportSize()?.width ?? 0) < 768, 'rail popup exists on tablet and up');
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await stubApp(page);
  await page.goto('http://localhost:5173/w/org-bsc/data-sources', {
    waitUntil: 'domcontentloaded'
  });
  await expect(page.getByRole('heading', { name: 'Data Sources' })).toBeVisible({
    timeout: 15000
  });

  // Workspace flyout: current org trigger, full list + management rows.
  await openPopup(page);
  await page.getByRole('menuitem', { name: 'BSC' }).click();
  await expect(page.getByRole('menuitem', { name: 'All workspaces' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'New workspace' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(1, { timeout: 5000 });

  // Theme flyout: the three radios, one level down.
  await page.getByRole('menuitem', { name: /^Theme/ }).click();
  for (const name of ['System', 'Dark', 'Light']) {
    await expect(page.getByRole('menuitemradio', { name })).toBeVisible();
  }
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(1, { timeout: 5000 });

  // Language flyout.
  await page.getByRole('menuitem', { name: 'Language' }).click();
  await expect(page.getByRole('menuitemradio', { name: 'English' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(1, { timeout: 5000 });

  // Notifications flyout: quick view without changing popup height.
  await page.getByRole('menuitem', { name: /^Notifications/ }).click();
  await expect(page.getByText('Refresh failed: nightly_orders')).toBeVisible({ timeout: 5000 });
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(1, { timeout: 5000 });
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0, { timeout: 5000 });

  // Direct rows still present after the flyout round-trips.
  await openPopup(page);
  const menu = page.getByRole('menu');
  await expect(menu.getByRole('menuitem', { name: /^Billing$/ })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: /Sign out/ })).toBeVisible();
  await page.keyboard.press('Escape');

  expect(errors).toEqual([]);
});

test('account trigger is one row (avatar, name) with plan in the popup', async ({ page }) => {
  // Rail trigger only exists on tablet and up (phone uses the bottom nav).
  // Tablet (768-1023) forces the collapsed avatar-only trigger; the full
  // name/badge/chevron row is a desktop (>=1024) layout.
  const width = page.viewportSize()?.width ?? 0;
  test.skip(width < 768, 'account trigger is a rail feature');
  const expanded = width >= 1024;
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await stubApp(page, {
    profileName: 'Alexandria Montgomery-Worthington III',
    planTier: 'pro'
  });
  await page.goto('http://localhost:5173/w/org-bsc/data-sources', {
    waitUntil: 'domcontentloaded'
  });
  await expect(page.getByRole('heading', { name: 'Data Sources' })).toBeVisible({
    timeout: 15000
  });

  const trigger = page.getByRole('button', { name: 'Account menu' }).first();
  await expect(trigger).toBeVisible();

  if (!expanded) {
    // Collapsed rail: avatar only, no name — but the popup still opens
    // from it via keyboard.
    await trigger.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('menu')).toBeVisible({ timeout: 5000 });
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toHaveCount(0, { timeout: 5000 });
    expect(errors).toEqual([]);
    return;
  }

  // Wait for the mocked profile (long display name) to win over the
  // OIDC fallback before measuring truncation.
  await expect(trigger).toContainText('Alexandria', { timeout: 10000 });

  // Long name truncates with ellipsis; the trigger carries no plan text
  // and no action button (MotherDuck: plan lives in the popup header);
  // the row itself never overflows.
  const metrics = await trigger.evaluate((el) => {
    const text = el.textContent ?? '';
    const nameEl = [...el.querySelectorAll('span')].find((s) => (s.textContent ?? '').includes('Alexandria'));
    return {
      noOverflow: el.scrollWidth <= el.clientWidth + 1,
      nameTruncated: nameEl ? nameEl.scrollWidth > nameEl.clientWidth + 1 : null,
      hasNoPlan: !/Free Plan|Pro Plan|Team Plan|Upgrade|Manage|Workspace/.test(text)
    };
  });
  expect(metrics.noOverflow).toBe(true);
  expect(metrics.nameTruncated).toBe(true);
  expect(metrics.hasNoPlan).toBe(true);

  // Avatar stays visible next to the truncated name.
  await expect(trigger.locator('[data-slot="avatar"]')).toBeVisible();

  // Keyboard opens the popup; Escape closes it (focus + semantics intact).
  await trigger.focus();
  await page.keyboard.press('Enter');
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible({ timeout: 5000 });

  // Plan pill renders in the popup profile header (MotherDuck-style).
  await expect(menu.getByText('PRO', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0, { timeout: 5000 });

  expect(errors).toEqual([]);
});
