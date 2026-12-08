import { test, expect, type Page } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

// Agent URL/store sync: the shared thread id must survive sidebar
// round-trips without oscillating, and New chat must clear ?thread= once
// without the old id coming back (regression: two sync effects used to
// ping-pong the URL on every return to the agent page).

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
    title: 'old chat',
    connectionId: null,
    createdAt: '2024-01-05T00:00:00Z',
    updatedAt: '2024-01-05T00:00:00Z'
  }
];

async function mockGateway(page: Page) {
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route) => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      const query = url.search;
      let body: unknown = { success: true, data: [] };
      if (path === '/api/bootstrap') {
        body = {
          success: true,
          data: {
            slices: {
              organizations: { ok: true, data: { organizations: ORGS } },
              projects: { ok: true, data: [] },
              capabilities: { ok: true, data: {} }
            },
            resolvedOrgId: 'e2e-org',
            suggestedProjectId: null
          }
        };
      } else if (path === '/api/orgs/mine') {
        body = { success: true, data: { organizations: ORGS } };
      } else if (path === '/api/ai-chat/models') {
        body = { success: true, data: [{ id: 'm1', name: 'M1', provider: 'p', isDefault: true }] };
      } else if (path === '/api/ai-chat/status') {
        body = { success: true, data: { enabled: true } };
      } else if (path.startsWith('/api/ai-chat/threads/')) {
        const detailId = path.split('/').pop()?.split('?')[0] ?? 't-old-1';
        body = {
          success: true,
          data: {
            id: detailId,
            userId: 'u-e2e',
            title: 'old chat',
            connectionId: null,
            createdAt: '2024-01-05T00:00:00Z',
            updatedAt: '2024-01-05T00:00:00Z',
            messages: [
              {
                id: 'm1',
                threadId: detailId,
                role: 'user',
                content: 'old question',
                createdAt: '2024-01-05T00:00:00Z'
              },
              {
                id: 'm2',
                threadId: detailId,
                role: 'assistant',
                content: 'old persisted answer',
                createdAt: '2024-01-05T00:00:01Z'
              }
            ]
          }
        };
      } else if (path === '/api/ai-chat/threads') {
        body = query.includes('limit=')
          ? { success: true, data: { threads: THREADS, nextCursor: null } }
          : { success: true, data: THREADS };
      }
      await route.fulfill({ status: 200, contentType: 'application/json', json: body });
    }
  );
}

function collectFatal(page: Page, errors: string[]) {
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
  });
}

function expectNoFatal(errors: string[]) {
  const fatal = errors.filter(
    (e) =>
      e.includes('Minified React error') ||
      e.includes('Uncaught') ||
      e.includes('is not a function') ||
      e.includes('Cannot read prop') ||
      e.includes('is not defined') ||
      e.includes('AuiProvider')
  );
  expect(fatal, `fatal runtime errors:\n${fatal.join('\n')}`).toEqual([]);
}

test('sidebar round-trip keeps ?thread= stable', async ({ page }) => {
  const errors: string[] = [];
  collectFatal(page, errors);
  const urls: string[] = [];
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) urls.push(page.url());
  });

  await stubZitadelAuth(page);
  await mockGateway(page);

  await page.goto('/w/e2e-org/agent?thread=t-old-1');
  await expect(page.getByText('old persisted answer').first()).toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(2000);
  urls.length = 0;

  await page.getByRole('link', { name: 'SQL Editor' }).first().click();
  await expect(page).toHaveURL(/sql-editor/, { timeout: 10_000 });
  await page.waitForTimeout(800);
  await page.getByRole('link', { name: 'AI Agent' }).first().click();
  await expect(page).toHaveURL(/\/agent/, { timeout: 10_000 });
  await page.waitForTimeout(3000);

  expect(
    urls.length,
    `too many navigations after returning to agent:\n${urls.join('\n')}`
  ).toBeLessThan(6);
  expect(page.url()).toContain('thread=t-old-1');
  expectNoFatal(errors);
});

test('new chat clears ?thread= and stays cleared', async ({ page }) => {
  const errors: string[] = [];
  collectFatal(page, errors);

  await stubZitadelAuth(page);
  await mockGateway(page);

  await page.goto('/w/e2e-org/agent?thread=t-old-1');
  await expect(page.getByText('old persisted answer').first()).toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(1500);

  await page
    .getByRole('button', { name: /new chat/i })
    .first()
    .click();
  await expect.poll(() => page.url(), { timeout: 10_000 }).not.toContain('thread=');
  await page.waitForTimeout(2500);
  expect(page.url()).not.toContain('thread=');
  expectNoFatal(errors);
});
