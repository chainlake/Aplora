import { test, expect, type Page } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

/**
 * Route smoke (Phase 4 follow-up to the batch3 /p/ → /w/ migration break).
 * Every top-level console route must resolve to its page — not the catch-all
 * RedirectToWorkspace — with zero pageerror/console.error and no unexpected
 * failed backend calls. Backend is fully mocked; each route only needs enough
 * payload to render its shell.
 */
const ALLOWED_FAILURES: RegExp[] = [/favicon\.ico/];

const ORG = { id: 'e2e-org', name: 'E2E Org' };

async function mockGateway(page: Page) {
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route) => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      const ok = (data: unknown) =>
        route.fulfill({
          status: 200,
          contentType: 'application/json',
          json: { success: true, data }
        });
      if (path === '/api/bootstrap') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          json: {
            success: true,
            data: {
              slices: {
                organizations: { ok: true, data: { organizations: [ORG] } },
                capabilities: { ok: true, data: {} }
              },
              resolvedOrgId: 'e2e-org',
              suggestedProjectId: null
            }
          }
        });
      }
      if (path === '/api/orgs/mine') return ok({ organizations: [ORG] });
      if (path === '/api/auth/capabilities') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          json: { data: { organizationAdmin: true, platformAdmin: false, projectAdmin: true } }
        });
      }
      if (path === '/api/dashboards/d-1') {
        return ok({
          id: 'd-1',
          title: 'Board',
          charts: [],
          variables: [],
          report: null,
          isPublic: false
        });
      }
      if (path === '/api/models/mo-1') {
        return ok({
          id: 'mo-1',
          orgId: 'e2e-org',
          name: 'Orders Model',
          baseTable: 'public.orders',
          dimensions: [],
          dataConnectionId: 'dc-1',
          source: 'manual'
        });
      }
      if (path === '/api/models/mo-1/dependents') return ok({ count: 0, byType: [] });
      // Default: empty successful payload keeps list pages rendering.
      return ok([]);
    }
  );
}

const ROUTES: Array<{ path: string; marker?: RegExp }> = [
  { path: '/w/e2e-org/catalog' },
  { path: '/w/e2e-org/agent' },
  { path: '/w/e2e-org/sql-editor' },
  { path: '/w/e2e-org/dashboards' },
  { path: '/w/e2e-org/dashboards/d-1', marker: /Board/ },
  { path: '/w/e2e-org/knowledge' },
  { path: '/w/e2e-org/models' },
  { path: '/w/e2e-org/models/canvas', marker: /Model view|模型视图/ },
  { path: '/w/e2e-org/models/new', marker: /New model|新建/ },
  { path: '/w/e2e-org/models/mo-1', marker: /Orders Model/ },
  { path: '/w/e2e-org/logs' },
  { path: '/w/e2e-org/general' },
  { path: '/w/e2e-org/team' }
];

test('every top-level route resolves to its page', async ({ page }) => {
  const errors: string[] = [];
  const failed: string[] = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    if (/failed to load resource|ERR_NETWORK_CHANGED|ERR_INTERNET_DISCONNECTED/i.test(msg.text()))
      return;
    errors.push(`console.error: ${msg.text()}`);
  });
  page.on('response', (res) => {
    if (res.status() >= 400 && !ALLOWED_FAILURES.some((re) => re.test(res.url()))) {
      failed.push(`${res.status()} ${res.request().method()} ${res.url()}`);
    }
  });
  await stubZitadelAuth(page);
  await mockGateway(page);

  for (const route of ROUTES) {
    await test.step(`GET ${route.path}`, async () => {
      await page.goto(route.path, { waitUntil: 'commit' });
      // A dead route hits the catch-all RedirectToWorkspace — the URL must
      // stay where we navigated (query strings allowed).
      await expect.poll(() => page.url(), { timeout: 15000 }).toContain(route.path);
      if (route.marker) {
        await expect(page.getByText(route.marker).first()).toBeVisible({ timeout: 15000 });
      } else {
        // Shell rendered something: the workspace root is never blank.
        await expect(page.locator('#root').first()).not.toBeEmpty({ timeout: 15000 });
      }
    });
  }

  expect(errors, `console/page errors:\n${errors.join('\n')}`).toEqual([]);
  expect(failed, `failed requests:\n${failed.join('\n')}`).toEqual([]);
});
