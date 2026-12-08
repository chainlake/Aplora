import { test, expect, type Page, type Route } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

/**
 * Account audit log (opencode style): searchable/filterable table with a
 * right-side detail drawer (changes + details + copy, prev/next).
 * Covers both backend shapes: Logto rich events and Zitadel thin events.
 */
const ORGS = [{ id: 'e2e-org', name: 'E2E Workspace', role: 'org:admin' }];

const LOGTO_EVENTS = [
  {
    id: 'evt-1',
    createdAt: '2026-11-10T12:00:00.000Z',
    key: 'UpdateApplicationMfa',
    action: 'updated',
    actionLabel: 'Updated',
    resourceName: 'Application MFA',
    resourceType: 'Application',
    summary: 'Updated Application MFA',
    changes: [{ path: 'Enabled', before: 'Off', after: 'On' }],
    actorName: 'Mike Liang',
    actorEmail: 'mike@example.com',
    actorId: 'user-1',
    source: 'Logto',
    resourceId: 'app-1',
    requestId: 'req-1'
  },
  {
    id: 'evt-2',
    createdAt: '2026-11-08T09:00:00.000Z',
    key: 'CreateUser',
    action: 'created',
    actionLabel: 'Created',
    resourceName: 'User',
    summary: 'Created User',
    changes: [],
    actorName: 'Mike Liang',
    actorEmail: 'mike@example.com',
    actorId: 'user-1',
    source: 'Logto'
  }
];

const ZITADEL_EVENTS = [
  {
    changeDate: '2026-11-09T12:00:00.000Z',
    description: 'Password changed',
    editorDisplayName: 'Mike Liang',
    editorLoginName: 'mike@example.com',
    id: '2026-11-09T12:00:00.000Z#0',
    createdAt: '2026-11-09T12:00:00.000Z',
    key: 'user.human.password.changed',
    action: 'updated',
    actionLabel: 'Updated',
    resourceName: 'Password',
    changes: [],
    summary: 'Password changed',
    actorName: 'Mike Liang',
    actorEmail: 'mike@example.com',
    source: 'Zitadel'
  }
];

async function mockGateway(page: Page, shape: 'logto' | 'zitadel') {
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
      } else if (path === '/api/profile/activity') {
        body = {
          success: true,
          data: { events: shape === 'logto' ? LOGTO_EVENTS : ZITADEL_EVENTS }
        };
      }
      await route.fulfill({ status: 200, contentType: 'application/json', json: body });
    }
  );
}

async function openFirstRow(page: Page) {
  // Keyboard path: avoids the drawer overlay intercepting Playwright's
  // mouse-click post-checks, and covers the a11y interaction.
  await page.locator('tbody tr').first().focus();
  await page.keyboard.press('Enter');
  await expect(page.getByText('Details', { exact: true }).first()).toBeVisible({ timeout: 10000 });
}

test('audit log renders table and detail drawer (Logto shape)', async ({ page }) => {
  await stubZitadelAuth(page);
  await mockGateway(page, 'logto');
  await page.goto('/account/audit', { waitUntil: 'commit' });
  await expect(page.locator('tbody tr').first()).toBeVisible({ timeout: 20000 });
  await expect(page.getByText('Application MFA').first()).toBeVisible();
  await expect(page.getByText('Changed by').first()).toBeVisible();

  // Search narrows to matching rows.
  await page.getByPlaceholder('Search people and resources').fill('mfa');
  await expect(page.locator('tbody tr')).toHaveCount(1);
  await page.getByPlaceholder('Search people and resources').fill('');

  // Action filter narrows to created rows.
  await page.getByRole('combobox').first().click();
  await page.getByRole('option', { name: 'Created' }).click();
  await expect(page.locator('tbody tr')).toHaveCount(1);
  await expect(page.getByText('User').first()).toBeVisible();
  await page.getByRole('combobox').first().click();
  await page.getByRole('option', { name: 'All actions' }).click();

  // Detail drawer: change rows, metadata, copy buttons, prev/next.
  await openFirstRow(page);
  await expect(page.getByText('Enabled', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('app-1').first()).toBeVisible();
  await expect(page.getByText('req-1').first()).toBeVisible();
  await expect(page.getByText('Mike Liang').first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Copy' })).toHaveCount(2);
  await page.getByRole('button', { name: 'Next event' }).click();
  await expect(page.getByText('evt-2').first()).toBeVisible();
  await page.screenshot({ path: 'e2e/screenshots/audit-logto-1280.png' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(500);
  await page.screenshot({ path: 'e2e/screenshots/audit-logto-390.png' });
});

test('audit log renders thin Zitadel events with summary rows', async ({ page }) => {
  await stubZitadelAuth(page);
  await mockGateway(page, 'zitadel');
  await page.goto('/account/audit', { waitUntil: 'commit' });
  await expect(page.locator('tbody tr').first()).toBeVisible({ timeout: 20000 });
  await expect(page.getByText('Password changed').first()).toBeVisible();
  await openFirstRow(page);
  await expect(page.getByText('Zitadel').first()).toBeVisible();
  await page.screenshot({ path: 'e2e/screenshots/audit-zitadel-1280.png' });
});
