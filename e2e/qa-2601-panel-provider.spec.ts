import { test, expect } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

/**
 * QA-2601 (S1 候选) 失败测试：dock 面板渲染 assistant 消息时，
 * 面板 Thread 缺 `InlineTraceContext.Provider` 会抛错进 error boundary。
 *
 * 路径：非 agent 页开 dock 面板 → 在面板内直接发送 → 流式回答渲染。
 * 修之前：回答挂载即抛 `useInlineTraceContext must be used inside Provider`，
 * 整页 error boundary（"Something went wrong"）。
 */
const PROJECT = { id: 'e2e-proj-1', orgId: 'e2e-org', name: 'E2E Project' };
const ORGS = [{ id: 'e2e-org', name: 'E2E Org', role: 'org:admin' }];

function sse(chunks: unknown[]): string {
  return chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('');
}

test('QA-2601 dock panel streams an answer without crashing', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error' && !/failed to load resource|ERR_NETWORK/i.test(msg.text())) {
      errors.push(`console.error: ${msg.text()}`);
    }
  });

  await stubZitadelAuth(page);
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route) => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      if (route.request().method() === 'POST' && path === '/api/ai-chat/stream-v2') {
        await route.fulfill({
          status: 200,
          contentType: 'text/event-stream',
          body: sse([
            { type: 'data-thread', data: { threadId: 't-panel-1' } },
            { type: 'start' },
            { type: 'text-start', id: 'tx1' },
            { type: 'text-delta', id: 'tx1', delta: 'panel answer 265.45' },
            { type: 'text-end', id: 'tx1' },
            { type: 'finish' }
          ])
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
      } else if (path === '/api/ai-chat/models') {
        body = { success: true, data: [{ id: 'm1', name: 'M1', provider: 'p', isDefault: true }] };
      } else if (path === '/api/ai-chat/status') {
        body = { success: true, data: { enabled: true } };
      } else if (path === '/api/ai-chat/threads') {
        body = { success: true, data: [] };
      } else if (path.includes('/dashboard-folders')) {
        body = { success: true, data: [] };
      } else if (/\/api\/agent\/threads\/[^/]+\/workspace/.test(path)) {
        body = { success: true, data: { items: [] } };
      }
      await route.fulfill({ status: 200, contentType: 'application/json', json: body });
    }
  );

  await page.goto('/p/e2e-proj-1/sql-editor', { waitUntil: 'commit' });
  await page.getByRole('button', { name: /open ai assistant/i }).click();

  const panel = page.locator('aside');
  const composer = panel.getByPlaceholder(/how can i help|type a message/i).first();
  await expect(composer).toBeVisible({ timeout: 15_000 });
  await composer.focus();
  await composer.pressSequentially('panel question', { delay: 10 });
  const sendButton = panel.getByRole('button', { name: /send message/i }).first();
  await expect(sendButton).toBeEnabled({ timeout: 15_000 });
  await page.keyboard.press('Enter');

  await expect(panel.getByText('panel answer 265.45').first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(/something went wrong/i)).toHaveCount(0);
  expect(errors, `errors:\n${errors.join('\n')}`).toEqual([]);
});
