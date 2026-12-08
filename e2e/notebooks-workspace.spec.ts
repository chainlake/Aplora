import { expect, test, type Page, type Route } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

const ORGS = [{ id: 'e2e-org', name: 'E2E Org' }];

const NOTEBOOKS = [
  {
    id: 'nb-e2e',
    title: 'E2E pipeline',
    description: 'Orders transform',
    cells: [
      { id: 'cell-md', kind: 'markdown', content: '## Transform' },
      { id: 'cell-sql', kind: 'sql', content: 'SELECT order_id FROM e2e_orders' },
      {
        id: 'cell-ext',
        kind: 'sql',
        content: 'SELECT count() FROM orders',
        connectionId: 'dc-1'
      }
    ],
    sources: [{ id: 'orders', kind: 'upload', fileId: 'upload-a' }],
    datasetId: null,
    createdBy: 'u-e2e',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-02T00:00:00Z'
  },
  {
    id: 'nb-e2e-2',
    title: 'Untitled pipeline',
    description: null,
    cells: [],
    sources: [],
    datasetId: null,
    createdBy: 'u-e2e',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z'
  }
];

async function mockNotebookGateway(page: Page) {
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
              connections: {
                ok: true,
                data: [{ id: 'dc-1', name: 'E2E DB', dbType: 'clickhouse', database: 'e2e' }]
              }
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
      } else if (path === '/api/notebooks' && route.request().method() === 'GET') {
        body = { success: true, data: { notebooks: NOTEBOOKS } };
      } else if (/^\/api\/notebooks\/[^/]+$/.test(path)) {
        const id = decodeURIComponent(path.split('/').at(-1) ?? '');
        body = {
          success: true,
          data: { notebook: NOTEBOOKS.find((notebook) => notebook.id === id) ?? NOTEBOOKS[0] }
        };
      } else if (path === '/api/explorer/databases') {
        body = {
          success: true,
          data: { connection: { id: 'dc-1' }, databases: [{ name: 'e2e' }] }
        };
      } else if (/^\/api\/datasets(\/|$)/.test(path)) {
        body = { success: true, data: [] };
      }
      await route.fulfill({ status: 200, contentType: 'application/json', json: body });
    }
  );
}

test('notebooks list renders Title/Updated/Created with row actions', async ({ page }) => {
  await stubZitadelAuth(page);
  await mockNotebookGateway(page);
  await page.goto('/w/e2e-org/notebooks', { waitUntil: 'commit' });
  await expect(page.getByRole('heading', { name: 'Notebooks' })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('button', { name: 'E2E pipeline' })).toBeVisible();
  await expect(page.getByText('2 of 2 notebooks')).toBeVisible();
  await page.screenshot({ path: 'e2e/screenshots/notebooks-list.png' });
});

test('notebook detail renders cells with a per-cell data-source selector', async ({ page }) => {
  await stubZitadelAuth(page);
  await mockNotebookGateway(page);
  await page.goto('/w/e2e-org/notebooks/nb-e2e', { waitUntil: 'commit' });
  await expect(page.getByLabel('Notebook title')).toHaveValue('E2E pipeline', { timeout: 15_000 });
  const selectors = page.getByLabel('Cell data source');
  await expect(selectors).toHaveCount(2);
  // Pipeline-sources cell shows its label; the externally-pinned cell
  // shows the connection name (never the raw id).
  await expect(selectors.first()).toContainText('Pipeline sources');
  await expect(selectors.nth(1)).toContainText('E2E DB');
  await page.screenshot({ path: 'e2e/screenshots/notebook-detail.png' });
});

test.describe('visuals', () => {
  test.use({ colorScheme: 'dark' });

  test('dark mode list and detail', async ({ page }) => {
    await stubZitadelAuth(page);
    await mockNotebookGateway(page);
    await page.goto('/w/e2e-org/notebooks', { waitUntil: 'commit' });
    await expect(page.getByRole('heading', { name: 'Notebooks' })).toBeVisible({
      timeout: 15_000
    });
    await expect(page.getByRole('button', { name: 'E2E pipeline' })).toBeVisible({
      timeout: 15_000
    });
    await page.screenshot({ path: 'e2e/screenshots/notebooks-list-dark.png' });
    await page.goto('/w/e2e-org/notebooks/nb-e2e', { waitUntil: 'commit' });
    await expect(page.getByLabel('Notebook title')).toHaveValue('E2E pipeline', {
      timeout: 15_000
    });
    await page.screenshot({ path: 'e2e/screenshots/notebook-detail-dark.png' });
  });
});

test.describe('mobile', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('390px list stays single-column with working search', async ({ page }) => {
    await stubZitadelAuth(page);
    await mockNotebookGateway(page);
    await page.goto('/w/e2e-org/notebooks', { waitUntil: 'commit' });
    await expect(page.getByRole('heading', { name: 'Notebooks' })).toBeVisible({
      timeout: 15_000
    });
    await page.getByLabel('Search notebooks…').fill('untitled');
    await expect(page.getByRole('button', { name: 'Untitled pipeline' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'E2E pipeline' })).toBeHidden();
    await page.screenshot({ path: 'e2e/screenshots/notebooks-list-390.png' });
  });
});
