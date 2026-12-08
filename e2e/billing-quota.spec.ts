import { test, expect, type Page, type Route } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

/**
 * Usage-billing hard enforcement: a 402 with code=quota_exceeded from any
 * gateway call opens the global upgrade dialog (wired through gatewayFetch,
 * mounted once at the app shell), linking to the Billing page.
 */
const ORGS = [{ id: 'e2e-org', name: 'E2E Workspace', role: 'org:admin' }];

async function mockGateway(page: Page) {
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route: Route) => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      if (route.request().method() === 'POST' && path === '/api/query/execute-stream') {
        await route.fulfill({
          status: 402,
          contentType: 'application/json',
          json: {
            success: false,
            error: {
              message:
                'This workspace has used its monthly query allowance. Upgrade your plan to continue.',
              code: 'quota_exceeded',
              meter: 'queries',
              plan: 'free'
            }
          }
        });
        return;
      }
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
      } else if (path === '/api/data-connections') {
        body = {
          success: true,
          data: [{ id: 'dc-1', name: 'E2E DB', db_type: 'clickhouse', database: 'e2e' }]
        };
      } else if (path === '/api/query/format' || path === '/api/data-explorer/format') {
        body = { success: true, data: { sql: 'SELECT 1' } };
      } else if (path === '/api/query/intellisense') {
        body = { success: true, data: { keywords: [], functions: [] } };
      }
      await route.fulfill({ status: 200, contentType: 'application/json', json: body });
    }
  );
}

test('over-quota query opens the upgrade dialog', async ({ page }) => {
  await stubZitadelAuth(page);
  await mockGateway(page);
  await page.goto('/w/e2e-org/sql-editor', { waitUntil: 'commit' });
  await page
    .getByRole('tablist')
    .getByRole('button', { name: /new sql query/i })
    .click();
  const run = page.getByRole('button', { name: 'Run' }).first();
  await expect(run).toBeVisible({ timeout: 15000 });
  const editor = page.getByRole('textbox', { name: /sql query editor/i });
  await expect(editor).toBeVisible({ timeout: 10000 });
  await editor.fill('SELECT order_id FROM e2e_orders');
  await run.click();
  await expect(page.getByText('Usage limit reached')).toBeVisible({ timeout: 15000 });
  await expect(page.getByText('monthly query allowance').first()).toBeVisible();
  await page.screenshot({ path: 'e2e/screenshots/quota-exceeded-dialog.png' });
  await page.getByRole('button', { name: 'View billing' }).click();
  await expect.poll(() => page.url(), { timeout: 10000 }).toContain('/w/e2e-org/billing');
});
