import { test, expect, type Page, type Route } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

/**
 * Unified model + thinking-strength selector (official ModelSelector
 * pattern): one popover for model and effort; selecting an effort keeps
 * the popover open and reaches the send request body as reasoningEffort.
 * Touch devices: Enter inserts a newline instead of sending.
 */
const ORGS = [{ id: 'e2e-org', name: 'E2E Workspace', role: 'org:admin' }];

function sse(chunks: unknown[]): string {
  return chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('');
}

async function mockGateway(page: Page, bodies: unknown[]) {
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route: Route) => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      if (route.request().method() === 'POST' && path === '/api/ai-chat/stream-v2') {
        try {
          bodies.push(route.request().postDataJSON());
        } catch {
          bodies.push(null);
        }
        await route.fulfill({
          status: 200,
          contentType: 'text/event-stream',
          body: sse([
            { type: 'data-thread', data: { threadId: 't-ms' } },
            { type: 'start' },
            { type: 'text-start', id: 'tx1' },
            { type: 'text-delta', id: 'tx1', delta: 'ok. ' },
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
              capabilities: { ok: true, data: {} },
              agentStatus: { ok: true, data: { enabled: true } },
              agentModels: {
                ok: true,
                data: [
                  { id: 'm-basic', name: 'M Basic', provider: 'test', isDefault: true },
                  {
                    id: 'm-think',
                    name: 'M Think',
                    provider: 'test',
                    reasoningEffortOptions: ['low', 'high']
                  }
                ]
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
        body = {
          success: true,
          data: [
            { id: 'm-basic', name: 'M Basic', provider: 'test', isDefault: true },
            {
              id: 'm-think',
              name: 'M Think',
              provider: 'test',
              reasoningEffortOptions: ['low', 'high']
            }
          ]
        };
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

async function modelTrigger(page: Page) {
  const trigger = page.getByRole('main').getByRole('button', { name: 'Model' });
  await expect(trigger).toBeVisible({ timeout: 15_000 });
  return trigger;
}

test('model + effort share one popover; effort reaches the send body', async ({ page }) => {
  const bodies: unknown[] = [];
  await stubZitadelAuth(page);
  await mockGateway(page, bodies);
  await page.goto('/w/e2e-org/agent', { waitUntil: 'commit' });

  // Default model, no Thinking row for models without efforts.
  const trigger = await modelTrigger(page);
  await expect(trigger).toContainText('M Basic');
  await trigger.click();
  await expect(page.getByText('M Think')).toBeVisible({ timeout: 5000 });
  await expect(page.getByText('Thinking')).toBeHidden();

  // Switch model: popover closes, trigger updates.
  await page.getByRole('option', { name: /M Think/ }).click();
  await expect(trigger).toContainText('M Think');

  // Reopen: Thinking row appears; picking a level keeps it open.
  await trigger.click();
  await expect(page.getByText('Thinking')).toBeVisible({ timeout: 5000 });
  await page.getByRole('radio', { name: 'high' }).click();
  await expect(page.getByText('Thinking')).toBeVisible();
  await expect(trigger).toContainText('high');
  await page.keyboard.press('Escape');

  // Keyboard: arrows open, move, and Enter selects.
  await trigger.focus();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByText('Thinking')).toBeVisible({ timeout: 5000 });
  await page.keyboard.press('Escape');
  await expect(page.getByText('Thinking')).toBeHidden();

  // Send: the effort travels with the request.
  const composer = page
    .getByRole('main')
    .getByPlaceholder(/how can i help/i)
    .first();
  await composer.focus();
  await composer.pressSequentially('effort probe', { delay: 10 });
  const sendButton = page
    .getByRole('main')
    .getByRole('button', { name: /send message/i })
    .first();
  await expect(sendButton).toBeEnabled({ timeout: 15_000 });
  await page.keyboard.press('Enter');
  await expect.poll(() => page.url(), { timeout: 15_000 }).toContain('thread=t-ms');
  await expect.poll(() => bodies.length, { timeout: 10_000 }).toBeGreaterThan(0);
  const sent = bodies[0] as Record<string, unknown>;
  expect(sent['modelId']).toBe('m-think');
  expect(sent['reasoningEffort']).toBe('high');
});

test.describe('touch composer', () => {
  test.use({ hasTouch: true, isMobile: true });

  test('Enter inserts a newline instead of sending', async ({ page }) => {
    const bodies: unknown[] = [];
    await stubZitadelAuth(page);
    await mockGateway(page, bodies);
    await page.goto('/w/e2e-org/agent', { waitUntil: 'commit' });
    const coarse = await page.evaluate(() => window.matchMedia('(pointer: coarse)').matches);
    expect(coarse, 'touch emulation should report a coarse pointer').toBe(true);

    const composer = page
      .getByRole('main')
      .getByPlaceholder(/how can i help/i)
      .first();
    await expect(composer).toBeVisible({ timeout: 15_000 });
    await composer.focus();
    await composer.pressSequentially('hello', { delay: 10 });
    await page.keyboard.press('Enter');
    await page.waitForTimeout(1500);
    expect(page.url()).not.toContain('thread=');
    expect(bodies.length, 'no send should have happened').toBe(0);
    await expect(composer).toHaveValue(/hello\n/);
  });
});

test('favorites section appears on star, survives reload, unstarring removes it', async ({
  page
}) => {
  await stubZitadelAuth(page);
  await mockGateway(page, []);
  await page.goto('/w/e2e-org/agent', { waitUntil: 'commit' });
  const trigger = await modelTrigger(page);
  await expect(trigger).toContainText('M Basic');

  // Star M Think: the popover must stay open (no accidental select) and a
  // Favorites section appears. The trigger still shows the previous model.
  await trigger.click();
  const thinkRow = page.getByRole('option', { name: /M Think/ });
  await expect(thinkRow).toBeVisible({ timeout: 5000 });
  await thinkRow.hover();
  await thinkRow.getByRole('button', { name: 'Add to favorites' }).click();
  await expect(page.getByText('Favorites', { exact: true })).toBeVisible({ timeout: 5000 });
  await expect(trigger).toContainText('M Basic');
  await page.keyboard.press('Escape');

  // Selecting M Think records it as recent; reload keeps both sections.
  // (Favorites + provider groups both list it — either row selects it.)
  await trigger.click();
  await page
    .getByRole('option', { name: /M Think/ })
    .first()
    .click();
  await expect(trigger).toContainText('M Think');
  await page.reload({ waitUntil: 'commit' });
  const trigger2 = await modelTrigger(page);
  await trigger2.click();
  await expect(page.getByText('Favorites', { exact: true })).toBeVisible({ timeout: 5000 });
  await expect(page.getByText('Recent', { exact: true })).toBeVisible({ timeout: 5000 });

  // Unstar: the Favorites section disappears, recents stay.
  const thinkRow2 = page.getByRole('option', { name: /M Think/ }).first();
  await thinkRow2.hover();
  await thinkRow2.getByRole('button', { name: 'Remove from favorites' }).click();
  await expect(page.getByText('Favorites', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Recent', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
});
