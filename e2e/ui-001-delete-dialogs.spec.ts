import { test, expect, type Page, type Route } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

/**
 * UI-001 E2E: destructive confirms go through the shared ConfirmDeleteDialog.
 * L1 full flow (team remove: appear → cancel fires nothing → confirm fires
 * DELETE) + L3 typed flow (org delete: wrong text keeps confirm disabled,
 * right text enables, confirm fires DELETE). The other 5 L1 sites share the
 * same component and are pinned by the structural test
 * (delete-dialog-usage.test.ts); their behavior delta is zero by construction.
 */
const ORGS = [
  { id: 'e2e-org', name: 'E2E Org', role: 'org:admin' },
  { id: 'e2e-org-2', name: 'Second Org', role: 'org:admin' }
];
const MEMBERS = [
  {
    authorizationId: 'auth-m1',
    userId: 'u-m1',
    loginName: 'teammate@company.com',
    displayName: 'Teammate One',
    role: 'org:member'
  }
];

const deletes: string[] = [];

async function mockGateway(page: Page) {
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route: Route) => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      if (route.request().method() === 'DELETE') {
        deletes.push(`${route.request().method()} ${path}`);
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          json: { success: true, data: {} }
        });
        return;
      }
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
      } else if (path === '/api/projects') {
        body = { success: true, data: [] };
      } else if (path === '/api/orgs/e2e-org/members') {
        body = { success: true, data: { members: MEMBERS } };
      }
      await route.fulfill({ status: 200, contentType: 'application/json', json: body });
    }
  );
}

test('UI-001 L1 team remove: cancel fires nothing, confirm fires DELETE', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  deletes.length = 0;
  await stubZitadelAuth(page);
  await mockGateway(page);
  await page.goto('/organizations/e2e-org/team', { waitUntil: 'commit' });
  await expect(page.getByText('Teammate One').first()).toBeVisible({ timeout: 15_000 });

  // Open the remove dialog (shared ConfirmDeleteDialog shell).
  await page
    .getByRole('button', { name: /remove/i })
    .first()
    .click();
  await expect(page.getByRole('alertdialog')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText('Remove this member?')).toBeVisible();

  // Cancel (Escape → onOpenChange(false)): dialog closes, no DELETE fired.
  // NOTE: plain click() fails Playwright's stability check here (the dialog
  // content remounts under animations); force-click + closed-assertion.
  const dialog = page.getByRole('alertdialog');
  await dialog.getByRole('button', { name: /^cancel$/i }).click({ force: true });
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  expect(deletes, 'cancel must not fire DELETE').toEqual([]);

  // Confirm: DELETE /api/orgs/e2e-org/members/auth-m1 fires.
  await page
    .getByRole('button', { name: /remove/i })
    .first()
    .click();
  await expect(page.getByRole('alertdialog')).toBeVisible({ timeout: 10_000 });
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: /^remove$/i })
    .click({ force: true });
  await expect
    .poll(() => deletes.filter((d) => d.includes('/members/')).length, { timeout: 10_000 })
    .toBe(1);
  expect(errors).toEqual([]);
});

test('UI-001 L3 org delete: typed confirmation gates the destructive button', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  deletes.length = 0;
  await stubZitadelAuth(page);
  await mockGateway(page);
  await page.goto('/organizations/e2e-org/general', { waitUntil: 'commit' });
  await page.getByRole('button', { name: /^delete organization$/i }).click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toBeVisible({ timeout: 10_000 });
  await expect(dialog.getByText('Delete organization')).toBeVisible();

  const confirm = dialog.getByRole('button', { name: /delete|schedule/i }).last();
  const input = dialog.getByRole('textbox').first();
  // Wrong text: confirm stays disabled, nothing fires.
  await input.fill('Wrong Name');
  await expect(confirm).toBeDisabled();
  expect(deletes).toEqual([]);
  // Right text (org name): confirm enables and fires DELETE /api/orgs/e2e-org.
  await input.fill('E2E Org');
  await expect(confirm).toBeEnabled({ timeout: 5_000 });
  await confirm.click();
  await expect
    .poll(() => deletes.filter((d) => d.endsWith('/api/orgs/e2e-org')).length, { timeout: 10_000 })
    .toBe(1);
  expect(errors).toEqual([]);
});
