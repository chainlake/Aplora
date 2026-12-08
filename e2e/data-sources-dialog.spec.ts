/**
 * Smoke test for the Add Data Source dialog.
 *
 * v3 redesign verification — guards against React #130 / #31 / #418 by
 * driving the dialog through every step (browse → connect, browse → search
 * → connect) and confirming key DOM markers render without runtime errors.
 *
 * Reuses the Zitadel stub session + Gateway mock pattern from
 * `screenshots.spec.ts`. Run with `npx playwright test e2e/data-sources-dialog.spec.ts`.
 */

import { test, expect, type Page } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

const PROJECT = {
  id: 'e2e-proj-1',
  orgId: 'e2e-org',
  name: 'E2E Data Sources',
  description: 'Mocked project for data-sources smoke.',
  createdAt: '2024-01-01T00:00:00Z',
  updatedAt: '2024-01-01T00:00:00Z',
  createdBy: 'e2e-user',
  memberCount: 1,
  dashboardCount: 0,
  threadCount: 0,
  isDefault: 1,
  isDisabled: 0
};

const CONNECTOR_TYPES = [
  { name: 'clickhouse', label: 'ClickHouse', parameters: [] },
  { name: 'bigquery', label: 'BigQuery', parameters: [] },
  { name: 'duckdb', label: 'DuckDB', parameters: [] },
  { name: 'postgres', label: 'Postgres', parameters: [] },
  { name: 'mysql', label: 'MySQL', parameters: [] },
  { name: 'mssql', label: 'SQL Server', parameters: [] },
  { name: 'snowflake', label: 'Snowflake', parameters: [] },
  { name: 'redshift', label: 'Redshift', parameters: [] },
  { name: 'mongodb', label: 'MongoDB', parameters: [] },
  { name: 'redis', label: 'Redis', parameters: [] }
];

const CONNECTIONS: unknown[] = [
  {
    id: 'conn-1',
    name: 'Analytics Clickhouse',
    db_type: 'clickhouse',
    project_id: null,
    scope: 'org',
    shared_with_users: ['alice', 'bob'],
    shared_with_projects: [],
    created_by: 'e2e-user',
    config: {
      host: '127.0.0.1',
      port: '8123',
      user: 'default',
      password: '',
      database: 'default'
    }
  }
];

const SAMPLE_PARAMETERS = [
  { name: 'host', type: 'string', label: 'Host', required: true, default: '127.0.0.1' },
  { name: 'port', type: 'int', label: 'Port', required: true, default: '8123' },
  { name: 'user', type: 'string', label: 'Username', required: true, default: 'default' },
  {
    name: 'password',
    type: 'string',
    label: 'Password',
    required: false,
    tags: ['privacy'],
    default: ''
  }
];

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
        body = { success: true, data: CONNECTOR_TYPES };
      } else if (path === '/api/data-connections') {
        body = { success: true, data: CONNECTIONS };
      } else if (path === '/api/connectors/test') {
        body = { success: true, data: { ok: true } };
      } else if (path === '/api/connectors/types/clickhouse') {
        // not used; the dialog uses static CONNECTOR_DESCRIPTIONS on the frontend
        body = { success: true, data: SAMPLE_PARAMETERS };
      }

      await route.fulfill({ status: 200, contentType: 'application/json', json: body });
    }
  );
}

async function signIn(page: Page) {
  // Zitadel-era stub: seed the OIDC session so the app boots authenticated
  // without any external auth service (replaces @clerk/testing).
  await stubZitadelAuth(page);
}

test('add data source dialog: open → browse → connect → back (no runtime errors)', async ({
  page
}) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
  });

  await signIn(page);
  await mockGateway(page);

  // Navigate into a project explorer; the data-sources dialog is launched
  // from the explorer sidebar's bottom action bar.
  await page.goto(`/p/${PROJECT.id}/sql-editor`);
  await page.locator('.app-sidebar-item').first().waitFor({ timeout: 25_000 });

  // ── Open the dialog ────────────────────────────────────────────────────
  await page.getByRole('button', { name: /add data source/i }).click();

  // Dialog should appear with title "Add data source".
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible({ timeout: 10_000 });
  await expect(dialog.getByText('Add data source', { exact: true })).toBeVisible();

  // POPULAR section must list at least one connector (we mocked 10).
  const popularList = dialog.locator('ul').first();
  await expect(popularList.locator('li')).not.toHaveCount(0);

  // The first row label must render — guards against Icons.box / Icons.plus
  // typos (the v2 #130 regression came from an undefined icon component).
  const firstRow = popularList.locator('li').first();
  await expect(firstRow).toBeVisible();

  // ── Click first popular row → connect step ────────────────────────────
  await firstRow.locator('button').click();
  await expect(dialog.getByText(/^Connect to /)).toBeVisible({ timeout: 5_000 });

  // Configure step is a single-column form (v3 dropped the 2-col layout).
  // For our mocked clickhouse we don't return parameters, so the body shows
  // only the Display name field — but the form container must exist.
  await expect(dialog.getByText('Display name')).toBeVisible();

  // ── Back to browse ─────────────────────────────────────────────────────
  await dialog.getByRole('button', { name: /^Back$/ }).click();
  await expect(dialog.getByText('Add data source', { exact: true })).toBeVisible();

  // ── Show more → search step ───────────────────────────────────────────
  await dialog.getByRole('button', { name: /show more data sources/i }).click();
  await expect(dialog.getByText('Search data sources', { exact: true })).toBeVisible({
    timeout: 5_000
  });
  const searchInput = dialog
    .getByRole('searchbox')
    .or(dialog.getByPlaceholder('Search data sources'));
  await expect(searchInput).toBeFocused();

  // Type a query that matches Postgres (in our mock) and click the result.
  await searchInput.fill('post');
  const postgresRow = dialog.locator('li').filter({ hasText: 'Postgres' }).first();
  await expect(postgresRow).toBeVisible();
  await postgresRow.locator('button').click();

  // We should land in the connect step, with `from: 'search'` so Back returns
  // to search (not browse). The title is "Connect to Postgres".
  await expect(dialog.getByText(/^Connect to Postgres$/)).toBeVisible({ timeout: 5_000 });

  // Back should return to search with the query preserved.
  await dialog.getByRole('button', { name: /^Back$/ }).click();
  await expect(dialog.getByText('Search data sources', { exact: true })).toBeVisible();
  await expect(searchInput).toHaveValue('post');

  // ── Close the dialog ──────────────────────────────────────────────────
  await dialog.getByRole('button', { name: /close/i }).click();
  await expect(dialog).toBeHidden({ timeout: 5_000 });

  // ── Assertions on runtime errors ──────────────────────────────────────
  // No React #130, no uncaught exceptions, no console errors during the
  // full browse / connect / search round-trip.
  const fatal = errors.filter(
    (e) =>
      e.includes('Minified React error') ||
      e.includes('Uncaught') ||
      e.includes('is not a function') ||
      e.includes('Cannot read properties of undefined')
  );
  expect(fatal, `Unexpected runtime errors:\n${fatal.join('\n')}`).toEqual([]);
});

/**
 * Per-row actions smoke (v3 redesign). Verifies that opening the "⋮" menu
 * on a connected row surfaces the Edit / Shared with users / Delete
 * actions, and that clicking Shared with users opens the new independent
 * Dialog (not the old inline popover mini-panel). Edit and Delete paths
 * are gated on gateway endpoints we don't want this smoke to assume, so
 * we just confirm their menu rows render in the expected order.
 *
 * The Create-flow smoke above already covers the no-React-#130 guarantee
 * for the dialog's child components; this one focuses on the per-row
 * popover and the new `ShareConnectionDialog`.
 */
test('data sources: row actions menu opens share dialog (no runtime errors)', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
  });

  await signIn(page);
  await mockGateway(page);

  await page.goto(`/p/${PROJECT.id}/sql-editor`);
  await page.locator('.app-sidebar-item').first().waitFor({ timeout: 25_000 });

  // Open the Add data source dialog. The Connected group will show our
  // single mocked connection, with a "⋮" manage button on the right.
  await page.getByRole('button', { name: /add data source/i }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible({ timeout: 10_000 });

  // ── Open the "⋮" menu on the connection row ──────────────────────────
  const manageButton = dialog.getByRole('button', { name: 'Manage connection' }).first();
  await expect(manageButton).toBeVisible();
  await manageButton.click();

  // The popover is portalled to document.body, so it lives outside `dialog`.
  // Use the data-slot attribute the shared Popover primitive sets on its
  // content element.
  const popover = page.locator('[data-slot="popover-content"]').filter({ hasText: 'Edit' });
  await expect(popover).toBeVisible({ timeout: 5_000 });
  await expect(popover.getByRole('button', { name: /^Edit$/ })).toBeVisible();
  await expect(popover.getByRole('button', { name: /Shared with users/i })).toBeVisible();
  await expect(popover.getByRole('button', { name: /Delete/i })).toBeVisible();

  // Delete is rendered as a disabled button (gateway endpoint is missing —
  // see the comment in `data-sources-dialog.tsx` and the delivery notes).
  await expect(popover.getByRole('button', { name: /Delete/i })).toBeDisabled();

  // ── Click "Shared with users" → independent Dialog opens ──────────────
  await popover.getByRole('button', { name: /Shared with users/i }).click();
  // The popover must close when the share dialog opens — verify by checking
  // the new dialog (the popover is portalled away so we re-scope).
  const shareDialog = page.getByRole('dialog').filter({ hasText: 'Shared with users' });
  await expect(shareDialog).toBeVisible({ timeout: 5_000 });
  await expect(shareDialog.getByText('Analytics Clickhouse')).toBeVisible();
  // The mocked connection already has alice + bob shared with it.
  await expect(shareDialog.getByText('alice')).toBeVisible();
  await expect(shareDialog.getByText('bob')).toBeVisible();

  // Close the share dialog.
  await shareDialog.getByRole('button', { name: /close/i }).click();
  await expect(shareDialog).toBeHidden();

  // ── Final runtime-error assertions ────────────────────────────────────
  const fatal = errors.filter(
    (e) =>
      e.includes('Minified React error') ||
      e.includes('Uncaught') ||
      e.includes('is not a function') ||
      e.includes('Cannot read properties of undefined')
  );
  expect(fatal, `Unexpected runtime errors:\n${fatal.join('\n')}`).toEqual([]);
});
