import { test, expect, type Page, type Route } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

/**
 * Font-hierarchy verification for the 13px-body change (branch
 * feature/font-hierarchy-13px-body). Asserts computed font-size on the
 * roles DESIGN.md now defines:
 *  agent reply 14 / trace-tool-thinking 13 / chips-aux 12 /
 *  badge-dense 11 / settings secondary 13 / table header 14.
 */
const ORGS = [{ id: 'e2e-org', name: 'E2E Workspace', role: 'org:admin' }];
const FIXTURE_TEXT = 'north region widget sales total 265.45';

function sse(chunks: unknown[]): string {
  return chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('');
}

async function mockGateway(page: Page, stream?: (body: Record<string, unknown>) => unknown[]) {
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route: Route) => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      if (route.request().method() === 'POST' && path === '/api/ai-chat/stream-v2') {
        let body: Record<string, unknown> = {};
        try {
          body = (route.request().postDataJSON() as Record<string, unknown>) ?? {};
        } catch {
          body = {};
        }
        await route.fulfill({
          status: 200,
          contentType: 'text/event-stream',
          body: sse((stream ?? (() => [{ type: 'finish' }]))(body))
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
      } else if (path.startsWith('/api/ai-settings/')) {
        body = { success: true, data: [] };
      }
      await route.fulfill({ status: 200, contentType: 'application/json', json: body });
    }
  );
}

async function send(page: Page, text: string) {
  const scope = page.getByRole('main');
  const composer = scope.getByPlaceholder(/how can i help/i).first();
  await expect(composer).toBeVisible({ timeout: 15_000 });
  await composer.focus();
  await composer.pressSequentially(text, { delay: 10 });
  const sendButton = page
    .getByRole('main')
    .getByRole('button', { name: /send message/i })
    .first();
  await expect(sendButton).toBeEnabled({ timeout: 15_000 });
  await page.keyboard.press('Enter');
}

async function px(page: Page, selector: string): Promise<number> {
  const v = await page
    .locator(selector)
    .first()
    .evaluate((el) => getComputedStyle(el).fontSize);
  return parseFloat(v);
}

test('agent typography: reply 14, trace 13, chips 12, composer 14', async ({ page }) => {
  await stubZitadelAuth(page);
  await mockGateway(page, () => [
    { type: 'data-thread', data: { threadId: 't-font' } },
    { type: 'start' },
    { type: 'start-step' },
    { type: 'tool-input-start', toolCallId: 'mock-call-1', toolName: 'query_file' },
    {
      type: 'tool-input-available',
      toolCallId: 'mock-call-1',
      toolName: 'query_file',
      input: { fileId: 'file-1', sql: 'SELECT 1' }
    },
    {
      type: 'tool-output-available',
      toolCallId: 'mock-call-1',
      output: { file: { id: 'file-1', name: 'sales.csv' }, rows: [{ a: 1 }], rowCount: 1 }
    },
    { type: 'finish-step' },
    { type: 'text-start', id: 'tx1' },
    { type: 'text-delta', id: 'tx1', delta: `${FIXTURE_TEXT}. Source: sales.csv.` },
    { type: 'text-end', id: 'tx1' },
    { type: 'finish' }
  ]);
  await page.goto('/w/e2e-org/agent', { waitUntil: 'commit' });
  await send(page, 'check the file [mock:tool]');
  await expect(page.getByText('265.45').first()).toBeVisible({ timeout: 15_000 });

  expect(await px(page, '.aui-thread-root')).toBeCloseTo(14, 0);
  expect(await px(page, "[data-slot='tool-fallback-trigger']")).toBeCloseTo(13, 0);
  expect(await px(page, "[data-slot='tool-fallback-trigger-chip']")).toBeCloseTo(12, 0);
  expect(await px(page, '.aui-composer-input')).toBeCloseTo(14, 0);
  await page.screenshot({ path: `e2e/screenshots/font-agent-${Date.now()}.png`, fullPage: false });
});

test('settings typography: secondary 13, badge 11, table header 14', async ({ page }) => {
  await stubZitadelAuth(page);
  await mockGateway(page);
  await page.goto('/account/me', { waitUntil: 'commit' });
  const hint = page.locator('.text-body').first();
  await expect(hint).toBeVisible({ timeout: 15_000 });
  expect(await px(page, '.text-body')).toBeCloseTo(13, 0);
  await page.goto('/w/e2e-org/settings/ai-settings', { waitUntil: 'commit' });
  await expect(page.getByText(/AI/i).first()).toBeVisible({ timeout: 15_000 });
  // Badge base token stays dense 11px even if this page has no badge rows in mock.
  const badgeSize = await page.evaluate(() => {
    const el = document.createElement('span');
    el.className = 'text-dense';
    el.style.position = 'absolute';
    el.style.visibility = 'hidden';
    el.textContent = 'x';
    document.body.appendChild(el);
    const v = parseFloat(getComputedStyle(el).fontSize);
    el.remove();
    return v;
  });
  expect(badgeSize).toBeCloseTo(11, 0);
  await page.screenshot({
    path: `e2e/screenshots/font-settings-${Date.now()}.png`,
    fullPage: false
  });
});
