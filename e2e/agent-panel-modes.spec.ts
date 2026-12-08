import { test, expect, type Page, type Route } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

/**
 * Ask AI panel is a Databricks-style floating card: rounded corners, 8px off
 * every viewport edge (no app header anymore). Desktop side mode pushes the
 * content row by panel width + 8px gap; narrow viewports overlay without
 * pushing. The 36px panel header (expand, chat tab, new chat, history,
 * more, close) carries no display-mode switcher, and the composer matches
 * fullscreen (@ mentions, + context menu, in-composer model picker pinned
 * bottom).
 */
const ORGS = [{ id: 'e2e-org', name: 'E2E Workspace', role: 'org:admin' }];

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
      } else if (path.startsWith('/api/ai-chat/threads/')) {
        body = { success: true, data: { id: 't-new', messages: [] } };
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

function aiPanel(page: Page) {
  // MetadataSidebar shares the same data-slot: the agent card is the
  // non-inert one whenever it is open.
  return page.locator("aside[data-slot='ask-ai-panel']:not([inert])");
}

async function openPanel(page: Page) {
  // Two 'Open AI Assistant' buttons exist on PageContainer pages (rail Ask
  // AI row + in-page toolbar button) — both open the same drawer.
  await page.getByRole('button', { name: 'Open AI Assistant' }).first().click();
  const panel = aiPanel(page);
  await expect(panel).toBeVisible({ timeout: 15_000 });
  return panel;
}

test('card geometry, no app header, fullscreen-parity composer', async ({ page }) => {
  await stubZitadelAuth(page);
  await mockGateway(page);
  await page.goto('/w/e2e-org/data-sources', { waitUntil: 'commit' });
  await expect(page.getByRole('heading', { name: 'Data Sources' })).toBeVisible({
    timeout: 15_000
  });
  const panel = await openPanel(page);
  const viewport = page.viewportSize() ?? { width: 1280, height: 800 };
  const desktop = viewport.width >= 1280;
  const phone = viewport.width < 768;

  // Floating-card geometry: 8px off every viewport edge (no app header),
  // rounded corners. Phones render a
  // bottom sheet instead. The open transition animates width over 300ms —
  // wait for two identical consecutive widths so the box (and the content
  // push, which transitions in lockstep) reflects the resting geometry.
  let lastWidth = -1;
  await expect
    .poll(
      async () => {
        const width = Math.round((await panel.boundingBox())?.width ?? 0);
        const settled = width > 0 && width === lastWidth ? width : -1;
        lastWidth = width;
        return settled;
      },
      { timeout: 8000 }
    )
    .toBeGreaterThan(0);
  const box = await panel.boundingBox();
  expect(box).not.toBeNull();
  if (!phone) {
    expect(Math.round(box!.y)).toBe(8);
    expect(Math.round(viewport.width - (box!.x + box!.width))).toBe(8);
    expect(Math.round(viewport.height - (box!.y + box!.height))).toBe(8);
    const radius = await panel.evaluate((el) => getComputedStyle(el).borderRadius);
    expect(Number.parseFloat(radius)).toBeGreaterThan(0);
  }

  // No app header anymore — the rail owns brand/search/account now.
  await expect(page.locator('header')).toHaveCount(0);

  // Content push is panel width + 8px on desktop (viewport edge + seam in
  // one — the card carries no right gutter), zero on overlay.
  const insetMr = await page
    .locator('#main-content')
    .evaluate((el) => Number.parseFloat(getComputedStyle(el).marginRight));
  // NOTE: the push margin lives on the content CARD (parent), so the inset
  // itself carries no margin — assert against the card instead.
  const cardMr = await page
    .locator('#main-content')
    .evaluate((el) => Number.parseFloat(getComputedStyle(el.parentElement!).marginRight));
  if (desktop) {
    expect(insetMr).toBe(0);
    expect(Math.round(cardMr)).toBe(Math.round(box!.width) + 8);
  } else {
    expect(insetMr).toBe(0);
    expect(cardMr).toBe(0);
  }

  // 36px panel header, no display-mode switcher.
  const headerRow = panel.locator("[data-slot='ask-ai-panel-header']");
  expect(Math.round((await headerRow.boundingBox())?.height ?? 0)).toBe(36);
  await expect(panel.getByRole('button', { name: 'Display mode' })).toHaveCount(0);
  await expect(panel.getByRole('button', { name: 'Open full screen' })).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Start new chat' })).toBeVisible();
  await expect(panel.getByRole('button', { name: 'New chat' })).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Chat history' })).toBeVisible();
  await expect(panel.getByRole('button', { name: 'More options' })).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Close AI Assistant' })).toBeVisible();

  // Composer matches fullscreen: + context menu, one in-composer model
  // picker (none above the thread), @ placeholder, pinned input.
  await expect(panel.getByRole('button', { name: 'Add context' })).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Model' })).toHaveCount(1);
  await expect(panel.getByPlaceholder(/how can i help/i)).toBeVisible();

  // The + menu opens from the panel composer.
  await panel.getByRole('button', { name: 'Add context' }).click();
  await expect(page.getByText('Add photos & files')).toBeVisible({ timeout: 5000 });
  await page.keyboard.press('Escape');

  // Close hides the card.
  await panel.getByRole('button', { name: 'Close AI Assistant' }).click();
  await expect(panel).not.toBeVisible({ timeout: 5000 });
});
