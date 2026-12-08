import { test, expect, type Page, type Route } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

/**
 * Narrow-viewport (<1024) history is an overlay drawer. Tapping New chat
 * inside the drawer must dismiss it: the fresh view underneath autofocuses
 * its composer on mount, and a surviving drawer forces a backdrop tap that
 * steals that focus with no refocus coming (welcome remounts synchronously,
 * unlike the seed-gated thread remount that masks this in reverse).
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

const backdropCount = (page: Page) => page.locator('.tablet-overlay-backdrop').count();

test('overlay drawer closes on new chat; welcome composer keeps focus', async ({ page }) => {
  test.skip((page.viewportSize()?.width ?? 0) >= 1024, 'desktop has no overlay drawer');
  await stubZitadelAuth(page);
  await mockGateway(page);
  await page.goto('/w/e2e-org/agent?thread=t-seeded', { waitUntil: 'commit' });
  const composer = page
    .getByRole('main')
    .getByPlaceholder(/how can i help/i)
    .first();
  await expect(composer).toBeVisible({ timeout: 15_000 });

  const floating = page.locator('div.absolute.top-3.left-3');
  await expect(floating).toBeVisible({ timeout: 10_000 });
  await floating.getByRole('button', { name: 'Toggle conversation history' }).click();
  await expect.poll(() => backdropCount(page), { timeout: 10_000 }).toBe(1);

  await page.locator('.aui-thread-list-root').getByRole('button', { name: 'New chat' }).click();
  await expect.poll(() => page.url(), { timeout: 10_000 }).not.toContain('thread=');
  await expect.poll(() => backdropCount(page), { timeout: 10_000 }).toBe(0);

  const welcome = page
    .getByRole('main')
    .getByPlaceholder(/how can i help/i)
    .first();
  await expect(welcome).toBeVisible({ timeout: 15_000 });
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const el = document.activeElement as HTMLElement | null;
          return el?.tagName === 'TEXTAREA';
        }),
      { timeout: 5000 }
    )
    .toBe(true);
});
