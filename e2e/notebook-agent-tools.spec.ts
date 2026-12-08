import { expect, test, type Page, type Route } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

/**
 * Plan 022 batch 6: Agent notebook tools render end-to-end (UI half).
 * The Gateway executes for real in production; here every Gateway call is
 * mocked at the network edge with the exact tool-call shapes the Gateway
 * emits, so the spec pins what the user sees: two tool rows
 * (create_notebook → publish_notebook) plus the publish announcement.
 * The execution half (preview gate, zero-side-effect refusal, link-back)
 * is covered by Gateway integration tests in src/agents/tools.test.ts.
 * No real LLM, no business data.
 */
const ORGS = [{ id: 'e2e-org', name: 'E2E Workspace', role: 'org:admin' }];
const SQL = 'SELECT * FROM orders WHERE order_id > 0';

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
            { type: 'data-thread', data: { threadId: 't-notebook' } },
            { type: 'start' },
            { type: 'start-step' },
            { type: 'tool-input-start', toolCallId: 'mock-nb-1', toolName: 'create_notebook' },
            {
              type: 'tool-input-available',
              toolCallId: 'mock-nb-1',
              toolName: 'create_notebook',
              input: {
                title: 'Orders pipeline',
                sources: [{ id: 'orders', kind: 'upload', fileId: 'f-1' }],
                cells: [
                  { kind: 'markdown', content: '# Orders' },
                  { kind: 'sql', content: SQL }
                ]
              }
            },
            {
              type: 'tool-output-available',
              toolCallId: 'mock-nb-1',
              output: {
                notebookId: 'nb-1',
                title: 'Orders pipeline',
                cellCount: 2,
                datasetId: null,
                announcement: 'Created notebook "Orders pipeline" with 2 cells.'
              }
            },
            { type: 'finish-step' },
            { type: 'start-step' },
            { type: 'tool-input-start', toolCallId: 'mock-nb-2', toolName: 'publish_notebook' },
            {
              type: 'tool-input-available',
              toolCallId: 'mock-nb-2',
              toolName: 'publish_notebook',
              input: { notebookId: 'nb-1' }
            },
            {
              type: 'tool-output-available',
              toolCallId: 'mock-nb-2',
              output: {
                notebookId: 'nb-1',
                datasetId: 'ds-9',
                versionNumber: 1,
                rowCount: 1,
                announcement:
                  'Published notebook "Orders pipeline" as a workspace dataset (version 1, 1 rows).'
              }
            },
            { type: 'finish-step' },
            { type: 'text-start', id: 'txn' },
            { type: 'text-delta', id: 'txn', delta: 'Pipeline published.' },
            { type: 'text-end', id: 'txn' },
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

test('agent notebook loop renders create then publish with announcement', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await stubZitadelAuth(page);
  await mockGateway(page);

  await page.goto('/w/e2e-org/agent', { waitUntil: 'commit' });
  const scope = page.getByRole('main');
  const composer = scope.getByPlaceholder(/how can i help/i).first();
  await expect(composer).toBeVisible({ timeout: 15_000 });
  await composer.focus();
  await composer.pressSequentially('build me an orders pipeline', { delay: 10 });
  const sendButton = page
    .getByRole('main')
    .getByRole('button', { name: /send message/i })
    .first();
  await expect(sendButton).toBeEnabled({ timeout: 15_000 });
  await page.keyboard.press('Enter');

  const runActivity = page.locator('[data-slot="run-activity"]').first();
  await expect(runActivity).toBeVisible({ timeout: 15_000 });
  await expect(runActivity.getByText('create_notebook').first()).toBeVisible({ timeout: 15_000 });
  await expect(runActivity.getByText('publish_notebook').first()).toBeVisible({ timeout: 15_000 });
  await expect(runActivity.getByText('Published notebook "Orders pipeline"').first()).toBeVisible({
    timeout: 15_000
  });
  await expect(page.getByText('Pipeline published.').first()).toBeVisible({ timeout: 15_000 });
  expect(errors).toEqual([]);
});
