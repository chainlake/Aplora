import { expect, test, type Page, type Route } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

/**
 * Plan 005: data-prep lifecycle. The Gateway dataset APIs live on the
 * Plan 002–004 branches (not yet merged), so every Gateway call is mocked
 * at the network edge — the spec asserts the Console sends the right
 * shapes in the right order and renders the three states (private source,
 * preview-only, Workspace-published) distinctly.
 */

const UPLOAD = {
  fileId: 'f-1',
  name: 'orders.csv',
  mime: 'text/csv',
  kind: 'table',
  sizeBytes: 12,
  usageMode: 'query',
  status: 'ready',
  stage: null,
  chunkCount: 0,
  rowCount: 2,
  pages: null,
  error: null,
  isEphemeral: false,
  source: 'knowledge_page',
  updatedAt: '2026-11-01T00:00:00.000Z',
  tags: [],
  visibility: 'project',
  sha256: null,
  sheets: []
};

const DATASETS = [
  {
    id: 'ds-1',
    orgId: 'e2e-org',
    name: 'Clean orders',
    description: 'Validated order rows',
    currentVersionId: 'v-3',
    status: 'ready',
    createdBy: 'u-e2e',
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-02T00:00:00.000Z',
    versions: []
  }
];

const DETAIL = {
  ...DATASETS[0],
  versions: [
    {
      id: 'v-3',
      datasetId: 'ds-1',
      versionNumber: 3,
      schema: [{ name: 'order_id', type: 'BIGINT' }],
      rowCount: 12480,
      status: 'ready',
      createdBy: 'u-e2e',
      createdAt: '2026-11-02T00:00:00.000Z'
    },
    {
      id: 'v-2',
      datasetId: 'ds-1',
      versionNumber: 2,
      schema: [{ name: 'order_id', type: 'BIGINT' }],
      rowCount: 12102,
      status: 'ready',
      createdBy: 'u-e2e',
      createdAt: '2026-11-01T00:00:00.000Z'
    }
  ]
};

const calls: { method: string; path: string; body: unknown }[] = [];

async function mockGateway(page: Page) {
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route: Route) => {
      const request = route.request();
      const url = new URL(request.url());
      const path = url.pathname;
      const readBody = () => {
        try {
          return request.postDataJSON() as unknown;
        } catch {
          return null;
        }
      };
      if (request.method() !== 'GET')
        calls.push({ method: request.method(), path, body: readBody() });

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
              projects: { ok: true, data: [] },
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
      } else if (path === '/api/knowledge/files') {
        body = {
          success: true,
          data: {
            files: [UPLOAD],
            summary: { total: 1, processing: 0, failed: 0, storageBytes: 12 },
            total: 1
          }
        };
      } else if (path === '/api/datasets' && request.method() === 'GET') {
        body = { success: true, data: DATASETS };
      } else if (path === '/api/datasets/ds-1' && request.method() === 'GET') {
        body = { success: true, data: DETAIL };
      } else if (path === '/api/datasets/preview') {
        body = {
          success: true,
          data: {
            schema: [{ name: 'order_id', type: 'BIGINT' }],
            rows: [{ order_id: 1 }],
            row_count: 1,
            truncated: false,
            warnings: ['1 null region kept']
          }
        };
      } else if (path === '/api/datasets/profile') {
        body = {
          success: true,
          data: {
            sources: [
              {
                source_id: 'upload_1',
                schema: [{ name: 'order_id', type: 'BIGINT' }],
                row_count: 2,
                null_counts: {},
                preview_rows: [{ order_id: 1 }],
                truncated: false,
                warnings: []
              }
            ]
          }
        };
      } else if (path === '/api/datasets' && request.method() === 'POST') {
        body = {
          success: true,
          data: {
            runId: 'r-1',
            datasetId: 'ds-1',
            versionId: 'v-4',
            versionNumber: 4,
            status: 'ready',
            replayed: false
          }
        };
      } else if (path === '/api/datasets/ds-1/purge-request') {
        body = {
          success: true,
          data: { confirmationId: 'conf-1', expiresAt: '2026-11-06T00:00:00.000Z' }
        };
      } else if (path === '/api/datasets/ds-1/versions/v-2' && request.method() === 'DELETE') {
        body = { success: true, data: { datasetId: 'ds-1', versionId: 'v-2', status: 'purged' } };
      } else if (path === '/api/datasets/ds-1' && request.method() === 'DELETE') {
        body = { success: true, data: { datasetId: 'ds-1', status: 'deleted' } };
      }
      await route.fulfill({ status: 200, contentType: 'application/json', json: body });
    }
  );
}

test.beforeEach(() => {
  calls.length = 0;
});

test('data-prep list shows the Workspace badge and opens the detail versions', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await stubZitadelAuth(page);
  await mockGateway(page);
  await page.goto('/w/e2e-org/data-prep', { waitUntil: 'commit' });
  await expect(page.getByText('Clean orders').first()).toBeVisible({ timeout: 15000 });
  // Published datasets are labeled Workspace-visible; the uploader-only
  // source list lives on the preparation page, not here.
  await expect(page.getByText('Workspace', { exact: true }).first()).toBeVisible();
  await page.getByText('Clean orders').first().click();
  await expect(page).toHaveURL(/\/data-prep\/ds-1/, { timeout: 10000 });
  await expect(page.getByText('v3', { exact: false }).first()).toBeVisible({ timeout: 10000 });
  expect(errors).toEqual([]);
});

test('data-prep version purge: cancel fires nothing, confirm fires one DELETE', async ({
  page
}) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await stubZitadelAuth(page);
  await mockGateway(page);
  await page.goto('/w/e2e-org/data-prep/ds-1', { waitUntil: 'commit' });
  await expect(page.getByText('Clean orders').first()).toBeVisible({ timeout: 15000 });
  // The current version cannot be purged: its delete is disabled.
  const currentRow = page.getByRole('row', { name: /v3/ });
  await expect(currentRow.getByRole('button', { name: /delete/i })).toBeDisabled();

  const v2Row = page.getByRole('row', { name: /v2/ });
  await v2Row.getByRole('button', { name: /delete/i }).click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toBeVisible({ timeout: 10000 });
  // The description names the exact version (L2).
  await expect(dialog.getByText(/v2.*Clean orders|Clean orders.*v2/)).toBeVisible();
  await dialog.getByRole('button', { name: /^cancel$/i }).click();
  await expect(dialog).toBeHidden({ timeout: 5000 });
  expect(calls.filter((call) => call.method === 'DELETE')).toEqual([]);

  await v2Row.getByRole('button', { name: /delete/i }).click();
  const dialog2 = page.getByRole('alertdialog');
  await expect(dialog2).toBeVisible({ timeout: 10000 });
  await dialog2.getByRole('button', { name: /^delete$/i }).click();
  await expect
    .poll(() => calls.filter((call) => call.path === '/api/datasets/ds-1/versions/v-2').length, {
      timeout: 10000
    })
    .toBe(1);
  expect(errors).toEqual([]);
});

test('data-prep new preparation: notebook run gates publish, then publish succeeds', async ({
  page
}) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await stubZitadelAuth(page);
  await mockGateway(page);
  await page.goto('/w/e2e-org/data-prep/new', { waitUntil: 'commit' });
  await expect(page.getByText('Private uploads').first()).toBeVisible({ timeout: 15000 });
  await page.getByLabel(/orders\.csv/).check();
  await page.getByLabel(/SQL cell 1/).fill('SELECT * FROM upload_1');
  // Publish stays disabled until profile + every SQL cell has a fresh run.
  await expect(page.getByRole('button', { name: /publish to workspace/i })).toBeDisabled();
  await page.getByRole('button', { name: /^profile sources$/i }).click();
  await expect(page.getByText('upload_1').first()).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole('button', { name: /publish to workspace/i })).toBeDisabled();
  await page.getByRole('button', { name: /^run all$/i }).click();
  // Inline per-cell result renders; the publish checklist marks the cell fresh.
  await expect(page.getByRole('columnheader', { name: 'order_id' }).first()).toBeVisible({
    timeout: 10000
  });
  await expect(page.getByText('Preview only').first()).toBeVisible();

  await page.getByLabel(/Dataset name/).fill('Clean orders v4');
  await page.getByRole('button', { name: /publish to workspace/i }).click();
  await expect(page.getByText(/Published version 4/).first()).toBeVisible({ timeout: 10000 });
  const published = calls.find((call) => call.path === '/api/datasets' && call.method === 'POST');
  expect(published).toBeTruthy();
  expect(published?.body).toMatchObject({
    name: 'Clean orders v4',
    sql: 'SELECT * FROM upload_1'
  });
  // Run-all ran the cell preview before materialize, same sources and SQL.
  const previewCall = calls.find((call) => call.path === '/api/datasets/preview');
  expect(previewCall?.body).toMatchObject({ sql: 'SELECT * FROM upload_1' });
  // The detail page shows the browser-local provenance recorded at publish.
  await page.getByRole('link', { name: /open dataset/i }).click();
  await expect(page).toHaveURL(/\/data-prep\/ds-1/, { timeout: 10_000 });
  await expect(page.getByText('Provenance').first()).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText('1 cell').first()).toBeVisible();
  expect(errors).toEqual([]);
});

test('data-prep dataset purge requires the typed name', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await stubZitadelAuth(page);
  await mockGateway(page);
  await page.goto('/w/e2e-org/data-prep/ds-1', { waitUntil: 'commit' });
  await expect(page.getByText('Clean orders').first()).toBeVisible({ timeout: 15000 });
  await page.getByRole('button', { name: /delete dataset/i }).click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toBeVisible({ timeout: 10000 });
  const confirm = dialog.getByRole('button', { name: /^delete$/i });
  await expect(confirm).toBeDisabled();
  await dialog.getByRole('textbox').fill('Wrong');
  await expect(confirm).toBeDisabled();
  await dialog.getByRole('textbox').fill('Clean orders');
  await expect(confirm).toBeEnabled({ timeout: 5000 });
  await confirm.click();
  await expect
    .poll(() => calls.filter((call) => call.path === '/api/datasets/ds-1').length, {
      timeout: 10000
    })
    .toBe(1);
  await expect.poll(() => page.url(), { timeout: 10000 }).toContain('/data-prep');
  expect(errors).toEqual([]);
});
