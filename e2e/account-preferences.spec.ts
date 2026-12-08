import { test, expect, type Page, type Route } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

/**
 * Preferences (/account/me) renders the Supabase-style profile card:
 * no info description, no avatar block, label-left/input-right rows
 * that stack on narrow viewports, Save pinned bottom-right in the card.
 */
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
            displayName: 'Mike Liang',
            firstName: 'Mike',
            lastName: 'Liang',
            email: 'mike@example.com',
            isEmailVerified: true
          }
        };
      } else if (path === '/api/profile/connected-accounts') {
        body = { success: true, data: { accounts: [] } };
      }
      await route.fulfill({ status: 200, contentType: 'application/json', json: body });
    }
  );
}

test('preferences profile card has no desc/avatar and stacks on phones', async ({ page }) => {
  await stubZitadelAuth(page);
  await mockGateway(page);
  await page.goto('/account/me', { waitUntil: 'commit' });
  await expect(page.locator('#profile-first-name').first()).toBeVisible({ timeout: 20000 });

  // No info description, no avatar block.
  await expect(page.getByText('Your personal account details.')).toHaveCount(0);
  await expect(page.locator('form input[type="file"]')).toHaveCount(0);

  // 13px labels, 14px inputs (controls keep their size).
  const labelPx = await page
    .locator('label[for="profile-first-name"]')
    .first()
    .evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  if (Number.isNaN(labelPx)) {
    // Profile refetch can remount the form between render and measurement;
    // one retry is enough to land on the settled tree.
    await page.waitForTimeout(800);
    const retryPx = await page
      .locator('label[for="profile-first-name"]')
      .first()
      .evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
    expect(retryPx).toBeCloseTo(13, 0);
  } else {
    expect(labelPx).toBeCloseTo(13, 0);
  }

  // Desktop: label and input share one row (retry: a profile refetch can
  // remount the form between the visibility wait and the measurement).
  let labelBox = null;
  let inputBox = null;
  for (let i = 0; i < 5 && (!labelBox || !inputBox); i++) {
    labelBox = await page.locator('label[for="profile-first-name"]').first().boundingBox();
    inputBox = await page.locator('#profile-first-name').first().boundingBox();
    if (!labelBox || !inputBox) await page.waitForTimeout(400);
  }
  expect(labelBox && inputBox && Math.abs(labelBox.y - inputBox.y) < 40).toBe(true);
  await page.screenshot({ path: 'e2e/screenshots/pref-profile-1280.png' });

  // Phone: rows stack (input drops below its label, full width).
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(500);
  const labelBoxM = await page.locator('label[for="profile-first-name"]').first().boundingBox();
  const inputBoxM = await page.locator('#profile-first-name').first().boundingBox();
  expect(labelBoxM && inputBoxM && inputBoxM.y > labelBoxM.y).toBe(true);
  expect(inputBoxM && labelBoxM && inputBoxM.width >= labelBoxM.width).toBe(true);
  await page.screenshot({ path: 'e2e/screenshots/pref-profile-390.png' });
});
