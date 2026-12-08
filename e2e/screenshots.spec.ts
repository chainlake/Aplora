/**
 * Screenshot capture for the Catalog explorer redesign (current IA).
 *
 * NOTE — migrated in Phase 3 from the retired SQL-editor explorer:
 * the old spec captured a DB tree with table/view icons, a "Quick view"
 * narrow panel, and a wide DDL detail page under `/p/:id/sql-editor`.
 * That entire surface (explorer tree + metadata panel) lived in
 * `explorer-table-metadata-panel.tsx`, which has no usages since the SQL
 * editor retired in favor of Notebooks — there is no current-IA equivalent
 * of Quick view / "View details" / Create Table DDL, so those scenarios
 * are obsolete (documented, not silently dropped).
 *
 * This spec captures the successor surface on the workspace IA:
 *   - volume file tree with per-kind icons (table vs document)
 *   - file detail with classification badge + Preview/Content/Knowledge tabs
 *
 * Signed in with the Zitadel stub session, Gateway API mocked.
 */

import { test, expect, type Page } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

const OUT_DIR = 'e2e/screenshots';

const ORGS = [
  {
    id: 'e2e-org',
    name: 'E2E Workspace',
    role: 'org:admin',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z'
  }
];

const TABLE_FILE = {
  fileId: 'f-table',
  name: 'dim_tokens.csv',
  mime: 'text/csv',
  kind: 'table',
  sizeBytes: 2048,
  usageMode: 'search',
  status: 'ready',
  stage: null,
  chunkCount: 12,
  rowCount: 120,
  pages: null,
  error: null,
  isEphemeral: false,
  source: 'volume',
  updatedAt: '2026-01-01T00:00:00Z',
  tags: [],
  visibility: 'organization',
  sha256: null,
  folderId: null,
  description: null,
  knowledgeBound: false,
  bindingUpdatedAt: null,
  sheets: []
};

const DOC_FILE = {
  ...TABLE_FILE,
  fileId: 'f-doc',
  name: 'sop.pdf',
  mime: 'application/pdf',
  kind: 'document',
  sizeBytes: 1024,
  chunkCount: 0,
  rowCount: 0,
  source: 'knowledge_page'
};

async function mockGateway(page: Page) {
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route) => {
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
      } else if (path === '/api/catalog/tree') {
        body = { success: true, data: { catalogs: [] } };
      } else if (path === '/api/volumes/folders') {
        body = { success: true, data: { folders: [] } };
      } else if (path === '/api/knowledge/files' && method === 'GET') {
        body = {
          success: true,
          data: { files: [TABLE_FILE, DOC_FILE], summary: { total: 2 } }
        };
      } else if (path === '/api/knowledge/files/f-table' && method === 'GET') {
        body = { success: true, data: { ...TABLE_FILE, documentId: null } };
      } else if (path === '/api/knowledge/files/f-doc' && method === 'GET') {
        body = { success: true, data: { ...DOC_FILE, documentId: null } };
      } else if (path === '/api/knowledge/files/f-table/usages') {
        body = { success: true, data: { usages: [] } };
      } else if (path === '/api/knowledge/files/f-table/preview') {
        body = { success: true, data: { preview: 'token,symbol\n…' } };
      }

      await route.fulfill({ status: 200, contentType: 'application/json', json: body });
    }
  );
}

async function signIn(page: Page) {
  await stubZitadelAuth(page);
}

test('capture catalog explorer tree + file detail screenshots', async ({ page }) => {
  await signIn(page);
  await mockGateway(page);

  await page.goto('/w/e2e-org/catalog?volume=1', { waitUntil: 'commit' });
  await expect(page.getByText('dim_tokens.csv').first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('sop.pdf').first()).toBeVisible({ timeout: 10_000 });
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${OUT_DIR}/catalog-tree.png` });

  // File detail — classification badge + Preview/Content/Knowledge tabs.
  await page.getByRole('button', { name: 'dim_tokens.csv' }).first().click();
  await expect(page).toHaveURL(/fileId=f-table/, { timeout: 10_000 });
  await expect(page.getByRole('tab', { name: /preview/i })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole('tab', { name: /knowledge/i })).toBeVisible();
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${OUT_DIR}/catalog-file-detail.png` });

  console.log('[done] screenshots written to', OUT_DIR);
});
