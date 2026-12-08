import { test, expect } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

test('QA-2603 ?new=1 deep link loads', async ({ page }) => {
  await stubZitadelAuth(page);
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route) => {
      const url = new URL(route.request().url());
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
              projects: { ok: true, data: [{ id: 'e2e-proj-1', orgId: 'e2e-org', name: 'P' }] },
              capabilities: { ok: true, data: {} }
            },
            resolvedOrgId: 'e2e-org',
            suggestedProjectId: null
          }
        };
      } else if (path === '/api/orgs/mine') {
        body = { success: true, data: { organizations: [{ id: 'e2e-org', name: 'E2E Org' }] } };
      } else if (path === '/api/projects') {
        body = { success: true, data: [{ id: 'e2e-proj-1', orgId: 'e2e-org', name: 'P' }] };
      } else if (path === '/api/auth/capabilities') {
        body = { data: {} };
      } else if (path === '/api/data-connections') {
        body = { success: true, data: [] };
      }
      await route.fulfill({ status: 200, contentType: 'application/json', json: body });
    }
  );
  // Default waitUntil=load: hangs intermittently per QA-2603.
  await page.goto('/p/e2e-proj-1/sql-editor?new=1');
  await expect(page.getByRole('button', { name: 'Run' }).first()).toBeVisible({ timeout: 15_000 });
});
