/**
 * TEMPORARY experiment — measure ProfileInfoCard header geometry at 480px.
 */
import { test, expect, type Page } from '@playwright/test';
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

test('measure 480 geometry', async ({ page }) => {
  await page.setViewportSize({ width: 480, height: 900 });
  await stubZitadelAuth(page);
  await mockGateway(page);

  await page.goto(`/p/${PROJECT.id}/overview`);
  await page.waitForTimeout(1500);
  const header = page.locator('header').first();
  await header.locator('button').first().waitFor({ timeout: 60_000 });

  const inner = header.locator('button', { hasText: 'Account' }).first();
  const menu = page.getByRole('menu');
  await inner.click();
  await menu.waitFor({ timeout: 5_000 }).catch(async () => {
    await inner.click({ force: true });
    await menu.waitFor({ timeout: 5_000 });
  });
  await page.getByRole('menuitem', { name: /^settings$/i }).click();
  await expect(page.getByRole('dialog')).toBeVisible({ timeout: 10_000 });
  await page.waitForTimeout(700);

  const m = await page.evaluate(() => {
    const btn = Array.from(document.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').trim().includes('Update profile')
    );
    const card = btn?.closest('[data-slot="card"]') as HTMLElement | null;
    const row = card?.querySelector('div.flex.items-start.justify-between');
    const left = row?.children[0] as HTMLElement | undefined;
    const content = document.querySelector<HTMLElement>('div.overflow-y-auto.p-6');
    const dim = (el: HTMLElement | null | undefined) =>
      el
        ? {
            left: el.getBoundingClientRect().left,
            right: el.getBoundingClientRect().right,
            w: el.getBoundingClientRect().width
          }
        : null;
    // Disconnect row within the Connected accounts card
    const disBtn = Array.from(document.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').trim().includes('Disconnect')
    ) as HTMLElement | undefined;
    const disRow = disBtn?.closest('li') as HTMLElement | undefined;
    const panelRight = content ? content.getBoundingClientRect().right : -1;
    return {
      panel: dim(content),
      card: dim(card),
      row: dim(row as HTMLElement),
      left: dim(left),
      btn: dim(btn),
      panelInnerRight: panelRight - 24,
      cardRight: card ? card.getBoundingClientRect().right : -1,
      disconnect: dim(disBtn),
      disconnectBeyondPanel:
        disBtn && panelRight > 0 ? disBtn.getBoundingClientRect().right - panelRight : -1,
      disconnectRowH: disRow ? disRow.getBoundingClientRect().height : -1,
      disconnectWrapped: disRow ? disRow.getBoundingClientRect().height > 74 : false
    };
  });
  // eslint-disable-next-line no-console
  console.log(`[480] ${JSON.stringify(m, null, 2)}`);
});
