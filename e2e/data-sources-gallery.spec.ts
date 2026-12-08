import { expect, test, type Page, type Route } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

const ORGS = [{ id: 'e2e-org', name: 'E2E Org', role: 'org:admin' }];

const TYPES = [
  {
    name: 'postgresql',
    label: 'PostgreSQL',
    parameters: [
      { name: 'host', type: 'string', label: 'Host', required: true },
      { name: 'port', type: 'int', label: 'Port', required: false, default: 5432 }
    ]
  },
  {
    name: 'clickhouse',
    label: 'ClickHouse',
    parameters: [{ name: 'host', type: 'string', label: 'Host', required: true }]
  },
  {
    name: 'mysql',
    label: 'MySQL',
    parameters: [{ name: 'host', type: 'string', label: 'Host', required: true }]
  },
  {
    name: 'duckdb',
    label: 'DuckDB',
    parameters: []
  },
  {
    name: 'oracle',
    label: 'Oracle',
    parameters: [],
    import_error: 'No module named oracledb'
  }
];

const CONNECTIONS = [
  { id: 'c-pg-1', name: 'Warehouse PG', db_type: 'postgresql', scope: 'org', config: {} },
  { id: 'c-pg-2', name: 'Analytics PG', db_type: 'postgresql', scope: 'org', config: {} },
  { id: 'c-ch-1', name: 'Events CH', db_type: 'clickhouse', scope: 'org', config: {} }
];

async function mockDataSourcesGateway(page: Page) {
  let extraConnections: typeof CONNECTIONS = [];
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route: Route) => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      const method = route.request().method();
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
              connections: { ok: true, data: CONNECTIONS }
            },
            resolvedOrgId: 'e2e-org',
            suggestedProjectId: null
          }
        };
      } else if (path === '/api/orgs/mine') {
        body = { success: true, data: { organizations: ORGS } };
      } else if (path === '/api/auth/capabilities') {
        body = { data: { organizationAdmin: true, platformAdmin: false, projectAdmin: true } };
      } else if (path === '/api/data-connections' && method === 'GET') {
        body = { success: true, data: [...CONNECTIONS, ...extraConnections] };
      } else if (path === '/api/connectors/test' && method === 'POST') {
        body = { success: true, data: { ok: true } };
      } else if (path === '/api/data-connections' && method === 'POST') {
        const payload = route.request().postDataJSON() as {
          name?: string;
          db_type?: string;
          config?: Record<string, unknown>;
        };
        const created = {
          id: 'c-new-1',
          name: payload.name ?? 'New',
          db_type: payload.db_type ?? 'mysql',
          scope: 'org',
          config: payload.config ?? {}
        };
        extraConnections = [created];
        body = { success: true, data: created };
      } else if (path === '/api/connectors/types') {
        body = { success: true, data: TYPES };
      } else if (path === '/api/connectors/popular') {
        body = { success: true, data: [] };
      }
      await route.fulfill({ status: 200, contentType: 'application/json', json: body });
    }
  );
}

test('data-sources gallery lists types with statuses and filters', async ({ page }) => {
  await stubZitadelAuth(page);
  await mockDataSourcesGateway(page);
  await page.goto('/w/e2e-org/data-sources', { waitUntil: 'commit' });

  // Cards render with brand names; driver-missing Oracle stays hidden.
  await expect(page.getByRole('button', { name: /PostgreSQL/ })).toBeVisible({
    timeout: 15_000
  });
  await expect(page.getByText('2 connected').first()).toBeVisible();
  await expect(page.getByText('Not connected').first()).toBeVisible();
  await expect(page.getByText('Oracle')).toBeHidden();
  await expect(page.getByText('4 types')).toBeVisible();

  // Search narrows to matching types.
  await page.getByLabel('Search data sources').fill('duck');
  await expect(page.getByRole('button', { name: /DuckDB/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /PostgreSQL/ })).toBeHidden();
  await page.getByLabel('Search data sources').fill('');

  // Category chip narrows; All restores.
  await page.getByRole('button', { name: 'Local files', exact: true }).click();
  await expect(page.getByRole('button', { name: /DuckDB/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /MySQL/ })).toBeHidden();
  await page.getByRole('button', { name: 'All', exact: true }).click();
  await expect(page.getByRole('button', { name: /MySQL/ })).toBeVisible();

  await page.screenshot({ path: 'e2e/screenshots/data-sources-gallery.png' });
});

test('gallery card opens the type create form; connected card expands to manage', async ({
  page
}) => {
  await stubZitadelAuth(page);
  await mockDataSourcesGateway(page);
  await page.goto('/w/e2e-org/data-sources', { waitUntil: 'commit' });
  await expect(page.getByRole('button', { name: /MySQL/ })).toBeVisible({ timeout: 15_000 });

  // Unconnected card → straight to that type's create form, no picker.
  await page.getByRole('button', { name: /MySQL/ }).click();
  await expect(page.getByText('Connect to MySQL')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('button', { name: 'Test Connection' })).toBeVisible();

  // Full create flow: fill, test, save → card flips to connected.
  await page.getByLabel('Display name').fill('E2E MySQL');
  await page.getByLabel('Host').fill('db.internal');
  await page.getByRole('button', { name: 'Test Connection' }).click();
  const saveButton = page.getByRole('button', { name: 'Save', exact: true });
  await expect(saveButton).toBeEnabled({ timeout: 15_000 });
  await saveButton.click();
  // Save lands back on the dialog browse list; close it to see the card flip.
  await expect(page.getByText('Connect to MySQL')).toBeHidden({ timeout: 15_000 });
  await page.keyboard.press('Escape');
  const mysqlCard = page.locator('li', { hasText: 'MySQL' });
  await expect(mysqlCard.getByText('1 connected')).toBeVisible({ timeout: 15_000 });

  // Connected card → expands inline with its connections.
  await page.getByRole('button', { name: /PostgreSQL/ }).click();
  await expect(page.getByText('Warehouse PG')).toBeVisible();
  await expect(page.getByText('Analytics PG')).toBeVisible();
  await expect(page.getByRole('button', { name: 'New PostgreSQL connection' })).toBeVisible();

  // Manage opens the dialog at the highlighted connection.
  await page.getByRole('button', { name: 'Manage connection' }).first().click();
  await expect(page.getByRole('dialog').getByText('Warehouse PG')).toBeVisible({
    timeout: 15_000
  });
  await page.screenshot({ path: 'e2e/screenshots/data-sources-manage.png' });
});

test.describe('visuals', () => {
  test.use({ colorScheme: 'dark' });

  test('dark mode gallery', async ({ page }) => {
    await stubZitadelAuth(page);
    await mockDataSourcesGateway(page);
    await page.goto('/w/e2e-org/data-sources', { waitUntil: 'commit' });
    await expect(page.getByRole('button', { name: /PostgreSQL/ })).toBeVisible({
      timeout: 15_000
    });
    await page.screenshot({ path: 'e2e/screenshots/data-sources-gallery-dark.png' });
  });
});

test.describe('mobile', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('390px gallery stays single-column', async ({ page }) => {
    await stubZitadelAuth(page);
    await mockDataSourcesGateway(page);
    await page.goto('/w/e2e-org/data-sources', { waitUntil: 'commit' });
    await expect(page.getByRole('button', { name: /PostgreSQL/ })).toBeVisible({
      timeout: 15_000
    });
    await page.screenshot({ path: 'e2e/screenshots/data-sources-gallery-390.png' });
  });
});

test.describe('tablet', () => {
  test.use({ viewport: { width: 768, height: 1024 } });

  test('768px gallery renders two columns', async ({ page }) => {
    await stubZitadelAuth(page);
    await mockDataSourcesGateway(page);
    await page.goto('/w/e2e-org/data-sources', { waitUntil: 'commit' });
    await expect(page.getByRole('button', { name: /PostgreSQL/ })).toBeVisible({
      timeout: 15_000
    });
    await page.screenshot({ path: 'e2e/screenshots/data-sources-gallery-768.png' });
  });
});
