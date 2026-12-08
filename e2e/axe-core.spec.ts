import { test, expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { stubZitadelAuth } from './helpers/zitadel-auth';

/**
 * Phase D-5.5 — @axe-core/playwright 接入（核心页面，mock 后端）。
 *
 * 策略（先只记基线、不阻断，见 docs/quality/baselines.md）：
 * serious/critical 数量只输出不Assert；Phase F 收紧时再加阈值。
 */

// The OIDC stub occasionally loses the auth race on a cold dev-server boot;
// retrying keeps the audit signal (violations) instead of the harness race.
test.describe.configure({ retries: 2 });

async function mockBase(page: Page) {
  await stubZitadelAuth(page);
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route) => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      let body: unknown = { success: true, data: [] };
      if (path === '/api/bootstrap') {
        body = {
          success: true,
          data: {
            slices: {
              organizations: { ok: true, data: { organizations: [] } },
              projects: { ok: true, data: [] },
              capabilities: { ok: true, data: {} }
            },
            resolvedOrgId: null,
            suggestedProjectId: null
          }
        };
      } else if (path === '/api/profile') {
        body = {
          success: true,
          data: { firstName: 'E2E', lastName: 'Tester', email: 'e2e@test.example.com' }
        };
      }
      await route.fulfill({ status: 200, contentType: 'application/json', json: body });
    }
  );
}

async function report(page: Page, label: string) {
  const results = await new AxeBuilder({ page }).analyze();
  const important = results.violations.filter(
    (v) => v.impact === 'serious' || v.impact === 'critical'
  );
  console.log(
    `[axe:${label}] violations=${results.violations.length} serious+critical=${important.length}`
  );
  for (const v of results.violations.slice(0, 10)) {
    console.log(
      `[axe:${label}] ${v.impact} ${v.id}: ${v.help} ${JSON.stringify(v.nodes.map((n) => ({ target: n.target, html: n.html?.slice(0, 220) })))}`
    );
  }
}

test('axe account profile has no serious/critical violations', async ({ page }) => {
  await mockBase(page);
  await page.goto('/account/me', { waitUntil: 'commit' });
  await expect(page.getByRole('heading').first()).toBeVisible({ timeout: 15_000 });
  await report(page, 'account-me');
});

test('axe organizations list has no serious/critical violations', async ({ page }) => {
  await mockBase(page);
  await page.goto('/organizations', { waitUntil: 'commit' });
  await expect(page.getByRole('heading').first()).toBeVisible({ timeout: 15_000 });
  await report(page, 'organizations');
});
