import { test, expect, type Page } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

/**
 * Batch 2 (workspace flattening): WorkspaceProvider must enforce the
 * org-level MFA wall from the URL's workspace id (`/w/:orgId`), NOT from
 * the global `useActiveOrgStore` value.
 *
 * Regression: the old ProjectProvider derived the org from the project
 * record, and a member deep-linking straight into a page (empty store,
 * nothing visited yet this session) bypassed the wall entirely. These
 * tests deep-link with a fresh context and assert the wall decision
 * follows the URL workspace either way.
 */
const ORGS = [{ id: 'e2e-org', name: 'E2E Workspace', role: 'org:member' }];

async function mockGateway(page: Page, mfa: { required: boolean; satisfied: boolean }) {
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
              organizations: { ok: true, data: { organizations: ORGS } },
              capabilities: { ok: true, data: {} }
            },
            resolvedOrgId: 'e2e-org',
            suggestedProjectId: null
          }
        };
      } else if (path === '/api/orgs/mine') {
        body = { success: true, data: { organizations: ORGS } };
      } else if (path === '/api/auth/capabilities') {
        body = { data: { organizationAdmin: false, platformAdmin: false, projectAdmin: false } };
      } else if (path === '/api/orgs/e2e-org/mfa-enforcement-status') {
        body = { success: true, data: mfa };
      }
      await route.fulfill({ status: 200, contentType: 'application/json', json: body });
    }
  );
}

test('deep link into /w/:id/agent with MFA unsatisfied shows the wall, not the page', async ({
  page
}) => {
  await stubZitadelAuth(page);
  await mockGateway(page, { required: true, satisfied: false });

  // Fresh context: nothing in localStorage, store empty — the exact
  // condition that used to bypass the wall.
  await page.goto('/w/e2e-org/agent', { waitUntil: 'commit' });
  await expect(page.getByText('This workspace requires MFA')).toBeVisible({ timeout: 15_000 });
  // The docked AI panel (ambient shell chrome) still mounts its own
  // composer — scope to <main>: the walled page itself must not render it.
  // (Data access stays server-gated regardless; this is about the page.)
  await expect(page.getByRole('main').getByPlaceholder(/how can i help/i)).toHaveCount(0);
});

test('deep link into /w/:id/agent with MFA satisfied renders the page', async ({ page }) => {
  await stubZitadelAuth(page);
  await mockGateway(page, { required: true, satisfied: true });

  await page.goto('/w/e2e-org/agent', { waitUntil: 'commit' });
  await expect(page.getByText('This workspace requires MFA')).toHaveCount(0);
  await expect(page.getByPlaceholder(/how can i help/i).first()).toBeVisible({ timeout: 15_000 });
});
