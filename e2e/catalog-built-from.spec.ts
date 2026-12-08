import { expect, test, type Page, type Route } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

/**
 * Plan 022A Phase A: catalog "Built from" section. The Gateway dataset
 * detail route is the only real contract asserted here — every Gateway
 * call is mocked at the network edge, so the spec pins what the user sees
 * for a version carrying transformSql + resolved display sources: source
 * names (upload + upstream dataset), the version badge, and the SQL text.
 * No real backend, no business data; storage keys and credentials never
 * appear in fixtures or assertions.
 */
const ORGS = [{ id: 'e2e-org', name: 'E2E Workspace', role: 'org:admin' }];
const SQL = 'SELECT * FROM orders WHERE amount > 0';

const DATASET = {
  id: 'ds-built',
  orgId: 'e2e-org',
  name: 'Clean orders',
  description: 'Validated order rows',
  currentVersionId: 'v-3',
  status: 'ready',
  createdBy: 'u-e2e',
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-02T00:00:00.000Z',
  versions: [
    {
      id: 'v-3',
      datasetId: 'ds-built',
      versionNumber: 1,
      schema: [{ name: 'order_id', type: 'BIGINT' }],
      rowCount: 9,
      sizeBytes: 123,
      sha256: 'b'.repeat(64),
      status: 'ready',
      createdBy: 'u-e2e',
      createdAt: '2026-11-02T00:00:00.000Z',
      transformSql: SQL,
      sources: [
        {
          kind: 'upload',
          id: 'orders',
          fileId: 'f-1',
          name: 'orders.csv',
          mime: 'text/csv',
          available: true
        },
        {
          kind: 'dataset_version',
          id: 'base',
          datasetId: 'ds-base',
          versionId: 'v-9',
          name: 'Base',
          versionNumber: 3,
          available: true
        }
      ]
    }
  ]
};

async function mockGateway(page: Page) {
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
              agentModels: {
                ok: true,
                data: [{ id: 'm1', name: 'M1', provider: 'p', isDefault: true }]
              },
              agentThreads: { ok: true, data: [] },
              connections: { ok: true, data: [] }
            },
            resolvedOrgId: 'e2e-org',
            suggestedProjectId: null
          }
        };
      } else if (path === '/api/orgs/mine') {
        body = { success: true, data: { organizations: ORGS } };
      } else if (path === '/api/auth/capabilities') {
        body = { data: { organizationAdmin: true, platformAdmin: false, projectAdmin: true } };
      } else if (path === '/api/ai-chat/models') {
        body = { success: true, data: [{ id: 'm1', name: 'M1', provider: 'p', isDefault: true }] };
      } else if (path === '/api/ai-chat/status') {
        body = { success: true, data: { enabled: true } };
      } else if (path.startsWith('/api/ai-chat/threads/')) {
        const detailId = path.split('/').pop()?.split('?')[0] ?? 't-new';
        body = { success: true, data: { id: detailId, messages: [] } };
      } else if (path === '/api/ai-chat/threads') {
        body = url.search.includes('limit=')
          ? { success: true, data: { threads: [], nextCursor: null } }
          : { success: true, data: [] };
      } else if (path === '/api/datasets/ds-built') {
        body = { success: true, data: DATASET };
      } else if (path === '/api/volumes/folders') {
        body = { success: true, data: { folders: [] } };
      }
      await route.fulfill({ status: 200, contentType: 'application/json', json: body });
    }
  );
}

test('catalog dataset shows built-from sources and transform SQL', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await stubZitadelAuth(page);
  await mockGateway(page);

  await page.goto('/w/e2e-org/catalog?datasetId=ds-built', { waitUntil: 'commit' });
  await expect(page.getByText('Clean orders', { exact: true }).first()).toBeVisible({
    timeout: 15_000
  });
  await expect(page.getByText('Built from', { exact: true }).first()).toBeVisible({
    timeout: 15_000
  });
  await expect(page.getByText('orders.csv', { exact: true }).first()).toBeVisible({
    timeout: 15_000
  });
  await expect(page.getByText('Base', { exact: true }).first()).toBeVisible({
    timeout: 15_000
  });
  await expect(page.getByText('Transformation SQL', { exact: true }).first()).toBeVisible({
    timeout: 15_000
  });
  await expect(page.getByText(/SELECT \* FROM orders/).first()).toBeVisible({
    timeout: 15_000
  });
  expect(errors).toEqual([]);
});
