import { expect, test, type Page, type Route } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

/**
 * Plan 007: Knowledge table rows flag unreadable/empty tables and deep-link
 * to Data Prep, which preselects the file. Gateway is fully mocked; the
 * spec asserts the badge, the deep link, and the ?fileId= preselect —
 * including that a foreign fileId is silently ignored.
 */

function tableFile(overrides: Record<string, unknown>) {
  return {
    fileId: 'f-ok',
    name: 'orders.csv',
    mime: 'text/csv',
    kind: 'table',
    sizeBytes: 12,
    usageMode: 'query',
    status: 'ready',
    stage: null,
    chunkCount: 0,
    rowCount: 12,
    pages: null,
    error: null,
    isEphemeral: false,
    source: 'knowledge_page',
    updatedAt: '2026-11-01T00:00:00.000Z',
    tags: [],
    visibility: 'project',
    sha256: null,
    sheets: [{ name: 'Sheet1', table: 'orders' }],
    ...overrides
  };
}

const FILES = [
  tableFile({ fileId: 'f-broken', name: 'broken.csv', status: 'failed', sheets: [], rowCount: 0 }),
  tableFile({ fileId: 'f-empty', name: 'empty.csv', rowCount: 0 }),
  tableFile({})
];

async function mockGateway(page: Page) {
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route: Route) => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      const method = route.request().method();
      const ok = (data: unknown, status = 200) =>
        route.fulfill({ status, contentType: 'application/json', json: { success: true, data } });
      if (path === '/api/bootstrap') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          json: {
            success: true,
            data: {
              slices: {
                organizations: {
                  ok: true,
                  data: { organizations: [{ id: 'e2e-org', name: 'E2E Org' }] }
                },
                capabilities: { ok: true, data: {} }
              },
              resolvedOrgId: 'e2e-org',
              suggestedProjectId: null
            }
          }
        });
      }
      if (path === '/api/orgs/mine') {
        return ok({ organizations: [{ id: 'e2e-org', name: 'E2E Org' }] });
      }
      if (path === '/api/auth/capabilities') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          json: { data: { organizationAdmin: true, platformAdmin: false, projectAdmin: true } }
        });
      }
      if (path === '/api/knowledge/files' && method === 'GET') {
        return ok({
          files: FILES,
          summary: { total: 3, processing: 0, failed: 1, storageBytes: 36 },
          total: 3
        });
      }
      if (path === '/api/datasets' && method === 'GET') return ok([]);
      return ok([]);
    }
  );
}

test('unreadable table links to Data Prep and preselects the file', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await stubZitadelAuth(page);
  await mockGateway(page);
  await page.goto('/w/e2e-org/knowledge', { waitUntil: 'commit' });
  await expect(page.getByText('broken.csv').first()).toBeVisible({ timeout: 15000 });

  const row = page.getByRole('row', { name: /broken\.csv/ });
  const link = row.getByRole('link', { name: /Prepare in Data Prep/ });
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute('title', /couldn't be read/);
  await expect(link).toHaveAttribute('href', /\/data-prep\/new\?fileId=f-broken/);
  await link.click();
  await expect(page).toHaveURL(/\/data-prep\/new\?fileId=f-broken/, { timeout: 10000 });
  // The workspace checks the file's source box once its own source list loads.
  await expect(page.getByRole('checkbox', { name: /broken\.csv/ }).first()).toBeChecked({
    timeout: 10000
  });
  expect(errors).toEqual([]);
});

test('empty table is flagged; healthy tables stay quiet', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await stubZitadelAuth(page);
  await mockGateway(page);
  await page.goto('/w/e2e-org/knowledge', { waitUntil: 'commit' });
  await expect(page.getByText('empty.csv').first()).toBeVisible({ timeout: 15000 });

  const emptyRow = page.getByRole('row', { name: /empty\.csv/ });
  await expect(emptyRow.getByRole('link', { name: /Prepare in Data Prep/ })).toBeVisible();

  const healthyRow = page.getByRole('row', { name: /orders\.csv/ });
  await expect(healthyRow.getByRole('link', { name: /Prepare in Data Prep/ })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('knowledge row menu links to the catalog; storage note is visible', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await stubZitadelAuth(page);
  await mockGateway(page);
  await page.goto('/w/e2e-org/knowledge', { waitUntil: 'commit' });
  await expect(page.getByText('orders.csv').first()).toBeVisible({ timeout: 15000 });
  // Volume/Catalog/KB mental model, display-only.
  await expect(page.getByText(/stored as-is/i).first()).toBeVisible();

  const row = page.getByRole('row', { name: /orders\.csv/ });
  await row.getByRole('button', { name: /file actions|row actions/i }).click();
  const catalogItem = page.getByRole('menuitem', { name: /view in catalog/i });
  await expect(catalogItem).toBeVisible({ timeout: 10_000 });
  await catalogItem.click();
  await expect(page).toHaveURL(/\/catalog\?fileId=f-ok/, { timeout: 10_000 });
  await expect(page.getByText('orders.csv').first()).toBeVisible({ timeout: 10_000 });
  expect(errors).toEqual([]);
});

test('foreign fileId param is ignored without error', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await stubZitadelAuth(page);
  await mockGateway(page);
  await page.goto('/w/e2e-org/data-prep/new?fileId=f-foreign', { waitUntil: 'commit' });
  await expect(page.getByText('Private uploads').first()).toBeVisible({ timeout: 15000 });
  await expect(page.getByRole('checkbox').first()).toBeEnabled({ timeout: 10000 });
  expect(
    await page.getByRole('checkbox', { name: /broken\.csv|empty\.csv|orders\.csv/ }).count()
  ).toBeGreaterThan(0);
  for (const box of await page
    .getByRole('checkbox', { name: /broken\.csv|empty\.csv|orders\.csv/ })
    .all()) {
    await expect(box).not.toBeChecked();
  }
  expect(errors).toEqual([]);
});
