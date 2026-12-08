import { test, expect, type Page, type Route } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

/**
 * Phase D-5.1 — P0 核心链路首批 E2E（全部 mock 后端 + 固定流，零 token）。
 *
 * 每条用例统一断言：
 *  1. 无 pageerror / console.error（React 运行时致命错误零容忍）；
 *  2. 无非预期失败网络请求（白名单见 ALLOWED_FAILURES）；
 *  3. 关键元素可见。
 *
 * 流内容与 gateway mock-llm（E2E_MOCK_LLM=1）的 5 场景同源，
 * 本文件用 page.route 复刻其线格式，保证"同样输入→同样输出"。
 */
const ORGS = [{ id: 'e2e-org', name: 'E2E Workspace', role: 'org:admin' }];

// 确实会失败但与被测行为无关的请求（如/favicon.ico）。
const ALLOWED_FAILURES: RegExp[] = [/favicon\.ico/];

interface Trackers {
  errors: string[];
  failed: string[];
}

function track(page: Page): Trackers {
  const t: Trackers = { errors: [], failed: [] };
  page.on('pageerror', (err) => t.errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    // Environmental resource-load noise (favicon, sandbox network flaps)
    // is not a product signal; real JS errors still fail the gate.
    if (/failed to load resource|ERR_NETWORK_CHANGED|ERR_INTERNET_DISCONNECTED/i.test(msg.text()))
      return;
    t.errors.push(`console.error: ${msg.text()}`);
  });
  page.on('response', (res) => {
    if (res.status() >= 400 && !ALLOWED_FAILURES.some((re) => re.test(res.url()))) {
      t.failed.push(`${res.status()} ${res.request().method()} ${res.url()}`);
    }
  });
  return t;
}

function expectClean(t: Trackers) {
  expect(t.errors, `console/page errors:\n${t.errors.join('\n')}`).toEqual([]);
  expect(t.failed, `failed requests:\n${t.failed.join('\n')}`).toEqual([]);
}

function sse(chunks: unknown[]): string {
  return chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('');
}

type StreamHandler = (body: Record<string, unknown>) => unknown[];

async function mockGateway(page: Page, stream: StreamHandler) {
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route) => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      if (process.env.DEBUG_GW) {
        console.log(`[gw] ${route.request().method()} ${path}${url.search}`);
      }
      if (route.request().method() === 'POST' && path === '/api/ai-chat/stream-v2') {
        let body: Record<string, unknown> = {};
        try {
          body = (route.request().postDataJSON() as Record<string, unknown>) ?? {};
        } catch {
          body = {};
        }
        if (process.env.DEBUG_GW) {
          const msgs = (body.messages as Array<{ role?: string }> | undefined) ?? [];
          const roles = msgs.map((m) => m.role).join(',');
          console.log(`[gw] roles=${roles} threadId=${body.threadId ?? null}`);
        }
        await route.fulfill({
          status: 200,
          contentType: 'text/event-stream',
          body: sse(stream(body))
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
        // getThreadWorkspace destructures { items }; a bare [] makes the
        // query fn return undefined and React Query logs an error.
        body = { success: true, data: { items: [] } };
      } else if (path === '/api/notebooks' && route.request().method() === 'POST') {
        body = { success: true, data: { notebook: NOTEBOOK_FIXTURE } };
      } else if (/^\/api\/notebooks\/[^/]+$/.test(path)) {
        if (route.request().method() === 'GET') {
          body = { success: true, data: { notebook: NOTEBOOK_FIXTURE } };
        } else {
          body = { success: true, data: { notebook: NOTEBOOK_FIXTURE } };
        }
      } else if (path === '/api/knowledge/files') {
        body = {
          success: true,
          data: { files: [], summary: { total: 0, processing: 0, failed: 0, storageBytes: 0 } }
        };
      } else if (path === '/api/datasets/preview' && route.request().method() === 'POST') {
        body = {
          success: true,
          data: {
            schema: [{ name: 'order_id' }, { name: 'region' }, { name: 'amount' }],
            rows: [{ order_id: 1001, region: 'north', amount: 120.5 }],
            row_count: 1,
            truncated: false,
            warnings: []
          }
        };
      }
      await route.fulfill({ status: 200, contentType: 'application/json', json: body });
    }
  );
}

async function composerOf(page: Page) {
  // Two composer instances exist (page + docked panel); the visible page one
  // comes first. Never use bare .first() on role=textbox — the sidebar
  // "Search chats" box wins that race.
  const composer = page.getByPlaceholder(/how can i help/i).first();
  try {
    await expect(composer).toBeVisible({ timeout: 15_000 });
  } catch (e) {
    const boxes = page.getByRole('textbox');
    const n = await boxes.count();
    const dump: string[] = [];
    for (let i = 0; i < n; i++) {
      dump.push(await boxes.nth(i).evaluate((el) => (el as HTMLElement).outerHTML.slice(0, 200)));
    }
    throw new Error(`composer missing; textboxes=${n}: ${dump.join(' || ')}`);
  }
  return composer;
}

async function send(page: Page, text: string) {
  // Scope to <main>: the docked panel (when open) mounts a second Thread
  // whose composer shares the placeholder; bare page-wide locators race.
  const scope = page.getByRole('main');
  const composer = scope.getByPlaceholder(/how can i help/i).first();
  await expect(composer).toBeVisible({ timeout: 15_000 });
  // Fill-then-assert is racy here: assistant-ui syncs composer state from
  // its own store and can wipe an externally set value. Real keystrokes
  // update the store correctly. focus() (no hit-test) + pressSequentially
  // avoids the thread-viewport overlay that intercepts clicks.
  await composer.focus();
  await composer.pressSequentially(text, { delay: 10 });
  await expect(composer).toHaveValue(text, { timeout: 10_000 });
  // The composer accepts Enter before the runtime is ready and then drops
  // the send silently — wait for the send button to enable first, then
  // submit with the keyboard (the button itself can sit under the
  // thread-viewport overlay).
  const sendButton = page
    .getByRole('main')
    .getByRole('button', { name: /send message/i })
    .first();
  await expect(sendButton).toBeEnabled({ timeout: 15_000 });
  await page.keyboard.press('Enter');
}

// Notebook fixture for the notebook P0 flow. One markdown + one SQL cell;
// the SQL previews through /api/datasets/preview (mocked above).
const NOTEBOOK_FIXTURE = {
  id: 'nb-e2e',
  title: 'E2E pipeline',
  description: null,
  cells: [
    { id: 'cell-md', kind: 'markdown', content: '## Transform' },
    { id: 'cell-sql', kind: 'sql', content: 'SELECT order_id, region, amount FROM e2e_orders' }
  ],
  sources: [],
  datasetId: null,
  createdBy: 'u-e2e',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z'
};

// 与 gateway mock-llm text 场景同源的固定答案。
const FIXTURE_TEXT = 'north region widget sales total 265.45';

test('P0 agent text answer streams, cites, and adopts the thread', async ({ page }) => {
  const t = track(page);
  await stubZitadelAuth(page);
  await mockGateway(page, () => [
    { type: 'data-thread', data: { threadId: 't-new' } },
    { type: 'start' },
    { type: 'text-start', id: 'tx1' },
    { type: 'text-delta', id: 'tx1', delta: `${FIXTURE_TEXT} across 3 orders. ` },
    { type: 'text-delta', id: 'tx1', delta: 'Source: sales.csv.' },
    { type: 'text-end', id: 'tx1' },
    { type: 'finish' }
  ]);

  await page.goto('/w/e2e-org/agent', { waitUntil: 'commit' });
  await send(page, 'widget total [mock:text]');

  await expect(page.getByText(FIXTURE_TEXT).first()).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => page.url(), { timeout: 10_000 }).toContain('thread=t-new');
  expectClean(t);
});

test('P0 agent tool call renders the tool row and the citing answer', async ({ page }) => {
  const t = track(page);
  await stubZitadelAuth(page);
  await mockGateway(page, () => [
    { type: 'data-thread', data: { threadId: 't-tool' } },
    { type: 'start' },
    { type: 'start-step' },
    { type: 'tool-input-start', toolCallId: 'mock-call-1', toolName: 'query_file' },
    {
      type: 'tool-input-available',
      toolCallId: 'mock-call-1',
      toolName: 'query_file',
      input: {
        fileId: 'file-1',
        sql: "SELECT order_id FROM read_csv_auto('s3://chainlake-agent-files/sales.csv') LIMIT 200"
      }
    },
    {
      type: 'tool-output-available',
      toolCallId: 'mock-call-1',
      output: {
        file: { id: 'file-1', name: 'sales.csv' },
        columns: [{ name: 'order_id', type: 'Int64' }],
        rows: [{ order_id: 1001 }],
        rowCount: 3
      }
    },
    { type: 'finish-step' },
    { type: 'text-start', id: 'tx2' },
    { type: 'text-delta', id: 'tx2', delta: `${FIXTURE_TEXT}. Source: sales.csv.` },
    { type: 'text-end', id: 'tx2' },
    { type: 'finish' }
  ]);

  await page.goto('/w/e2e-org/agent', { waitUntil: 'commit' });
  await send(page, 'check the file [mock:tool]');

  // Official Run activity is open by default; the tool row lives inside its
  // disclosure, so no extra expand click is required.
  await expect(page.getByText('265.45').first()).toBeVisible({ timeout: 15_000 });
  const runActivity = page.locator('[data-slot="run-activity"]').first();
  await expect(runActivity).toBeVisible();
  await expect(runActivity.getByText(/used tool/i).first()).toBeVisible();
  await expect(runActivity.getByText('query_file').first()).toBeVisible();
  expectClean(t);
});

test('P0 agent aborted stream still shows partial text with zero page errors', async ({ page }) => {
  // 中途断流：服务端直接结束响应、无 finish 事件。
  // 当前断言：已到文本保留 + 无页面错误。完整收敛标准（composer 重启用、
  // 中断横幅）待与产品确认后加严，见 feature-inventory AGENT-006/007。
  const t = track(page);
  await stubZitadelAuth(page);
  await mockGateway(page, () => [
    { type: 'start' },
    { type: 'text-start', id: 'tx3' },
    { type: 'text-delta', id: 'tx3', delta: 'Partial answer before cutoff' }
  ]);

  await page.goto('/w/e2e-org/agent', { waitUntil: 'commit' });
  await send(page, 'long question [mock:abort]');

  await expect(page.getByText('Partial answer before cutoff').first()).toBeVisible({
    timeout: 15_000
  });
  await page.waitForTimeout(2000);
  expect(t.errors, `console/page errors:\n${t.errors.join('\n')}`).toEqual([]);
});

test('P0 catalog volume shows an unbound file and binds it', async ({ page }) => {
  const t = track(page);
  await stubZitadelAuth(page);
  let bound = false;
  const FILE_FIXTURE = {
    fileId: 'f-e2e',
    name: 'sop.pdf',
    mime: 'application/pdf',
    kind: 'document',
    sizeBytes: 1024,
    usageMode: 'search',
    status: 'ready',
    stage: null,
    chunkCount: 0,
    rowCount: 0,
    pages: null,
    error: null,
    isEphemeral: false,
    source: 'knowledge_page',
    updatedAt: '2026-01-01T00:00:00Z',
    tags: [],
    visibility: 'organization',
    sha256: null,
    folderId: null,
    description: null,
    knowledgeBound: false,
    bindingUpdatedAt: null,
    sheets: []
  };
  const DETAIL_FIXTURE = {
    ...FILE_FIXTURE,
    documentId: null,
    parserVersion: null,
    docMeta: null,
    sheets: [],
    sheetsTruncated: false
  };
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route: Route) => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      const method = route.request().method();
      let body: unknown = { success: true, data: [] };
      if (path === '/api/bootstrap') {
        body = {
          success: true,
          data: {
            slices: {
              organizations: { ok: true, data: { organizations: ORGS } },
              capabilities: { ok: true, data: {} },
              agentStatus: { ok: true, data: { enabled: true } },
              agentModels: { ok: true, data: [] },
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
      } else if (path === '/api/catalog/tree') {
        // Unified catalog tree (catalog-explorer refactor): the volume test
        // only needs the tree to resolve; files come from /api/knowledge/*.
        body = { success: true, data: { catalogs: [] } };
      } else if (path === '/api/volumes/folders') {
        body = { success: true, data: { folders: [] } };
      } else if (path === '/api/knowledge/files' && method === 'GET') {
        body = {
          success: true,
          data: {
            files: [{ ...FILE_FIXTURE, knowledgeBound: bound }],
            summary: { total: 1, processing: 0, failed: 0, storageBytes: 1024 }
          }
        };
      } else if (path === '/api/knowledge/files/f-e2e' && method === 'GET') {
        body = { success: true, data: { ...DETAIL_FIXTURE, knowledgeBound: bound } };
      } else if (path === '/api/knowledge/files/f-e2e/content') {
        body = {
          success: true,
          data: {
            kind: 'document',
            chunks: [{ seq: 0, page: 1, tokens: 12, text: 'Standard procedure.' }]
          }
        };
      } else if (path === '/api/knowledge/files/f-e2e/usages') {
        body = { success: true, data: { usages: [] } };
      } else if (path === '/api/knowledge/files/f-e2e/preview') {
        await route.fulfill({
          status: 200,
          contentType: 'application/pdf',
          body: Buffer.from('%PDF-1.4 mock')
        });
        return;
      } else if (path === '/api/knowledge/files/f-e2e/binding' && method === 'GET') {
        body = {
          success: true,
          data: {
            fileId: 'f-e2e',
            bound,
            binding: bound
              ? { id: 'b-1', status: 'active', created_by: 'u', created_at: '', updated_at: '' }
              : null,
            indexable: true,
            processing: bound
              ? {
                  status: 'parsing',
                  chunkCount: 0,
                  error: null,
                  attempts: 0,
                  parserVersion: null,
                  startedAt: '',
                  updatedAt: ''
                }
              : null
          }
        };
      } else if (path === '/api/knowledge/files/f-e2e/bind' && method === 'POST') {
        bound = true;
        body = { success: true, data: { fileId: 'f-e2e', bound: true, indexStatus: 'parsing' } };
      }
      await route.fulfill({ status: 200, contentType: 'application/json', json: body });
    }
  );

  // Volume is the single upload surface; the file is stored unbound.
  await page.goto('/w/e2e-org/catalog?volume=1', { waitUntil: 'commit' });
  await expect(page.getByText('sop.pdf').first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('File only').first()).toBeVisible({ timeout: 10_000 });

  // File detail → Knowledge tab → explicit bind (no auto-indexing).
  await page.getByRole('button', { name: 'sop.pdf' }).first().click();
  await expect(page).toHaveURL(/fileId=f-e2e/, { timeout: 10_000 });
  await page.getByRole('tab', { name: /knowledge/i }).click();
  await page.getByRole('button', { name: /bind to knowledge/i }).click();
  await expect(page.getByText('Knowledge bound').first()).toBeVisible({ timeout: 15_000 });
  expectClean(t);
});

test('P0 notebook runs a sql cell and renders rows', async ({ page }) => {
  const t = track(page);
  await stubZitadelAuth(page);
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route: Route) => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      if (process.env.DEBUG_GW) {
        let preview = '';
        try {
          preview = JSON.stringify(route.request().postDataJSON()).slice(0, 160);
        } catch {
          preview = '';
        }
        console.log(`[gw-nb] ${route.request().method()} ${path} ${preview}`);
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
              agentModels: { ok: true, data: [] },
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
      } else if (path === '/api/data-connections') {
        body = {
          success: true,
          data: [{ id: 'dc-1', name: 'E2E DB', db_type: 'clickhouse', database: 'e2e' }]
        };
      } else if (path === '/api/notebooks' && route.request().method() === 'GET') {
        body = { success: true, data: { notebooks: [NOTEBOOK_FIXTURE] } };
      } else if (path === '/api/notebooks' && route.request().method() === 'POST') {
        body = { success: true, data: { notebook: NOTEBOOK_FIXTURE } };
      } else if (/^\/api\/notebooks\/[^/]+$/.test(path)) {
        body = { success: true, data: { notebook: NOTEBOOK_FIXTURE } };
      } else if (/^\/api\/datasets(\/|$)/.test(path)) {
        if (path === '/api/datasets/preview' && route.request().method() === 'POST') {
          body = {
            success: true,
            data: {
              schema: [{ name: 'order_id' }, { name: 'region' }, { name: 'amount' }],
              rows: [{ order_id: 1001, region: 'north', amount: 120.5 }],
              row_count: 1,
              truncated: false,
              warnings: []
            }
          };
        } else {
          body = {
            success: true,
            data: []
          };
        }
      } else if (path === '/api/knowledge/files') {
        body = {
          success: true,
          data: { files: [], summary: { total: 0, processing: 0, failed: 0, storageBytes: 0 } }
        };
      } else if (path === '/api/query/format' || path === '/api/data-explorer/format') {
        body = { success: true, data: { sql: 'SELECT 1' } };
      } else if (path === '/api/query/intellisense') {
        body = { success: true, data: { keywords: [], functions: [] } };
      }
      await route.fulfill({ status: 200, contentType: 'application/json', json: body });
    }
  );

  // Data Prep is the pipeline management center; "New pipeline" mints a
  // notebook and lands on its stable /notebooks/:id URL.
  await page.goto('/w/e2e-org/data-prep', { waitUntil: 'commit' });
  await page
    .getByRole('button', { name: /new pipeline/i })
    .first()
    .click();
  await expect(page).toHaveURL(/\/notebooks\/nb-e2e/, { timeout: 15_000 });

  // The SQL cell reuses the shared SQL editor component.
  const editor = page.getByRole('textbox', { name: /sql query editor/i }).first();
  await expect(editor).toBeVisible({ timeout: 15_000 });

  // Per-cell Run previews through the governed dry-run endpoint; the result
  // renders inline below the cell.
  const run = page.getByRole('button', { name: 'Run' }).first();
  await expect(run).toBeEnabled({ timeout: 10_000 });
  await run.click();
  await expect(page.getByText('north').first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('order_id').first()).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText(/120\.50?/).first()).toBeAttached({ timeout: 10_000 });
  expectClean(t);
});
