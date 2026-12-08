import { expect, test, type Page, type Route } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

/**
 * Plan 016: agent → notebook handoff with recall grounding.
 * The agent emits a `run_select_query` tool call; the thread row shows the
 * frozen SQL with a Grounding disclosure and a "Prepare in Data Prep"
 * action that seeds `data-prep/new?notebook=` with a design + SQL cell.
 * Gateway is fully mocked; the recall endpoint 404s (Gateway follow-up),
 * so the card stays collapsed and no fallback fetch fires.
 */
const ORGS = [{ id: 'e2e-org', name: 'E2E Workspace', role: 'org:admin' }];
const SQL = 'SELECT * FROM analytics.orders';

function sse(chunks: unknown[]): string {
  return chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('');
}

async function mockGateway(page: Page) {
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route: Route) => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      if (route.request().method() === 'POST' && path === '/api/ai-chat/stream-v2') {
        await route.fulfill({
          status: 200,
          contentType: 'text/event-stream',
          body: sse([
            { type: 'data-thread', data: { threadId: 't-ground' } },
            { type: 'start' },
            { type: 'start-step' },
            { type: 'tool-input-start', toolCallId: 'mock-sql-1', toolName: 'run_select_query' },
            {
              type: 'tool-input-available',
              toolCallId: 'mock-sql-1',
              toolName: 'run_select_query',
              input: { sql: SQL }
            },
            {
              type: 'tool-output-available',
              toolCallId: 'mock-sql-1',
              output: { columns: [{ name: 'order_id', type: 'Int64' }], rows: [{ order_id: 1 }] }
            },
            { type: 'finish-step' },
            { type: 'text-start', id: 'txg' },
            { type: 'text-delta', id: 'txg', delta: 'Orders selected.' },
            { type: 'text-end', id: 'txg' },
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
      } else if (path === '/api/knowledge/files') {
        body = { success: true, data: { files: [], total: 0 } };
      } else if (path === '/api/datasets') {
        body = { success: true, data: [] };
      }
      await route.fulfill({ status: 200, contentType: 'application/json', json: body });
    }
  );
}

test('agent sql row shows grounding and seeds a data-prep notebook', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await stubZitadelAuth(page);
  await mockGateway(page);

  await page.goto('/w/e2e-org/agent', { waitUntil: 'commit' });
  const scope = page.getByRole('main');
  const composer = scope.getByPlaceholder(/how can i help/i).first();
  await expect(composer).toBeVisible({ timeout: 15_000 });
  await composer.focus();
  await composer.pressSequentially('select orders [mock:grounding]', { delay: 10 });
  const sendButton = page
    .getByRole('main')
    .getByRole('button', { name: /send message/i })
    .first();
  await expect(sendButton).toBeEnabled({ timeout: 15_000 });
  await page.keyboard.press('Enter');

  const runActivity = page.locator('[data-slot="run-activity"]').first();
  await expect(runActivity).toBeVisible({ timeout: 15_000 });
  await expect(runActivity.getByText('run_select_query').first()).toBeVisible({ timeout: 15_000 });

  // SqlBlock body is collapsed by default; open the tool row.
  await runActivity.getByText('run_select_query').first().click();
  await expect(page.getByRole('button', { name: /prepare in data prep/i }).first()).toBeVisible({
    timeout: 10_000
  });
  await expect(page.getByRole('button', { name: /^grounding$/i }).first()).toBeVisible();

  // Handoff: seeds data-prep/new with a design cell + the SQL cell.
  await page
    .getByRole('button', { name: /prepare in data prep/i })
    .first()
    .click();
  await expect.poll(() => page.url(), { timeout: 10_000 }).toContain('/data-prep/new');
  await expect.poll(() => page.url(), { timeout: 10_000 }).toContain('notebook=');
  await expect(page.getByText('Design', { exact: true }).first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByLabel(/SQL cell \d/).first()).toHaveValue(SQL, { timeout: 10_000 });
  expect(errors).toEqual([]);
});

test('data-prep/new seeds cells from a ?notebook= payload', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await stubZitadelAuth(page);
  await mockGateway(page);

  const payload = Buffer.from(
    JSON.stringify({
      v: 1,
      cells: [
        { kind: 'design', content: '## Goal\n\nClean orders.' },
        { kind: 'sql', content: 'SELECT 1;' }
      ]
    })
  )
    .toString('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
  await page.goto(`/w/e2e-org/data-prep/new?notebook=${payload}`, { waitUntil: 'commit' });
  await expect(page.getByText('Design', { exact: true }).first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByLabel(/SQL cell \d/).first()).toHaveValue('SELECT 1;', {
    timeout: 10_000
  });
  expect(errors).toEqual([]);
});
