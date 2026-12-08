import { test, expect, type Page, type Route } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

const ORGS = [{ id: 'e2e-org', name: 'E2E Workspace', role: 'org:admin' }];

async function mockGateway(page: Page) {
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route: Route) => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      let body: unknown = { success: true, data: [] };
      if (path === '/api/bootstrap') {
        body = {
          success: true,
          data: {
            slices: {
              organizations: { ok: true, data: { organizations: ORGS } },
              capabilities: { ok: true, data: {} },
              agentStatus: { ok: true, data: { enabled: true } },
              agentModels: {
                ok: true,
                data: [{ id: 'm1', name: 'M1', provider: 'p', isDefault: true }]
              },
              agentThreads: { ok: true, data: [] },
              connections: { ok: true, data: [] }
            },
            resolvedOrgId: 'e2e-org',
            suggestedProjectId: null
          }
        };
      } else if (path === '/api/orgs/mine') {
        body = { success: true, data: { organizations: ORGS } };
      } else if (path === '/api/auth/capabilities') {
        body = { data: { organizationAdmin: true, platformAdmin: false, projectAdmin: true } };
      } else if (path === '/api/profile') {
        body = {
          success: true,
          data: {
            displayName: 'Mike',
            firstName: 'Mike',
            lastName: 'Liang',
            email: 'mike@example.com',
            isEmailVerified: true
          }
        };
      } else if (path === '/api/profile/connected-accounts') {
        body = { success: true, data: { accounts: [] } };
      } else if (path === '/api/profile/mfa/factors') {
        body = { success: true, data: { hasTotp: false, hasU2f: false } };
      } else if (path === '/api/profile/mfa/passkey') {
        body = { success: true, data: { passkeys: [] } };
      } else if (path === '/api/profile/sessions') {
        body = {
          success: true,
          data: {
            sessions: [
              {
                id: 's1',
                userAgentDescription: 'Chrome on macOS',
                verifiedFactors: ['password'],
                ip: '1.2.3.4',
                creationDate: '2026-01-01T00:00:00Z',
                expirationDate: '2026-02-01T00:00:00Z'
              }
            ]
          }
        };
      }
      await route.fulfill({ status: 200, contentType: 'application/json', json: body });
    }
  );
}

test('account security supabase layout', async ({ page }) => {
  await stubZitadelAuth(page);
  await mockGateway(page);

  // Preferences: provider-hosted account-center cards are gone
  // (deleted with the Logto adapter); gateway-native cards render instead.
  await page.goto('/account/me', { waitUntil: 'commit' });
  await expect(page.locator('#profile-first-name').first()).toBeVisible({ timeout: 20000 });
  await expect(page.getByText('managed securely by Logto')).toHaveCount(0);

  // Security page.
  await page.goto('/account/security', { waitUntil: 'commit' });
  await expect(page.getByRole('heading', { name: 'Sign-in methods' })).toBeVisible({
    timeout: 20000
  });
  await expect(page.getByText('managed securely by Logto')).toHaveCount(0);
  await expect(page.getByText('Set up multi-factor authentication')).toBeVisible();

  // MFA empty card bg matches a solid card bg.
  const bgs = await page.evaluate(() => {
    const emptyCard = document.querySelector('div.border-dashed.bg-card') as HTMLElement | null;
    const solidCard = document.querySelector(
      'div.overflow-hidden.rounded-lg.border.bg-card'
    ) as HTMLElement | null;
    return {
      empty: emptyCard ? getComputedStyle(emptyCard).backgroundColor : null,
      solid: solidCard ? getComputedStyle(solidCard).backgroundColor : null
    };
  });
  expect(bgs.empty).toBeTruthy();
  expect(bgs.empty).toBe(bgs.solid);

  // Sign-out-everywhere button is compact and right-aligned in its header row.
  const btn = page.getByRole('button', { name: 'Sign out everywhere' });
  await expect(btn).toBeVisible();
  const geom = await btn.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const header = el.closest('[data-slot="card-header"]');
    const hr = header ? header.getBoundingClientRect() : null;
    return {
      w: Math.round(r.width),
      right: Math.round(r.right),
      headerRight: hr ? Math.round(hr.right) : -1
    };
  });
  expect(geom.w).toBeLessThan(240);
  expect(Math.abs(geom.headerRight - geom.right)).toBeLessThanOrEqual(2);
  await page.screenshot({ path: '/tmp/opencode/r5-security-1280.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(500);
  await page.screenshot({ path: '/tmp/opencode/r5-security-390.png', fullPage: true });
});
