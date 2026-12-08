import { expect, test, type Page, type Route } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

/**
 * Plan 006 console surface: the semantic tab offers time bucketing only
 * when a declared dimension maps to the model's time column, and sends it
 * as `timeDimensions` (the plain time dimension leaves `dimensions` so the
 * column is grouped exactly once).
 */

const MODEL = {
  id: 'mo-1',
  orgId: 'e2e-org',
  name: 'Orders Model',
  source: 'manual',
  baseTable: 'public.orders',
  primaryKey: 'id',
  timeColumn: 'created_at',
  dimensions: [
    { name: 'status', column: 'status', type: 'varchar', description: '' },
    { name: 'created_on', column: 'created_at', type: 'date', description: '' }
  ],
  dataConnectionId: 'dc-1',
  createdBy: 'u-e2e',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-02T00:00:00Z',
  scope: 'personal',
  sharedWithUsers: []
};

const METRICS = [
  {
    id: 'me-1',
    orgId: 'e2e-org',
    modelId: 'mo-1',
    name: 'Total amount',
    aggregation: 'sum',
    expression: 'amount',
    formula: null,
    source: 'manual',
    createdBy: 'u-e2e',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-02T00:00:00Z'
  }
];

const requests: Array<{ method: string; path: string; body: unknown }> = [];

async function mockGateway(page: Page) {
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route: Route) => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      const method = route.request().method();
      let body: unknown = null;
      try {
        body = route.request().postDataJSON();
      } catch {
        body = null;
      }
      if (!path.startsWith('/api/bootstrap') && !path.startsWith('/api/auth/')) {
        requests.push({ method, path, body });
      }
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
      if (path === '/api/models/mo-1') return ok(MODEL);
      if (path === '/api/models/mo-1/dependents') return ok({ count: 0, byType: [] });
      if (path === '/api/metrics' || path.startsWith('/api/metrics?')) return ok(METRICS);
      if (path === '/api/relationships' && url.searchParams.get('modelId') === 'mo-1')
        return ok([]);
      if (path === '/api/data-connections') {
        return ok([{ id: 'dc-1', name: 'Warehouse', db_type: 'clickhouse' }]);
      }
      if (path === '/api/slayer/models/mo-1') {
        return ok({
          chainlake: { modelId: 'mo-1', connectionId: 'dc-1' },
          slayer: { name: 'Orders Model', data_source: 'ds', columns: [], measures: [] },
          joinedFields: []
        });
      }
      if (path === '/api/slayer/query' && method === 'POST') {
        return ok({
          sql: 'SELECT bucketed_month AS "bucketed_month" FROM public.orders',
          columns: ['v']
        });
      }
      return ok([]);
    }
  );
}

test.beforeEach(() => {
  requests.length = 0;
});

test('semantic tab time bucketing sends timeDimensions without the plain time dim', async ({
  page
}) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await stubZitadelAuth(page);
  await mockGateway(page);
  await page.goto('/w/e2e-org/models/mo-1?tab=semantic', { waitUntil: 'commit' });
  await expect(page.getByText('Total amount').first()).toBeVisible({ timeout: 15000 });

  // The bucketing control exists because a dimension maps to timeColumn.
  const bucket = page.getByLabel(/Time bucketing/);
  await expect(bucket).toBeVisible();
  await page.getByText('Total amount').first().click();
  await bucket.selectOption('month');

  await page.getByRole('button', { name: /Preview SQL/ }).click();
  await expect(page.getByText('bucketed_month', { exact: false }).first()).toBeVisible({
    timeout: 10000
  });

  const previewCall = requests.find(
    (r) => r.path === '/api/slayer/query' && (r.body as Record<string, unknown>)?.execute !== true
  );
  expect(previewCall).toBeTruthy();
  const sent = previewCall!.body as Record<string, unknown>;
  expect(sent.timeDimensions).toEqual([{ dimension: 'created_on', granularity: 'month' }]);
  // The plain time dimension leaves `dimensions` so the column groups once.
  expect(sent.dimensions as string[]).not.toContain('created_on');
  expect(errors).toEqual([]);
});
