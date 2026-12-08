import { test, expect } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

/**
 * Batch-2 verifier follow-ups: AI-disabled path + panel tool/retry.
 * Same backend shape as qa-2602 (mocked); models present so the composer
 * is usable, but the runtime never becomes send-ready.
 */
const PROJECT = { id: 'e2e-proj-1', orgId: 'e2e-org', name: 'E2E Project' };
const ORGS = [{ id: 'e2e-org', name: 'E2E Org', role: 'org:admin' }];

async function baseMocks(
  page: import('@playwright/test').Page,
  stream: (body: unknown) => unknown[],
  statusEnabled = true
) {
  await stubZitadelAuth(page);
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route) => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      if (route.request().method() === 'POST' && path === '/api/ai-chat/stream-v2') {
        let body: unknown = {};
        try {
          body = route.request().postDataJSON();
        } catch {
          body = {};
        }
        await route.fulfill({
          status: 200,
          contentType: 'text/event-stream',
          body: (stream(body) as unknown[]).map((c) => `data: ${JSON.stringify(c)}\n\n`).join('')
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
      } else if (path === '/api/ai-chat/threads') {
        body = url.search.includes('limit=')
          ? { success: true, data: { threads: [], nextCursor: null } }
          : { success: true, data: [] };
      } else if (path === '/api/ai-chat/models') {
        body = { success: true, data: [{ id: 'm1', name: 'M1', provider: 'p', isDefault: true }] };
      } else if (path === '/api/ai-chat/status') {
        body = { success: true, data: { enabled: statusEnabled } };
      } else if (path.includes('/dashboard-folders')) {
        body = { success: true, data: [] };
      } else if (/\/api\/agent\/threads\/[^/]+\/workspace/.test(path)) {
        body = { success: true, data: { items: [] } };
      }
      await route.fulfill({ status: 200, contentType: 'application/json', json: body });
    }
  );
}

test('batch-2 AI disabled: enter hints and sends nothing', async ({ page }) => {
  const posts: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().includes('/stream-v2')) posts.push(r.url());
  });
  await baseMocks(page, () => [], false);
  await page.goto('/p/e2e-proj-1/agent', { waitUntil: 'commit' });
  const composer = page
    .getByRole('main')
    .getByPlaceholder(/how can i help/i)
    .first();
  await expect(composer).toBeVisible({ timeout: 15_000 });
  await composer.click();
  await composer.pressSequentially('disabled ai question', { delay: 10 });
  await page.keyboard.press('Enter');
  await page.waitForTimeout(1500);
  await expect(page.getByText('Select a model first.')).toBeVisible({ timeout: 10_000 });
  await expect(composer).toHaveValue('disabled ai question');
  expect(posts).toEqual([]);
});

test('batch-2 panel tool call renders and retry refires', async ({ page }) => {
  const posts: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().includes('/stream-v2')) posts.push(r.url());
  });
  let calls = 0;
  await baseMocks(page, () => {
    calls += 1;
    const tag = calls === 1 ? 'first' : 'retried';
    return [
      { type: 'data-thread', data: { threadId: 't-panel-tool' } },
      { type: 'start' },
      { type: 'start-step' },
      { type: 'tool-input-start', toolCallId: 'mock-call-1', toolName: 'query_file' },
      {
        type: 'tool-input-available',
        toolCallId: 'mock-call-1',
        toolName: 'query_file',
        input: { file: 'sales.csv' }
      },
      {
        type: 'tool-output-available',
        toolCallId: 'mock-call-1',
        output: { rows: [{ order_id: 1001 }], rowCount: 1 }
      },
      { type: 'finish-step' },
      { type: 'text-start', id: 'txp' },
      { type: 'text-delta', id: 'txp', delta: `panel tool answer ${tag}.` },
      { type: 'text-end', id: 'txp' },
      { type: 'finish' }
    ];
  });
  await page.goto('/p/e2e-proj-1/sql-editor', { waitUntil: 'commit' });
  await page.getByRole('button', { name: /open ai assistant/i }).click();
  const panel = page.locator('aside');
  const composer = panel.getByPlaceholder(/how can i help/i).first();
  await expect(composer).toBeVisible({ timeout: 15_000 });
  await composer.click();
  await composer.pressSequentially('panel tool check', { delay: 10 });
  await expect(composer).toHaveValue('panel tool check', { timeout: 10_000 });
  const sendButton = panel.getByRole('button', { name: /send message/i }).first();
  await expect(sendButton).toBeEnabled({ timeout: 15_000 });
  await page.keyboard.press('Enter');

  // Tool row renders inside the panel (collapsed trace -> expand).
  await expect(panel.getByText('panel tool answer first.').first()).toBeVisible({
    timeout: 15_000
  });
  await panel
    .getByText(/1 tool/i)
    .first()
    .click();
  await expect(panel.getByText('query_file').first()).toBeVisible({ timeout: 10_000 });
  const firstPosts = posts.length;
  expect(firstPosts).toBeGreaterThanOrEqual(1);

  // Retry refires the turn through the panel runtime (onRetryRound wired).
  await panel
    .getByRole('button', { name: /retry|reload/i })
    .first()
    .click({ force: true });
  await expect(panel.getByText('panel tool answer retried.').first()).toBeVisible({
    timeout: 15_000
  });
  expect(posts.length).toBeGreaterThan(firstPosts);
});
