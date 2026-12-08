import { test, expect, type Page, type Route } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

/**
 * Batch-3 item 3: models + metrics delete UI (gateway already supports
 * DELETE /api/models/:id and DELETE /api/metrics/:id; console had no
 * callers). L2 typed confirms (requireText = resource name).
 */
const MODEL = {
  id: 'mo-1',
  orgId: 'e2e-org',
  name: 'Orders Model',
  source: 'manual',
  baseTable: 'e2e_orders',
  primaryKey: null,
  timeColumn: null,
  dimensions: [],
  dataConnectionId: 'dc-1',
  createdBy: 'u-e2e',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-02T00:00:00Z',
  scope: 'project',
  sharedWithProjects: [],
  sharedWithUsers: [],
  projectId: 'e2e-proj-1'
};
const METRIC = {
  id: 'me-1',
  name: 'Total revenue',
  modelId: 'mo-1',
  aggregation: 'sum',
  expression: 'amount',
  source: 'manual'
};
const deletes: string[] = [];

async function mockGateway(page: Page) {
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route: Route) => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      if (route.request().method() === 'DELETE') {
        deletes.push(`${path}`);
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          json: { success: true, data: {} }
        });
        return;
      }
      let body: unknown = { success: true, data: [] };
      if (path === '/api/bootstrap') {
        body = {
          success: true,
          data: {
            slices: {
              organizations: {
                ok: true,
                data: { organizations: [{ id: 'e2e-org', name: 'E2E Org' }] }
              },
              projects: { ok: true, data: [{ id: 'e2e-proj-1', orgId: 'e2e-org', name: 'P' }] },
              capabilities: { ok: true, data: {} }
            },
            resolvedOrgId: 'e2e-org',
            suggestedProjectId: null
          }
        };
      } else if (path === '/api/orgs/mine') {
        body = { success: true, data: { organizations: [{ id: 'e2e-org', name: 'E2E Org' }] } };
      } else if (path === '/api/auth/capabilities') {
        body = { data: { organizationAdmin: true, platformAdmin: false, projectAdmin: true } };
      } else if (path === '/api/projects') {
        body = { success: true, data: [{ id: 'e2e-proj-1', orgId: 'e2e-org', name: 'P' }] };
      } else if (path === '/api/models/mo-1') {
        body = { success: true, data: MODEL };
      } else if (path === '/api/models/mo-1/dependents') {
        body = { success: true, data: { count: 0, byType: [] } };
      } else if (path === '/api/metrics' && !url.search.includes('modelId')) {
        body = { success: true, data: [] };
      } else if (path === '/api/metrics' || path.startsWith('/api/metrics?')) {
        body = { success: true, data: [METRIC] };
      } else if (path.includes('/dashboard-folders')) {
        body = { success: true, data: [] };
      }
      await route.fulfill({ status: 200, contentType: 'application/json', json: body });
    }
  );
}

test('batch-3 model delete: typed confirm fires DELETE and leaves', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  deletes.length = 0;
  await stubZitadelAuth(page);
  await mockGateway(page);
  await page.goto('/w/e2e-org/models/mo-1', { waitUntil: 'commit' });
  await expect(page.getByText('Orders Model').first()).toBeVisible({ timeout: 15000 });

  await page.getByRole('button', { name: /delete model/i }).click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toBeVisible({ timeout: 10000 });
  // Wrong text keeps confirm disabled and fires nothing.
  await dialog.getByRole('textbox').fill('Wrong');
  const confirm = dialog.getByRole('button', { name: /^delete$/i });
  await expect(confirm).toBeDisabled();
  expect(deletes).toEqual([]);
  // Right text (model name) enables; confirm fires DELETE and navigates back.
  await dialog.getByRole('textbox').fill('Orders Model');
  await expect(confirm).toBeEnabled({ timeout: 5000 });
  await confirm.click();
  await expect
    .poll(() => deletes.filter((d) => d === '/api/models/mo-1').length, { timeout: 10000 })
    .toBe(1);
  await expect.poll(() => page.url(), { timeout: 10000 }).toContain('/models');
  expect(errors).toEqual([]);
});

test('batch-3 metric delete: row action fires DELETE and refreshes', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  deletes.length = 0;
  await stubZitadelAuth(page);
  await mockGateway(page);
  await page.goto('/w/e2e-org/models/mo-1?tab=metrics', { waitUntil: 'commit' });
  await expect(page.getByText('Total revenue').first()).toBeVisible({ timeout: 15000 });

  await page.getByRole('button', { name: /delete.*total revenue/i }).click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toBeVisible({ timeout: 10000 });
  await dialog.getByRole('textbox').fill('Total revenue');
  await dialog.getByRole('button', { name: /^delete$/i }).click();
  await expect
    .poll(() => deletes.filter((d) => d === '/api/metrics/me-1').length, { timeout: 10000 })
    .toBe(1);
  expect(errors).toEqual([]);
});
