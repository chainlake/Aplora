/**
 * One-off focus-style smoke: open the Add Data Source dialog, focus form
 * controls (Input / Select / Button), and capture a focus screenshot for
 * both light and dark themes. Not part of the standing e2e suite — delete
 * after the focus-style change lands.
 */

import { test, expect, type Page, type Locator } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

const OUT_DIR = 'e2e/screenshots';

const PROJECT = {
  id: 'e2e-proj-1',
  orgId: 'e2e-org',
  name: 'E2E Focus Smoke',
  description: 'Mocked project for focus screenshots.',
  createdAt: '2024-01-01T00:00:00Z',
  updatedAt: '2024-01-01T00:00:00Z',
  createdBy: 'e2e-user',
  memberCount: 1,
  dashboardCount: 0,
  threadCount: 0,
  isDefault: 1,
  isDisabled: 0
};

// 8 connectors so the dialog's "Show more" button appears.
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
const CONNECTIONS: unknown[] = [];
const SAMPLE_PARAMETERS = [
  { name: 'host', type: 'string', label: 'Host', required: true, default: '127.0.0.1' },
  { name: 'port', type: 'int', label: 'Port', required: true, default: '8123' }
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

async function applyTheme(page: Page, theme: 'light' | 'dark') {
  await page.emulateMedia({ colorScheme: theme });
  await page.evaluate((t) => {
    document.documentElement.dataset.theme = t;
    document.documentElement.classList.toggle('dark', t === 'dark');
  }, theme);
}

async function openAddDataSourceDialog(page: Page) {
  await page.goto(`/p/${PROJECT.id}/sql-editor`);
  // Let the sidebar queries settle so the toolbar button doesn't remount
  // (detach) mid-click when mocked data lands.
  await page.waitForLoadState('networkidle').catch(() => {});
  await page.getByRole('button', { name: /add data source/i }).waitFor({ timeout: 30_000 });
  await page.getByRole('button', { name: /add data source/i }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible({ timeout: 10_000 });
  return dialog;
}

/**
 * Each capture opens a fresh dialog (so we never inherit a half-completed
 * state from the previous shot) and then focuses the requested element.
 */
async function captureFocus(
  page: Page,
  label: string,
  theme: 'light' | 'dark',
  focus: (dialog: Locator) => Promise<void>
) {
  await applyTheme(page, theme);
  const dialog = await openAddDataSourceDialog(page);
  await focus(dialog);
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${OUT_DIR}/focus-${label}-${theme}.png` });
  console.log(`[shot] focus-${label}-${theme}.png`);
}

test('capture focused form controls in light + dark themes', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
  });

  await signIn(page);
  await mockGateway(page);

  // ── Search input focus (Input component on a search step) ──
  for (const theme of ['light', 'dark'] as const) {
    await captureFocus(page, 'input', theme, async (dialog) => {
      const showMore = dialog.getByRole('button', { name: /show more data sources/i });
      await showMore.click();
      const search = dialog.getByPlaceholder('Search data sources');
      await expect(search).toBeVisible({ timeout: 5_000 });
      await search.focus();
    });
  }

  // ── Display name input focus (Textarea / Input inside the connect form) ──
  for (const theme of ['light', 'dark'] as const) {
    await captureFocus(page, 'display-name', theme, async (dialog) => {
      // Click the first popular connector to enter the connect step.
      const firstRow = dialog.locator('ul li').first();
      await firstRow.locator('button').click();
      const displayName = dialog
        .getByLabel(/display name/i)
        .or(dialog.getByPlaceholder(/display name/i));
      await expect(displayName).toBeVisible({ timeout: 5_000 });
      await displayName.focus();
    });
  }

  // ── Button focus (focus the Search "Show more" button via keyboard) ──
  for (const theme of ['light', 'dark'] as const) {
    await captureFocus(page, 'button', theme, async (dialog) => {
      const showMore = dialog.getByRole('button', { name: /show more data sources/i });
      await showMore.focus();
    });
  }

  // ── Fatal error gate (no React runtime errors during the captures) ──
  const fatal = errors.filter(
    (e) =>
      e.includes('Minified React error') ||
      e.includes('Uncaught') ||
      e.includes('is not a function') ||
      e.includes('Cannot read properties of undefined')
  );
  expect(fatal, `Unexpected runtime errors:\n${fatal.join('\n')}`).toEqual([]);
});
