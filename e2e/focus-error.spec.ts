/**
 * Verify aria-invalid (error state) renders with the same border-color
 * + soft-glow structure as the normal focus state, but in destructive red.
 * Uses the data-sources-dialog Search input with an injected aria-invalid
 * attribute so we exercise the actual className from src/components/ui/input.tsx.
 */

import { test, expect, type Page } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

const OUT_DIR = 'e2e/screenshots';

const PROJECT = {
  id: 'e2e-proj-1',
  orgId: 'e2e-org',
  name: 'E2E Focus Error',
  description: 'Mocked project for focus error screenshots.',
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
  { name: 'redshift', label: 'Redshift', parameters: [] }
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
        body = { success: true, data: [] };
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

async function applyTheme(page: Page, theme: 'light' | 'dark') {
  await page.emulateMedia({ colorScheme: theme });
  await page.evaluate((t) => {
    document.documentElement.dataset.theme = t;
    document.documentElement.classList.toggle('dark', t === 'dark');
  }, theme);
}

test('aria-invalid: error state with red border + soft red glow', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
  });

  await signIn(page);
  await mockGateway(page);

  for (const theme of ['light', 'dark'] as const) {
    await applyTheme(page, theme);

    await page.goto(`/p/${PROJECT.id}/sql-editor`);
    await page.getByRole('button', { name: /add data source/i }).waitFor({ timeout: 30_000 });
    await page.getByRole('button', { name: /add data source/i }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible({ timeout: 10_000 });

    // Navigate to the search step (so an <Input> is mounted with a placeholder).
    const showMore = dialog.getByRole('button', { name: /show more data sources/i });
    await showMore.click();
    const search = dialog.getByPlaceholder('Search data sources');
    await expect(search).toBeVisible({ timeout: 5_000 });

    // Inject the aria-invalid attribute — simulates a validation error
    // without having to drive the form. Exercises the real className
    // from input.tsx.
    await search.evaluate((el) => {
      el.setAttribute('aria-invalid', 'true');
      el.focus();
    });
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${OUT_DIR}/focus-error-${theme}.png` });
    console.log(`[shot] focus-error-${theme}.png`);
  }

  const fatal = errors.filter(
    (e) =>
      e.includes('Minified React error') ||
      e.includes('Uncaught') ||
      e.includes('is not a function') ||
      e.includes('Cannot read properties of undefined')
  );
  expect(fatal, `Unexpected runtime errors:\n${fatal.join('\n')}`).toEqual([]);
});
