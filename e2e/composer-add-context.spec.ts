import { test, expect, type Page, type Route } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

/**
 * Composer "+" (add-context) menu: the trigger carries a hover tooltip AND
 * opens a popover menu. Regression: Base UI 1.6 suppresses a TooltipTrigger
 * nested INSIDE a PopoverTrigger on the same element (hover never opens;
 * real browsers flap), so the tooltip must wrap the popover, not the reverse.
 */
const ORGS = [{ id: 'e2e-org', name: 'E2E Workspace', role: 'org:admin' }];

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
      } else if (path.includes('/dashboard-folders')) {
        body = { success: true, data: [] };
      } else if (/\/api\/agent\/threads\/[^/]+\/workspace/.test(path)) {
        body = { success: true, data: { items: [] } };
      }
      await route.fulfill({ status: 200, contentType: 'application/json', json: body });
    }
  );
}

test('composer + button tooltip stays visible on hover; click still opens menu', async ({
  page
}) => {
  await stubZitadelAuth(page);
  await mockGateway(page);
  await page.goto('/w/e2e-org/agent', { waitUntil: 'commit' });
  const composer = page
    .getByRole('main')
    .getByPlaceholder(/how can i help/i)
    .first();
  await expect(composer).toBeVisible({ timeout: 15_000 });

  const plus = page.getByRole('main').getByRole('button', { name: 'Add context' });
  await expect(plus).toBeVisible({ timeout: 15_000 });
  await plus.hover();
  const tip = page.locator("[data-slot='tooltip-content']", { hasText: 'Add context' });
  await expect(tip).toBeVisible({ timeout: 5000 });
  // Hover persists: the pre-fix nesting flapped open/closed, so any
  // invisible sample across ~1.6s fails the gate.
  for (let i = 0; i < 8; i++) {
    await page.waitForTimeout(200);
    expect(await tip.isVisible(), `tooltip vanished at sample ${i}`).toBe(true);
  }

  // Menu itself still works from the same trigger.
  await plus.click();
  await expect(page.getByText('Add photos & files')).toBeVisible({ timeout: 5000 });
  await expect(page.getByText('Files', { exact: true }).first()).toBeVisible({ timeout: 5000 });
  // Tooltip stays suppressed while the menu is open.
  await expect.poll(() => tip.count(), { timeout: 5000 }).toBe(0);
  await page.keyboard.press('Escape');
});
