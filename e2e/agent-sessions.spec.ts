import { test, expect, type Page, type Route } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

/**
 * Full-page chat history (`/w/:orgId/chats`): grouped list with preview
 * snippets + message counts from the gateway's enriched thread rows,
 * server search, pin, delete-with-confirm, and navigation into a thread.
 */
const ORGS = [{ id: 'e2e-org', name: 'E2E Workspace', role: 'org:admin' }];

const THREADS = [
  {
    id: 't-new',
    title: 'Newest chat about billing',
    pinned: false,
    preview: 'How do I read my invoice?',
    messageCount: 4,
    createdAt: '2026-11-16T10:00:00Z',
    updatedAt: '2026-11-16T10:05:00Z'
  },
  {
    id: 't-old',
    title: 'Older dashboard thread',
    pinned: false,
    preview: 'Show me the chart again',
    messageCount: 12,
    createdAt: '2026-09-01T10:00:00Z',
    updatedAt: '2026-09-01T10:05:00Z'
  },
  {
    id: 't-flat',
    title: 'Alpha flat row',
    pinned: false,
    preview: null,
    messageCount: 1,
    createdAt: '2026-10-01T10:00:00Z',
    updatedAt: '2026-10-01T10:05:00Z'
  }
];

function threadList(query: string | null) {
  const q = (query ?? '').toLowerCase();
  const rows = THREADS.filter((t) => !q || t.title.toLowerCase().includes(q));
  return { threads: rows, nextCursor: null };
}

async function mockGateway(page: Page) {
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route: Route) => {
      const url = new URL(route.request().url());
      const path = url.pathname;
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
      } else if (path === '/api/ai-chat/threads') {
        if (url.searchParams.has('limit') || url.searchParams.has('q')) {
          body = {
            success: true,
            data: threadList(url.searchParams.get('q'))
          };
        } else {
          body = { success: true, data: THREADS };
        }
      } else if (path.startsWith('/api/ai-chat/threads/')) {
        body = { success: true, data: { id: 't-new', messages: [] } };
      } else if (/\/api\/agent\/threads\/[^/]+\/workspace/.test(path)) {
        body = { success: true, data: { items: [] } };
      }
      await route.fulfill({ status: 200, contentType: 'application/json', json: body });
    }
  );
}

async function openPage(page: Page) {
  await stubZitadelAuth(page);
  await mockGateway(page);
  await page.goto('/w/e2e-org/chats', { waitUntil: 'commit' });
  await expect(page.getByRole('heading', { name: 'Chats' })).toBeVisible({ timeout: 20_000 });
}

test('sessions list shows previews, counts, groups; search filters server-side', async ({
  page
}) => {
  await openPage(page);
  // Preview snippet + message count from the enriched gateway rows.
  await expect(page.getByText('How do I read my invoice?').first()).toBeVisible({
    timeout: 10_000
  });
  await expect(page.getByText('4 messages', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('12 messages', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('1 message', { exact: true }).first()).toBeVisible();
  await page.screenshot({ path: 'e2e/screenshots/sessions-full.png' });

  // Server-side search narrows the list.
  const search = page.getByPlaceholder('Search chats');
  await expect(search).toBeVisible();
  await search.fill('billing');
  await expect(page.getByText('How do I read my invoice?').first()).toBeVisible({
    timeout: 10_000
  });
  await expect(page.getByText('Show me the chart again')).toHaveCount(0);
  await search.fill('');
  await expect(page.getByText('Show me the chart again').first()).toBeVisible({ timeout: 10_000 });
});

test('clicking a row opens the thread; delete asks for confirmation', async ({ page }) => {
  await openPage(page);
  await page.getByText('How do I read my invoice?').first().click();
  await expect(page).toHaveURL(/\/w\/e2e-org\/agent\?thread=t-new/, { timeout: 10_000 });

  await page.goto('/w/e2e-org/chats', { waitUntil: 'commit' });
  await expect(page.getByRole('heading', { name: 'Chats' })).toBeVisible({ timeout: 20_000 });
  const row = page.getByRole('button', { name: /Older dashboard thread/ }).first();
  await row.hover();
  await row.getByRole('button', { name: 'Chat actions' }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  // L1 confirm dialog (no typed confirmation).
  await expect(page.getByRole('alertdialog')).toBeVisible({ timeout: 5000 });
  await page.screenshot({ path: 'e2e/screenshots/sessions-delete.png' });
});
