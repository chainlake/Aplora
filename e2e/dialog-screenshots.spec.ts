/**
 * Screenshot capture for the "Add Data Source" dialog redesign
 * (white dialog + muted group cards + white icon badges).
 *
 * Workspace IA (migrated from the retired `/p/:projectId/sql-editor`
 * route): opens from the Data Sources gallery (`/w/:orgId/data-sources`)
 * via a per-type "New <label> connection" button. The dialog auto-advances
 * from browse to the type's configure form; the capture walks
 * configure → Back → browse → search so all three views are covered.
 *
 * Signed in with the Zitadel stub session, Gateway API mocked with a few
 * connections and 10 connector types for the Popular group.
 *
 * NOTE on badge states: the old spec exercised three connection badges
 * (Org shared / This project / Project). Per-project connection scoping
 * was removed with the project layer, so the dialog now shows only the
 * "Org shared" badge; the fixture keeps three connections to exercise the
 * Connected list, but no per-project badge assertions remain.
 *
 * Captures browse / search / configure views in light and dark mode.
 * Set `SHOT_TAG` (e.g. "before" / "after") to prefix the output filenames.
 *
 *   SHOT_TAG=after npx playwright test e2e/dialog-screenshots.spec.ts
 */

import { test, type Page } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

const OUT_DIR = 'e2e/screenshots';
const TAG = process.env.SHOT_TAG ?? 'after';

const ORGS = [
  {
    id: 'e2e-org',
    name: 'E2E Workspace',
    role: 'org:admin',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z'
  }
];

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

const CONNECTIONS = [
  {
    id: 'conn-org',
    name: 'Analytics Warehouse',
    db_type: 'clickhouse',
    config: {
      host: 'warehouse.internal',
      port: 8123,
      user: 'default',
      password: '',
      database: 'analytics'
    }
  },
  {
    id: 'conn-archive',
    name: 'BSC Archive',
    db_type: 'clickhouse',
    config: {
      host: 'bsc-archive.internal',
      port: 8123,
      user: 'reader',
      password: '',
      database: 'chainlake_bronze'
    }
  },
  {
    id: 'conn-mint',
    name: 'Mint DB',
    db_type: 'postgres',
    config: {
      host: 'mint-db.internal',
      port: 5432,
      user: 'mint',
      password: '',
      database: 'mint'
    }
  }
];

async function mockGateway(page: Page) {
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route) => {
      const path = new URL(route.request().url()).pathname;
      let body: unknown = { success: true, data: [] };

      if (path === '/api/bootstrap') {
        body = {
          success: true,
          data: {
            slices: {
              organizations: { ok: true, data: { organizations: ORGS } },
              projects: { ok: true, data: [] },
              capabilities: { ok: true, data: {} }
            },
            resolvedOrgId: 'e2e-org',
            suggestedProjectId: null
          }
        };
      } else if (path === '/api/orgs/mine') {
        body = { success: true, data: { organizations: ORGS } };
      } else if (path === '/api/auth/capabilities') {
        body = { data: { organizationAdmin: true, platformAdmin: false, projectAdmin: true } };
      } else if (path === '/api/connectors/types') {
        body = { success: true, data: CONNECTOR_TYPES };
      } else if (path === '/api/connectors/popular') {
        body = {
          success: true,
          data: CONNECTOR_TYPES.slice(0, 5).map((type, index) => ({
            ...type,
            popularity: 5 - index,
            source: 'platform'
          }))
        };
      } else if (path === '/api/data-connections') {
        body = { success: true, data: CONNECTIONS };
      } else if (path === '/api/connectors/test') {
        body = { success: true, data: { ok: true } };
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

async function openDialog(page: Page) {
  await page.goto('/w/e2e-org/data-sources', { waitUntil: 'domcontentloaded' });
  // Gallery entry: an unconnected type card opens the dialog at browse,
  // which auto-advances to the type's configure form (see DataSourcesDialog
  // `initialTypeName`). DuckDB has no connections, so one click suffices —
  // connected types need a second click on their "New <label> connection"
  // row after expanding.
  const trigger = page.getByRole('button', { name: /duckdb/i }).first();
  await trigger.waitFor({ timeout: 25_000 });
  await trigger.click();
  const dialog = page.getByRole('dialog');
  await dialog.waitFor({ timeout: 10_000 });
  await dialog.getByText(/^Connect to DuckDB/).waitFor({ timeout: 10_000 });
  await page.waitForTimeout(600); // let the open animation settle
  return dialog;
}

test('capture dialog screenshots (light)', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('theme', 'light');
  });
  await signIn(page);
  await mockGateway(page);

  const dialog = await openDialog(page);

  // Configure view — Connect form (untouched).
  await page.screenshot({ path: `${OUT_DIR}/${TAG}-dialog-connect-light.png` });
  await dialog.getByRole('button', { name: /^Back$/ }).click();
  await dialog.getByText('Add data source', { exact: true }).waitFor({ timeout: 5_000 });

  // Browse view — Connected + Popular cards.
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT_DIR}/${TAG}-dialog-browse-light.png` });

  // Search view — untouched plain list.
  await dialog.getByRole('button', { name: /show more data sources/i }).click();
  await dialog.getByText('All data sources', { exact: true }).waitFor({ timeout: 5_000 });
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT_DIR}/${TAG}-dialog-search-light.png` });

  console.log(`[shot] light screenshots written (tag=${TAG})`);
});

test('capture dialog screenshots (dark)', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('theme', 'dark');
    // documentElement may not exist yet when init scripts run — the
    // unguarded classList.add throws "Cannot read properties of null"
    // as a pageerror (same harness bug as agent-conversation.spec.ts).
    // next-themes applies localStorage on boot anyway; the evaluate()
    // below re-asserts it once the document exists.
    try {
      document.documentElement?.classList?.add('dark');
    } catch {
      /* next-themes applies it on boot from localStorage */
    }
  });
  await signIn(page);
  await mockGateway(page);

  const dialog = await openDialog(page);

  // Ensure dark class is applied (next-themes reads localStorage on boot).
  await page.evaluate(() => document.documentElement.classList.add('dark'));
  await page.waitForTimeout(300);

  await page.screenshot({ path: `${OUT_DIR}/${TAG}-dialog-connect-dark.png` });
  await dialog.getByRole('button', { name: /^Back$/ }).click();
  await dialog.getByText('Add data source', { exact: true }).waitFor({ timeout: 5_000 });

  await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT_DIR}/${TAG}-dialog-browse-dark.png` });

  await dialog.getByRole('button', { name: /show more data sources/i }).click();
  await dialog.getByText('All data sources', { exact: true }).waitFor({ timeout: 5_000 });
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT_DIR}/${TAG}-dialog-search-dark.png` });

  console.log(`[shot] dark screenshots written (tag=${TAG})`);
});
