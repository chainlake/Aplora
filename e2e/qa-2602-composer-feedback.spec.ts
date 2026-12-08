import { test, expect } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

/**
 * QA-2602: pressing Enter before the runtime is ready must not silently
 * drop the typed text. Deterministic repro: no models available, so the
 * runtime can never become send-ready; Enter must surface a hint and
 * must not fire the stream request.
 */
const PROJECT = { id: 'e2e-proj-1', orgId: 'e2e-org', name: 'E2E Project' };
const ORGS = [{ id: 'e2e-org', name: 'E2E Org', role: 'org:admin' }];

test('QA-2602 enter with no model shows a hint and sends nothing', async ({ page }) => {
  const posts: string[] = [];
  await stubZitadelAuth(page);
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route) => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      if (route.request().method() === 'POST') posts.push(`${route.request().method()} ${path}`);
      let body: unknown = { success: true, data: [] };
      if (path === '/api/bootstrap') {
        body = {
          success: true,
          data: {
            slices: {
              organizations: { ok: true, data: { organizations: ORGS } },
              projects: { ok: true, data: [PROJECT] },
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
        body = { success: true, data: [PROJECT] };
      } else if (path === '/api/ai-chat/models') {
        // Slightly slow models; status stays slow longer. The composer mounts
        // once models resolve (typeable), while the runtime only becomes
        // send-ready when status resolves. Enter in that window must hint,
        // not silently drop the text.
        await new Promise((r) => setTimeout(r, 1000));
        body = { success: true, data: [{ id: 'm1', name: 'M1', provider: 'p', isDefault: true }] };
      } else if (path === '/api/ai-chat/status') {
        // Long enough that the send-ready window is deterministic regardless
        // of dev-server boot speed: the test sends within seconds, status
        // resolves after the test is done.
        await new Promise((r) => setTimeout(r, 30000));
        body = { success: true, data: { enabled: true } };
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

  await page.goto('/p/e2e-proj-1/agent', { waitUntil: 'commit' });
  const composer = page
    .getByRole('main')
    .getByPlaceholder(/how can i help/i)
    .first();
  await expect(composer).toBeVisible({ timeout: 15_000 });
  // Same keystroke path as a fast user: no send-ready wait. If the runtime
  // isn't ready, the submit must hint instead of dropping the text.
  await composer.click();
  await composer.pressSequentially('early question', { delay: 10 });
  await page.keyboard.press('Enter');
  await page.waitForTimeout(1500);

  // Hint surfaces, composer keeps the text, nothing was sent.
  await expect(page.getByText('Select a model first.')).toBeVisible({ timeout: 10_000 });
  await expect(composer).toHaveValue('early question');
  expect(posts.filter((p) => p.includes('stream'))).toEqual([]);
});
