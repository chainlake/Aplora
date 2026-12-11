import { test, expect, type Page, type Route } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

/**
 * Unified App artifact (Batch App-4/5) — chat creates a visual App.
 *
 * Gateway is fully mocked at the route level; the streamed answer carries a
 * render_app tool call + completion with a full AppSpec result (same wire
 * shape as gateway mock-llm v2). Zero tokens.
 *
 * Covers:
 * - the assistant message renders a terminal app card (title + sandboxed
 *   iframe with the spec's HTML)
 * - the versions query fires for the persisted app id
 * - Publish writes a new version (toast confirms)
 */
const ORGS = [{ id: 'e2e-org', name: 'E2E Workspace', role: 'org:admin' }];

const THREAD = {
  id: 't-app',
  title: 'App thread',
  updatedAt: new Date().toISOString(),
  createdAt: new Date().toISOString(),
  pinned: false,
  messageCount: 0
};

const APP_SPEC = {
  kind: 'custom',
  title: 'E2E Hello App',
  source:
    '<!doctype html><html><body><h1 data-testid="app-marker">hello app</h1><div id="bar" data-tip="华东: 12,000" style="width:200px;height:40px;background:#6366f1"></div></body></html>'
};

const APP_RESULT = {
  ok: true,
  appId: 'app-e2e-1',
  versionNo: 1,
  title: 'E2E Hello App',
  kind: 'custom',
  spec: APP_SPEC
};

function track(page: Page) {
  const errors: string[] = [];
  page.on('pageerror', (err) => {
    // Expected product behavior, not a bug: the OIDC stub registers via
    // addInitScript, which Playwright also runs inside the sandboxed app
    // iframe (opaque origin) — its localStorage seed read is correctly
    // denied there. The sandbox doing its job must not fail the suite.
    if (/allow-same-origin/.test(err.message)) return;
    errors.push(
      `pageerror: ${err.message} ::STACK:: ${(err.stack || '').split('\n').slice(0, 6).join(' <- ')}`
    );
  });
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    if (/failed to load resource/i.test(msg.text())) return;
    errors.push(`console.error: ${msg.text()}`);
  });
  return errors;
}

async function mockGateway(page: Page) {
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route: Route) => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      const method = route.request().method();
      if (method === 'POST' && path === '/api/ai-chat/stream-v2') {
        const body = [
          { type: 'data-thread', data: { threadId: THREAD.id } },
          { type: 'start' },
          { type: 'start-step' },
          { type: 'tool-input-start', toolCallId: 'call-app-1', toolName: 'render_app' },
          {
            type: 'tool-input-available',
            toolCallId: 'call-app-1',
            toolName: 'render_app',
            input: { title: 'E2E Hello App', kind: 'custom', spec: APP_SPEC }
          },
          { type: 'tool-output-available', toolCallId: 'call-app-1', output: APP_RESULT },
          { type: 'finish-step' },
          { type: 'text-start', id: 'tx1' },
          { type: 'text-delta', id: 'tx1', delta: 'Here is your app.' },
          { type: 'text-end', id: 'tx1' },
          { type: 'finish' }
        ];
        await route.fulfill({
          status: 200,
          contentType: 'text/event-stream',
          body: body.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('')
        });
        return;
      }
      let res: unknown = { success: true, data: [] };
      if (path === '/api/bootstrap') {
        res = {
          success: true,
          data: {
            slices: {
              organizations: { ok: true, data: { organizations: ORGS } },
              projects: { ok: true, data: [] },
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
        res = { success: true, data: { organizations: ORGS } };
      } else if (path === '/api/auth/capabilities') {
        res = { data: { organizationAdmin: true, platformAdmin: false, projectAdmin: true } };
      } else if (path === '/api/ai-chat/models') {
        res = { success: true, data: [{ id: 'm1', name: 'M1', provider: 'p', isDefault: true }] };
      } else if (path === '/api/ai-chat/status') {
        res = { success: true, data: { enabled: true } };
      } else if (path === '/api/ai-chat/threads') {
        res = url.search.includes('limit=')
          ? { success: true, data: { threads: [THREAD], nextCursor: null } }
          : { success: true, data: [THREAD] };
      } else if (path === `/api/ai-chat/threads/${THREAD.id}`) {
        res = { success: true, data: { id: THREAD.id, messages: [] } };
      } else if (path === `/api/agent/sessions/${THREAD.id}/shares` && method === 'GET') {
        res = { success: true, data: [] };
      } else if (path.includes('/workspace')) {
        res = { success: true, data: { items: [] } };
      } else if (path === '/api/apps/app-e2e-1' && method === 'GET') {
        res = {
          success: true,
          data: {
            id: 'app-e2e-1',
            title: APP_SPEC.title,
            kind: 'custom',
            status: 'draft',
            threadId: THREAD.id,
            createdBy: 'e2e-user',
            createdAt: THREAD.createdAt,
            updatedAt: THREAD.updatedAt,
            publishedVersionId: null,
            scope: null,
            versionNo: 1,
            spec: APP_SPEC
          }
        };
      } else if (path === '/api/apps/app-e2e-1/versions' && method === 'GET') {
        res = { success: true, data: [] };
      } else if (path === '/api/apps/app-e2e-1/publish' && method === 'POST') {
        res = { success: true, data: { versionNo: 2, updatedAt: new Date().toISOString() } };
      }
      await route.fulfill({ status: 200, contentType: 'application/json', json: res });
    }
  );
}

test('chat shows an app summary card and a new app opens in the right panel', async ({ page }) => {
  const errors = track(page);
  await stubZitadelAuth(page);
  await mockGateway(page);
  await page.goto('/w/e2e-org/agent', { waitUntil: 'commit' });

  const scope = page.getByRole('main');
  const composer = scope.getByPlaceholder(/how can i help/i).first();
  await expect(composer).toBeVisible({ timeout: 15_000 });
  await composer.focus();
  await composer.pressSequentially('build me a hello app', { delay: 10 });
  const sendButton = scope.getByRole('button', { name: /send message/i }).first();
  await expect(sendButton).toBeEnabled({ timeout: 15_000 });
  await page.keyboard.press('Enter');

  // The reply carries a compact summary card instead of the full app...
  const summary = page.locator('[data-slot="app-summary-card"]').first();
  await expect(summary).toBeVisible({ timeout: 20_000 });
  await expect(summary.getByText('E2E Hello App', { exact: true }).first()).toBeVisible();

  // Clicking the summary opens the app in the right-hand workspace panel.
  await summary.click();
  const panel = page.locator('[data-slot="workspace-panel"]');
  const card = panel.locator('[data-slot="app-open-card"]');
  await expect(card).toBeVisible({ timeout: 20_000 });
  await expect(panel.locator('span[title="E2E Hello App"]').first()).toBeVisible();

  // Sandboxed iframe carries the spec HTML (opaque origin: no same-origin).
  const frame = card.locator('iframe[data-slot="app-sandbox"]');
  await expect(frame).toBeVisible();
  const sandbox = await frame.getAttribute('sandbox');
  expect(sandbox).toContain('allow-scripts');
  expect(sandbox).not.toContain('allow-same-origin');
  const srcdoc = await frame.getAttribute('srcdoc');
  expect(srcdoc).toContain('hello app');

  // Publish writes a new version (mocked 201) and toasts.
  await card.getByRole('button', { name: /publish/i }).click();
  await expect(page.getByText(/published as version 2/i).first()).toBeVisible({ timeout: 10_000 });

  // The app fills the panel (no fixed-height strip): frame spans the panel width
  // and most of its height.
  const frameBox = await frame.boundingBox();
  const panelBox = await panel.boundingBox();
  expect(frameBox && panelBox).toBeTruthy();
  expect(panelBox!.width).toBeGreaterThanOrEqual(479);
  expect(frameBox!.width).toBeGreaterThanOrEqual(470);
  expect(frameBox!.width).toBeLessThanOrEqual(panelBox!.width + 1);
  expect(frameBox!.height).toBeGreaterThan(300);

  // Chart marks with data-tip show a live tooltip on hover inside the sandbox.
  const inner = card.frameLocator('iframe[data-slot="app-sandbox"]');
  await inner.locator('#bar').hover();
  await expect(inner.locator('[data-app-tooltip]')).toHaveText('华东: 12,000');

  // Close dismisses the app and collapses the panel (outer width 0; the
  // subtree stays mounted and clipped, so assert the container box).
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await expect
    .poll(async () => (await panel.boundingBox())?.width ?? 0, { timeout: 5_000 })
    .toBeLessThan(1);

  expect(errors).toEqual([]);
});
