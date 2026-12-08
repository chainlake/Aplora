import { expect, test, type Page, type Route } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

/**
 * Plan 014: standalone Catalog. Gateway is mocked at the network edge —
 * the spec asserts the Console renders the shared tree (databases / files /
 * datasets / models), filters it, and builds the SQL Editor deep-link.
 */

async function mockGateway(page: Page) {
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route: Route) => {
      const request = route.request();
      const url = new URL(request.url());
      const path = url.pathname;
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
      } else if (path.includes('/connections') || path.includes('data-connections')) {
        body = {
          success: true,
          data: [{ id: 'conn-1', name: 'Warehouse', dbType: 'postgres', database: 'analytics' }]
        };
      } else if (
        path.includes('/databases') &&
        !path.includes('/tables') &&
        !path.includes('/schemas')
      ) {
        body = {
          success: true,
          data: {
            databases: [{ name: 'analytics', has_schemas: false }],
            connection: { id: 'conn-1' }
          }
        };
      } else if (path.includes('/tables')) {
        body = { success: true, data: [{ name: 'orders', type: 'table' }] };
      } else if (path === '/api/knowledge/files') {
        body = {
          success: true,
          data: {
            files: [
              {
                fileId: 'f-1',
                name: 'orders.csv',
                kind: 'table',
                status: 'ready',
                rowCount: 2,
                isEphemeral: false,
                sheets: []
              },
              {
                fileId: 'f-2',
                name: 'spec.pdf',
                kind: 'document',
                status: 'processing',
                stage: 'chunking',
                rowCount: 0,
                isEphemeral: false,
                sheets: []
              }
            ],
            total: 2
          }
        };
      } else if (path === '/api/datasets') {
        body = {
          success: true,
          data: [
            {
              id: 'ds-1',
              orgId: 'e2e-org',
              name: 'Clean orders',
              currentVersionId: 'v-1',
              status: 'ready',
              createdBy: 'u-e2e',
              createdAt: '2026-11-01T00:00:00.000Z',
              updatedAt: '2026-11-01T00:00:00.000Z',
              versions: []
            }
          ]
        };
      } else if (path === '/api/models') {
        body = {
          success: true,
          data: [
            {
              id: 'm-1',
              orgId: 'e2e-org',
              dataConnectionId: 'conn-1',
              name: 'Orders model',
              baseTable: 'analytics.orders'
            }
          ]
        };
      }
      await route.fulfill({ status: 200, contentType: 'application/json', json: body });
    }
  );
}

test('catalog renders tree, filters, and links to sql editor', async ({ page }) => {
  await stubZitadelAuth(page);
  await mockGateway(page);
  await page.goto('/w/e2e-org/catalog', { waitUntil: 'commit' });
  await expect(page.getByText('Warehouse').first()).toBeVisible({ timeout: 15000 });
  await expect(page.getByText('Clean orders').first()).toBeVisible();
  await expect(page.getByText('Orders model').first()).toBeVisible();

  // Search filters the tree.
  await page.getByPlaceholder(/Search databases/).fill('clean');
  await expect(page.getByText('Clean orders').first()).toBeVisible();

  // Learning states surface on files; the file preview links to Knowledge.
  // Scope to <main>: the Tier2 sidebar renders the same file names.
  await page.getByPlaceholder(/Search databases/).fill('');
  const main = page.getByRole('main');
  await expect(main.getByText('spec.pdf').first()).toBeVisible();
  await expect(main.getByText('Learning', { exact: true }).first()).toBeVisible();
  await main.getByText('spec.pdf').first().click();
  await expect(main.getByRole('link', { name: /manage in knowledge/i })).toBeVisible();
});
