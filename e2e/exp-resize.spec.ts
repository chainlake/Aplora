/**
 * TEMPORARY experiment — does a fresh context load the app at any width?
 */
import { test, type Page } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

const PROJECT = {
  id: 'e2e-proj-1',
  orgId: 'e2e-org',
  name: 'E2E Settings Smoke',
  description: 'Mocked project',
  createdAt: '2024-01-01T00:00:00Z',
  updatedAt: '2024-01-01T00:00:00Z',
  createdBy: 'e2e-user',
  memberCount: 4,
  dashboardCount: 0,
  threadCount: 0,
  isDefault: 1,
  isDisabled: 0
};

async function mockGateway(page: Page) {
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route) => {
      const path = new URL(route.request().url()).pathname;
      let body: unknown = { success: true, data: [] };
      if (path === '/api/auth/capabilities') {
        body = { data: { organizationAdmin: true, platformAdmin: false, projectAdmin: true } };
      } else if (path === '/api/projects') {
        body = { success: true, data: [PROJECT] };
      } else if (path.includes('/dashboard-folders')) {
        body = { success: true, data: [] };
      } else if (path.startsWith('/api/projects/')) {
        body = { success: true, data: PROJECT };
      } else if (path === '/api/connectors/types') {
        body = { success: true, data: [] };
      } else if (path.startsWith('/api/ai-settings/')) {
        body = { success: true, data: [] };
      }
      await route.fulfill({ status: 200, contentType: 'application/json', json: body });
    }
  );
}

async function state(page: Page, label: string) {
  const s = await page.evaluate(() => ({
    url: location.href,
    rootChildren: document.querySelector('#root')?.children.length ?? -1,
    hasHeader: !!document.querySelector('header')
  }));
  // eslint-disable-next-line no-console
  console.log(`[${label}] ${JSON.stringify(s)}`);
}

for (const width of [1600, 700, 480]) {
  test(`fresh context at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await stubZitadelAuth(page);
    await mockGateway(page);
    await page.waitForTimeout(1500);

    await page.goto(`/p/${PROJECT.id}/overview`);
    await page.waitForTimeout(4000);
    await state(page, `loaded@${width}`);

    const header = page.locator('header').first();
    const ok = await header
      .locator('button')
      .first()
      .isVisible({ timeout: 10_000 })
      .catch(() => false);
    // eslint-disable-next-line no-console
    console.log(`[header@${width}] visible=${ok}`);
  });
}
