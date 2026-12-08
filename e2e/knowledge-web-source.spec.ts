import { expect, test, type Page, type Route } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

/**
 * Plan 010: web-sourced Knowledge rows show an origin badge on the list and
 * attribution rows on the file page. Origin data comes from
 * GET /api/web/sources joined client-side by fileId — the Knowledge payloads
 * carry no origin_url by design. Non-web rows are byte-identical.
 */

const WEB_FILE = {
  fileId: 'f-web',
  name: 'market-report.md',
  mime: 'text/markdown',
  kind: 'document',
  sizeBytes: 42,
  usageMode: 'search',
  status: 'ready',
  stage: null,
  chunkCount: 3,
  rowCount: 0,
  pages: null,
  error: null,
  isEphemeral: false,
  source: 'web_ingest',
  updatedAt: '2026-11-02T00:00:00.000Z',
  tags: [],
  visibility: 'organization',
  sha256: null,
  sheets: []
};

const NORMAL_FILE = {
  ...WEB_FILE,
  fileId: 'f-doc',
  name: 'notes.txt',
  mime: 'text/plain',
  source: 'knowledge_page'
};

const WEB_SOURCES = {
  files: [
    {
      fileId: 'f-web',
      name: 'market-report.md',
      kind: 'document',
      mime: 'text/markdown',
      sizeBytes: 42,
      originUrl: 'https://example.com/market-report',
      fetchedAt: '2026-11-02T00:00:00.000Z',
      sha256: null,
      status: 'ready',
      chunkCount: 3
    }
  ],
  total: 1
};

async function mockGateway(page: Page, webSourcesStatus = 200) {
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
          files: [WEB_FILE, NORMAL_FILE],
          summary: { total: 2, processing: 0, failed: 0, storageBytes: 84 },
          total: 2
        });
      }
      if (path === '/api/web/sources' && method === 'GET') {
        if (webSourcesStatus !== 200) {
          return route.fulfill({
            status: webSourcesStatus,
            contentType: 'application/json',
            json: { success: false, error: { message: 'gone' } }
          });
        }
        return ok(WEB_SOURCES);
      }
      if (path === '/api/knowledge/files/f-web' && method === 'GET') {
        return ok({
          ...WEB_FILE,
          documentId: 'd-1',
          parserVersion: 'test',
          docMeta: null,
          sheets: [],
          sheetsTruncated: false
        });
      }
      if (path === '/api/knowledge/files/f-web/content' && method === 'GET') {
        return ok({ kind: 'document', state: 'ready', chunks: [] });
      }
      if (path === '/api/knowledge/files/f-web/usages' && method === 'GET') {
        return ok({ usages: [] });
      }
      return ok([]);
    }
  );
}

test('web-sourced row shows the origin domain badge; other rows do not', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await stubZitadelAuth(page);
  await mockGateway(page);
  await page.goto('/w/e2e-org/knowledge', { waitUntil: 'commit' });
  await expect(page.getByText('market-report.md').first()).toBeVisible({ timeout: 15000 });

  const webRow = page.getByRole('row', { name: /market-report\.md/ });
  const badge = webRow.getByText('example.com', { exact: true });
  await expect(badge).toBeVisible();
  await expect(badge).toHaveAttribute('title', 'https://example.com/market-report');

  const normalRow = page.getByRole('row', { name: /notes\.txt/ });
  await expect(normalRow.getByText('example.com', { exact: true })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('file page shows the origin URL and fetched time', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await stubZitadelAuth(page);
  await mockGateway(page);
  await page.goto('/w/e2e-org/knowledge/f-web', { waitUntil: 'commit' });
  await expect(page.getByText('market-report.md').first()).toBeVisible({ timeout: 15000 });
  await page.getByRole('tab', { name: /Details/ }).click();
  await expect(page.getByText('Web ingestion').first()).toBeVisible({ timeout: 10000 });
  const originLink = page.getByRole('link', { name: 'https://example.com/market-report' });
  await expect(originLink).toBeVisible();
  await expect(originLink).toHaveAttribute('href', 'https://example.com/market-report');
  await expect(originLink).toHaveAttribute('target', '_blank');
  await expect(page.getByText('Fetched at').first()).toBeVisible();
  expect(errors).toEqual([]);
});

test('missing web-sources endpoint degrades to no badge, page still works', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await stubZitadelAuth(page);
  await mockGateway(page, 404);
  await page.goto('/w/e2e-org/knowledge', { waitUntil: 'commit' });
  await expect(page.getByText('market-report.md').first()).toBeVisible({ timeout: 15000 });
  const webRow = page.getByRole('row', { name: /market-report\.md/ });
  await expect(webRow.getByText('example.com', { exact: true })).toHaveCount(0);
  // Graceful degradation: the source field still marks it web-sourced,
  // just without the origin domain.
  await expect(webRow.getByText('Web', { exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});
