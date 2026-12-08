import { test, expect } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

/**
 * Batch 3 (workspace creation): creating a workspace from
 * /organizations/new merges it into the org list, selects it, and lands
 * on its agent page (/w/:id/agent) — no intermediate project step.
 */
const ORGS = [{ id: 'e2e-org', name: 'E2E Workspace', role: 'org:admin' }];
const NEW_ID = 'e2e-ws-new';

test('create workspace lands on the new workspace agent page', async ({ page }) => {
  const t: string[] = [];
  page.on('pageerror', (err) => t.push(`pageerror: ${err.message}`));
  await stubZitadelAuth(page);
  // Stateful org list: creation appends, subsequent mine/bootstrap reads
  // include it (mirrors production once the Zitadel grant projection
  // catches up — the console merges the created org into cache the same
  // way and must not lose it to a stale refetch on the landing redirect).
  const orgs: Array<{ id: string; name: string; role: string }> = [...ORGS];
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route) => {
      const url = new URL(route.request().url());
      if (route.request().method() === 'POST' && url.pathname === '/api/orgs') {
        orgs.push({ id: NEW_ID, name: 'New WS', role: 'org:admin' });
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          json: { success: true, data: { organizationId: NEW_ID, name: 'New WS' } }
        });
        return;
      }
      let body: unknown = { success: true, data: [] };
      if (url.pathname === '/api/bootstrap') {
        body = {
          success: true,
          data: {
            slices: {
              organizations: { ok: true, data: { organizations: orgs } },
              capabilities: { ok: true, data: {} }
            },
            resolvedOrgId: orgs[orgs.length - 1]!.id,
            suggestedProjectId: null
          }
        };
      } else if (url.pathname === '/api/orgs/mine') {
        body = { success: true, data: { organizations: orgs } };
      } else if (url.pathname === '/api/auth/capabilities') {
        body = { data: { organizationAdmin: true, platformAdmin: false, projectAdmin: true } };
      }
      await route.fulfill({ status: 200, contentType: 'application/json', json: body });
    }
  );

  await page.goto('/organizations/new', { waitUntil: 'commit' });
  const nameInput = page.getByLabel(/workspace name/i);
  await expect(nameInput).toBeVisible({ timeout: 15_000 });
  await nameInput.click();
  await nameInput.pressSequentially('New WS', { delay: 10 });
  const createButton = page.getByRole('button', { name: /create workspace/i });
  await expect(createButton).toBeEnabled({ timeout: 10_000 });
  await createButton.click();
  await expect.poll(() => page.url(), { timeout: 10_000 }).toContain(`/w/${NEW_ID}/agent`);
  expect(t).toEqual([]);
});
