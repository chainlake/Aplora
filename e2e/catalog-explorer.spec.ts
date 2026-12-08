import { expect, test, type Page, type Route } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

const ORGS = [{ id: 'e2e-org', name: 'E2E Org', role: 'org:admin' }];

const TREE = {
  catalogs: [
    {
      name: 'chainlake',
      kind: 'system',
      description: 'Managed workspace assets.',
      connectionId: null,
      schemas: [
        {
          name: 'datasets',
          objects: [
            {
              name: 'Revenue',
              kind: 'table',
              fqn: 'chainlake.datasets.Revenue',
              source: { type: 'dataset', id: 'ds-1' }
            }
          ],
          lazy: false,
          database: null,
          schema: 'datasets'
        },
        {
          name: 'metrics',
          objects: [
            {
              name: 'Orders',
              kind: 'model',
              fqn: 'chainlake.metrics.Orders',
              source: { type: 'model', id: 'm-1' }
            },
            {
              name: 'Total revenue',
              kind: 'metric',
              fqn: 'chainlake.metrics.Total revenue',
              source: { type: 'metric', id: 'met-1' },
              parent: { type: 'model', id: 'm-1' }
            }
          ],
          lazy: false,
          database: null,
          schema: 'metrics'
        }
      ]
    },
    {
      name: 'volume',
      kind: 'system',
      description: 'Workspace files (R2).',
      connectionId: null,
      schemas: [{ name: '', objects: null, lazy: true, database: null, schema: null }]
    },
    {
      name: 'Orders PG',
      kind: 'foreign',
      description: 'postgresql connection (read-only)',
      connectionId: 'dc-1',
      schemas: [
        {
          name: 'analytics',
          objects: null,
          lazy: true,
          database: 'analytics',
          schema: null
        }
      ]
    }
  ]
};

const SEARCH_REV = {
  items: [
    {
      kind: 'table',
      fqn: 'chainlake.datasets.Revenue',
      catalog: 'chainlake',
      schema: 'datasets',
      database: null,
      name: 'Revenue',
      description: 'Monthly revenue',
      owner: 'u-e2e',
      updatedAt: '2026-01-02T00:00:00Z',
      source: { type: 'dataset', id: 'ds-1' },
      flags: { readOnly: true, queryable: true }
    },
    {
      kind: 'metric',
      fqn: 'chainlake.metrics.Total revenue',
      catalog: 'chainlake',
      schema: 'metrics',
      database: null,
      name: 'Total revenue',
      description: null,
      owner: 'u-e2e',
      updatedAt: '2026-01-02T00:00:00Z',
      source: { type: 'metric', id: 'met-1' },
      parent: { type: 'model', id: 'm-1' },
      flags: { readOnly: false, queryable: true }
    }
  ],
  truncated: false
};

const DATASET = {
  id: 'ds-1',
  orgId: 'e2e-org',
  name: 'Revenue',
  description: 'Monthly revenue',
  currentVersionId: 'v-1',
  status: 'ready',
  createdBy: 'u-e2e',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-02T00:00:00Z',
  versions: [
    {
      id: 'v-1',
      datasetId: 'ds-1',
      versionNumber: 1,
      schema: [{ name: 'amount', type: 'BIGINT' }],
      rowCount: 9,
      status: 'ready',
      createdBy: 'u-e2e',
      createdAt: '2026-01-02T00:00:00Z'
    }
  ]
};

async function mockCatalogGateway(page: Page) {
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
              agentModels: { ok: true, data: [] },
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
      } else if (path === '/api/catalog/tree') {
        body = { success: true, data: { catalogs: TREE.catalogs } };
      } else if (path === '/api/catalog/search') {
        body = {
          success: true,
          data: url.searchParams.get('q') === 'rev' ? SEARCH_REV : { items: [], truncated: false }
        };
      } else if (path === '/api/datasets/ds-1') {
        body = { success: true, data: DATASET };
      } else if (path === '/api/models/m-1') {
        body = {
          success: true,
          data: {
            id: 'm-1',
            name: 'Orders',
            description: null,
            baseTable: 'default.orders',
            dimensions: [],
            metrics: []
          }
        };
      } else if (path === '/api/volumes/folders') {
        body = { success: true, data: { folders: [] } };
      } else if (path === '/api/knowledge/files') {
        body = {
          success: true,
          data: {
            files: [],
            summary: { total: 0, processing: 0, failed: 0, storageBytes: 0 },
            total: 0
          }
        };
      }
      await route.fulfill({ status: 200, contentType: 'application/json', json: body });
    }
  );
}

test('catalog explorer shows system and foreign catalogs with FQN detail', async ({ page }) => {
  await stubZitadelAuth(page);
  await mockCatalogGateway(page);
  await page.goto('/w/e2e-org/catalog', { waitUntil: 'commit' });

  // System + foreign catalogs render from the unified tree.
  await expect(page.getByText('chainlake', { exact: true }).first()).toBeVisible({
    timeout: 15_000
  });
  await expect(page.getByText('Orders PG', { exact: true })).toBeVisible();
  await expect(page.getByText('volume', { exact: true })).toBeVisible();

  // Managed object opens its detail with the FQN shown and copyable.
  await page.getByRole('button', { name: 'Revenue', exact: true }).click();
  await expect(page).toHaveURL(/datasetId=ds-1/, { timeout: 15_000 });
  await expect(page.getByText('chainlake.datasets.Revenue').first()).toBeVisible();
  await page.screenshot({ path: 'e2e/screenshots/catalog-explorer.png' });
});

test('catalog search finds assets across branches and navigates', async ({ page }) => {
  await stubZitadelAuth(page);
  await mockCatalogGateway(page);
  await page.goto('/w/e2e-org/catalog', { waitUntil: 'commit' });
  await expect(page.getByText('chainlake', { exact: true }).first()).toBeVisible({
    timeout: 15_000
  });

  await page.getByPlaceholder('Search databases, tables, files').fill('rev');
  await expect(page.getByText('Catalog results')).toBeVisible({ timeout: 15_000 });
  await page
    .getByRole('button', { name: /Total revenue/ })
    .first()
    .click();
  // Metric results land on the owning model.
  await expect(page).toHaveURL(/modelId=m-1/, { timeout: 15_000 });
  await expect(page.getByRole('heading', { name: 'Orders' })).toBeVisible({ timeout: 15_000 });
});

test.describe('visuals', () => {
  test.use({ colorScheme: 'dark' });

  test('dark mode explorer', async ({ page }) => {
    await stubZitadelAuth(page);
    await mockCatalogGateway(page);
    await page.goto('/w/e2e-org/catalog', { waitUntil: 'commit' });
    await expect(page.getByText('chainlake', { exact: true }).first()).toBeVisible({
      timeout: 15_000
    });
    await page.screenshot({ path: 'e2e/screenshots/catalog-explorer-dark.png' });
  });
});

test.describe('tablet', () => {
  test.use({ viewport: { width: 768, height: 1024 } });

  test('768px explorer', async ({ page }) => {
    await stubZitadelAuth(page);
    await mockCatalogGateway(page);
    await page.goto('/w/e2e-org/catalog', { waitUntil: 'commit' });
    await expect(page.getByText('chainlake', { exact: true }).first()).toBeVisible({
      timeout: 15_000
    });
    await page.screenshot({ path: 'e2e/screenshots/catalog-explorer-768.png' });
  });
});

test.describe('mobile', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('390px explorer', async ({ page }) => {
    await stubZitadelAuth(page);
    await mockCatalogGateway(page);
    await page.goto('/w/e2e-org/catalog', { waitUntil: 'commit' });
    await expect(page.getByText('chainlake', { exact: true }).first()).toBeVisible({
      timeout: 15_000
    });
    await page.screenshot({ path: 'e2e/screenshots/catalog-explorer-390.png' });
  });
});
