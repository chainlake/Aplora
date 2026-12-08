import { test, expect, type Page } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

// Official-runtime smoke (default ON; set VITE_AGENT_OFFICIAL_RUNTIME=0
// to exercise the legacy fallback instead):
//
//   npx playwright test e2e/official-runtime-smoke.spec.ts
//
// Mocks the whole backend, including a canned UIMessage SSE stream for
// POST /api/ai-chat/stream-v2, and asserts:
//   1. no thread is pre-created (lazy server-side creation),
//   2. the assistant answer streams token-by-token into the thread,
//   3. the server-minted thread id is adopted into the URL.

const FLAG_OFF = process.env.VITE_AGENT_OFFICIAL_RUNTIME === '0';
test.skip(
  FLAG_OFF,
  'requires the default official runtime (VITE_AGENT_OFFICIAL_RUNTIME=0 opts out)'
);

const PROJECT = {
  id: 'e2e-proj-1',
  orgId: 'e2e-org',
  name: 'E2E Official Smoke',
  description: 'Mocked project.',
  createdAt: '2024-01-01T00:00:00Z',
  updatedAt: '2024-01-01T00:00:00Z',
  createdBy: 'e2e-user',
  memberCount: 1,
  dashboardCount: 0,
  threadCount: 0,
  isDefault: 1,
  isDisabled: 0
};
const ORGS = [
  {
    id: 'e2e-org',
    name: 'E2E Org',
    role: 'org:admin',
    createdAt: '2024-01-01T00:00:00Z',
    updatedAt: '2024-01-02T00:00:00Z'
  }
];

const THREADS = [
  {
    id: 't-old-1',
    userId: 'u-e2e',
    title: 'What was last week revenue?',
    connectionId: null,
    createdAt: '2024-01-02T00:00:00Z',
    updatedAt: '2024-01-05T00:00:00Z'
  },
  {
    id: 't-old-2',
    userId: 'u-e2e',
    title: 'Compare signups by region',
    connectionId: null,
    createdAt: '2024-01-03T00:00:00Z',
    updatedAt: '2024-01-04T00:00:00Z'
  }
];

function sse(chunks: unknown[]): string {
  return chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('');
}

async function mockGateway(page: Page) {
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route) => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      const query = url.search;
      if (route.request().method() === 'POST' && path === '/api/ai-chat/stream-v2') {
        let body: { threadId?: string | null } | null = null;
        try {
          body = route.request().postDataJSON() as { threadId?: string | null } | null;
        } catch {
          body = null;
        }
        // Lazy creation: the first turn arrives without a thread id.
        expect(body?.threadId ?? null).toBe(null);
        await route.fulfill({
          status: 200,
          contentType: 'text/event-stream',
          body: sse([
            { type: 'data-thread', data: { threadId: 't-new' } },
            { type: 'start' },
            { type: 'text-start', id: 'tx1' },
            { type: 'text-delta', id: 'tx1', delta: 'Hi ' },
            { type: 'text-delta', id: 'tx1', delta: 'there' },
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
      } else if (path.startsWith('/api/ai-chat/threads/')) {
        const detailId = path.split('/').pop()?.split('?')[0] ?? 't-new';
        const detailMessages =
          detailId === 't-old-1'
            ? [
                {
                  id: 'm-hist-1',
                  threadId: 't-old-1',
                  role: 'user',
                  content: 'old question',
                  createdAt: '2024-01-05T00:00:00Z'
                },
                {
                  id: 'm-hist-2',
                  threadId: 't-old-1',
                  role: 'assistant',
                  content: 'old persisted answer',
                  createdAt: '2024-01-05T00:00:01Z'
                }
              ]
            : [];
        body = { success: true, data: { id: detailId, messages: detailMessages } };
      } else if (path === '/api/ai-chat/threads') {
        body = query.includes('limit=')
          ? { success: true, data: { threads: THREADS, nextCursor: null } }
          : { success: true, data: THREADS };
      } else if (path.includes('/dashboard-folders')) {
        body = { success: true, data: [] };
      }
      await route.fulfill({ status: 200, contentType: 'application/json', json: body });
    }
  );
}

test('official runtime streams tokens and adopts the minted thread', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
  });

  await stubZitadelAuth(page);
  await mockGateway(page);

  // Welcome (no thread yet): the URL must stay thread-less before send.
  await page.goto(`/p/${PROJECT.id}/agent`);
  await page.waitForLoadState('networkidle').catch(() => {});
  expect(page.url()).not.toContain('thread=');

  const composer = page.getByRole('textbox').first();
  await expect(composer).toBeVisible({ timeout: 15_000 });
  await composer.fill('hello official');
  await page.keyboard.press('Enter');

  // Token-by-token arrival, then the settled answer.
  await expect(page.getByText('Hi there')).toBeVisible({ timeout: 15_000 });
  // Server-minted thread adopted into the URL without a round trip.
  await expect.poll(() => page.url(), { timeout: 10_000 }).toContain('thread=t-new');

  const fatal = errors.filter(
    (e) =>
      e.includes('Minified React error') ||
      e.includes('Uncaught') ||
      e.includes('is not a function') ||
      e.includes('Cannot read prop') ||
      e.includes('is not defined')
  );
  expect(fatal, `fatal runtime errors:\n${fatal.join('\n')}`).toEqual([]);
});

test('sidebar lists existing threads on the official runtime', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
  });

  await stubZitadelAuth(page);
  await mockGateway(page);

  // Existing thread: history seeds from the server, rows from the runtime
  // thread list. Both surfaces must agree (regression: rows rendered from
  // the runtime adapter, which the official runtime previously omitted).
  await page.goto(`/p/${PROJECT.id}/agent?thread=t-old-1`);
  await expect(page.getByRole('button', { name: /switch project/i })).toBeVisible({
    timeout: 15_000
  });
  await expect(page.getByText('What was last week revenue?').first()).toBeVisible({
    timeout: 10_000
  });
  await expect(page.getByText('Compare signups by region').first()).toBeVisible({
    timeout: 10_000
  });

  const fatal = errors.filter(
    (e) =>
      e.includes('Minified React error') ||
      e.includes('Uncaught') ||
      e.includes('is not a function') ||
      e.includes('Cannot read prop') ||
      e.includes('is not defined')
  );
  expect(fatal, `fatal runtime errors:\n${fatal.join('\n')}`).toEqual([]);
});

test('switching threads and starting fresh chats replaces the conversation', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
  });

  await stubZitadelAuth(page);
  await mockGateway(page);

  // Seeded history renders (not just the sidebar rows).
  await page.goto(`/p/${PROJECT.id}/agent?thread=t-old-1`);
  await expect(page.getByLabel('Switch project').first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('old persisted answer').first()).toBeVisible({ timeout: 10_000 });

  // Switching threads swaps the conversation (no stale messages).
  const sidebar = page.getByText('Compare signups by region').first();
  await sidebar.scrollIntoViewIfNeeded().catch(() => {});
  await page.getByRole('button', { name: 'Compare signups by region' }).first().click();
  await expect.poll(() => page.url(), { timeout: 10_000 }).toContain('thread=t-old-2');
  await expect(page.getByText('old persisted answer')).toHaveCount(0);

  // New chat returns to the welcome screen (no stale messages).
  await page
    .getByRole('button', { name: /new chat/i })
    .first()
    .click();
  await expect.poll(() => page.url(), { timeout: 10_000 }).not.toContain('thread=');
  await expect(page.getByText('old persisted answer')).toHaveCount(0);

  const fatal = errors.filter(
    (e) =>
      e.includes('Minified React error') ||
      e.includes('Uncaught') ||
      e.includes('is not a function') ||
      e.includes('Cannot read prop') ||
      e.includes('is not defined')
  );
  expect(fatal, `fatal runtime errors:\n${fatal.join('\n')}`).toEqual([]);
});
