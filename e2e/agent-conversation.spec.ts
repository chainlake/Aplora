import { test, expect, type Page, type Route } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

/**
 * AI Agent conversation — opencode-parity verification (headers, chat
 * table dialect, composer chrome, fades, share entry point).
 *
 * Covers the Phase-4 agent-page remodel:
 *  - thread header row: title left, single Files action right (no Share
 *    button in the toolbar anymore)
 *  - assistant markdown tables use the chat dialect (muted frame, raised
 *    white body, 13px tabular), not the management data-table look
 *  - composer is a borderless floating card; header + composer fades exist
 *  - Share lives in each history row's "..." menu and opens the dialog
 *
 * Gateway is fully mocked; the streamed answer is fixed SSE (same line
 * format as e2e/p0-core.spec.ts), zero tokens.
 */
const ORGS = [{ id: 'e2e-org', name: 'E2E Workspace', role: 'org:admin' }];

const THREAD = {
  id: 't-titled',
  title: 'Q3 forecast review',
  updatedAt: new Date().toISOString(),
  createdAt: new Date().toISOString(),
  pinned: false,
  messageCount: 0
};

const TABLE_MD =
  'Here is the **breakdown**:\n\n## Regional totals\n\n| region | total |\n|---|---|\n| north | 265.45 |\n| south | 120.50 |\n\n# Title one\n\n### Title three\n\n#### Title four\n\n##### Title five\n\n###### Title six\n';

function track(page: Page) {
  const errors: string[] = [];
  page.on('pageerror', (err) =>
    errors.push(
      `pageerror: ${err.message} ::STACK:: ${(err.stack || '').split('\n').slice(0, 6).join(' <- ')}`
    )
  );
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    if (/failed to load resource/i.test(msg.text())) return;
    errors.push(`console.error: ${msg.text()}`);
  });
  return errors;
}

async function mockGateway(page: Page) {
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route) => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      const method = route.request().method();
      if (method === 'POST' && path === '/api/ai-chat/stream-v2') {
        const body = [
          { type: 'data-thread', data: { threadId: THREAD.id } },
          { type: 'start' },
          { type: 'text-start', id: 'tx1' },
          { type: 'text-delta', id: 'tx1', delta: TABLE_MD },
          { type: 'text-end', id: 'tx1' },
          { type: 'finish' }
        ];
        await route.fulfill({
          status: 200,
          contentType: 'text/event-stream',
          body: body.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('')
        });
        return;
      }
      let res: unknown = { success: true, data: [] };
      if (path === '/api/bootstrap') {
        res = {
          success: true,
          data: {
            slices: {
              organizations: { ok: true, data: { organizations: ORGS } },
              projects: { ok: true, data: [] },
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
        res = { success: true, data: { organizations: ORGS } };
      } else if (path === '/api/auth/capabilities') {
        res = { data: { organizationAdmin: true, platformAdmin: false, projectAdmin: true } };
      } else if (path === '/api/ai-chat/models') {
        res = { success: true, data: [{ id: 'm1', name: 'M1', provider: 'p', isDefault: true }] };
      } else if (path === '/api/ai-chat/status') {
        res = { success: true, data: { enabled: true } };
      } else if (path === '/api/ai-chat/threads') {
        // Paged (keyset) shape has limit=; the legacy list call has none.
        // Shapes must not be mixed: the wrong one fails the query silently.
        res = url.search.includes('limit=')
          ? { success: true, data: { threads: [THREAD], nextCursor: null } }
          : { success: true, data: [THREAD] };
      } else if (path === `/api/ai-chat/threads/${THREAD.id}`) {
        res = { success: true, data: { id: THREAD.id, messages: [] } };
      } else if (path === `/api/agent/sessions/${THREAD.id}/shares` && method === 'GET') {
        res = { success: true, data: [] };
      } else if (path.includes('/workspace')) {
        res = { success: true, data: { items: [] } };
      }
      await route.fulfill({ status: 200, contentType: 'application/json', json: res });
    }
  );
}

async function sendTablePrompt(page: Page) {
  const scope = page.getByRole('main');
  const composer = scope.getByPlaceholder(/how can i help/i).first();
  await expect(composer).toBeVisible({ timeout: 15_000 });
  await composer.focus();
  await composer.pressSequentially('show a breakdown table', { delay: 10 });
  const sendButton = scope.getByRole('button', { name: /send message/i }).first();
  await expect(sendButton).toBeEnabled({ timeout: 15_000 });
  await page.keyboard.press('Enter');
  await expect(page.locator('table').first()).toBeVisible({ timeout: 20_000 });
}

test('thread header shows title with a single Files action', async ({ page }) => {
  const errors = track(page);
  await stubZitadelAuth(page);
  await mockGateway(page);
  await page.goto('/w/e2e-org/agent?thread=t-titled', { waitUntil: 'commit' });

  // The ?thread= URL auto-selects the mocked thread. Wait until the
  // header row shows its title too (rail row alone is not enough).
  await expect(page.getByText('Q3 forecast review', { exact: true })).toHaveCount(2, {
    timeout: 10_000
  });
  const title = page.getByText('Q3 forecast review', { exact: true }).last();
  const header = await title.evaluate((node) => {
    const row = node.closest('div.h-10');
    if (!row) return null;
    const buttons = [...row.querySelectorAll('button')].map((b) => b.getAttribute('aria-label'));
    return { buttons };
  });
  expect(header).not.toBeNull();
  expect(header!.buttons).toHaveLength(1);
  expect(header!.buttons[0]).toMatch(/context/i);
  // No Share button in the toolbar anymore (Share moved to row menus).
  await expect(page.getByRole('button', { name: /^Share$/i })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('assistant table uses the chat dialect, composer floats, fades exist', async ({ page }) => {
  const errors = track(page);
  await stubZitadelAuth(page);
  await mockGateway(page);
  await page.goto('/w/e2e-org/agent', { waitUntil: 'commit' });
  await sendTablePrompt(page);

  const table = page.locator('table').first();
  const frame = table.locator('xpath=ancestor::div[contains(@class,"rounded")][1]');
  const frameBg = await frame.evaluate((el) => getComputedStyle(el).backgroundColor);
  const tdSize = await table
    .locator('td')
    .first()
    .evaluate((el) => getComputedStyle(el).fontSize);
  expect(tdSize).toBe('13px');
  // Framed (muted, not white card) container with a raised white body.
  expect(frameBg).not.toBe('rgb(255, 255, 255)');
  await expect(table.locator('tbody')).toBeVisible();

  // Chat body reads at Inter 440 on the card ink (opencode parity), not
  // the dimmed page ink: the assistant paragraph matches the thread
  // title's card-foreground exactly, in both themes.
  const main = page.getByRole('main');
  const para = main.locator('.aui-md-p').first();
  const title = main.getByText('Q3 forecast review', { exact: true }).last();
  const paraStyle = await para.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { weight: cs.fontWeight, color: cs.color };
  });
  const titleColor = await title.evaluate((el) => getComputedStyle(el).color);
  expect(paraStyle.weight).toBe('440');
  expect(paraStyle.color).toBe(titleColor);

  // Table type: 13px/440/tabular, 16px compact rows, 530 header.
  const tableStyle = await table.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { weight: cs.fontWeight, lineHeight: cs.lineHeight };
  });
  expect(tableStyle.weight).toBe('440');
  expect(tableStyle.lineHeight).toBe('16px');
  const thWeight = await table
    .locator('th')
    .first()
    .evaluate((el) => getComputedStyle(el).fontWeight);
  expect(thWeight).toBe('530');

  // Dividers only, never a grid: no left edge on first cells, no bottom
  // edge on the last row, hairline under every other row.
  const grid = await table.evaluate((el) => {
    const rows = [...el.querySelectorAll('tbody tr')];
    const firstCells = rows[0].querySelectorAll('td');
    const lastCells = rows[rows.length - 1].querySelectorAll('td');
    return {
      firstCellLeft: getComputedStyle(firstCells[0]).borderLeftWidth,
      midRowBottom: getComputedStyle(firstCells[1]).borderBottomWidth,
      lastRowBottom: getComputedStyle(lastCells[0]).borderBottomWidth,
      headerBottom: getComputedStyle(el.querySelector('thead th')!).borderBottomWidth
    };
  });
  expect(grid.firstCellLeft).toBe('0px');
  expect(grid.lastRowBottom).toBe('0px');
  expect(grid.headerBottom).toBe('0px');
  expect(parseFloat(grid.midRowBottom)).toBeGreaterThan(0);

  // Markdown strong renders at opencode bold 670, inheriting the 14px
  // body size (both apps: strong sets weight only, never size — a bold
  // subtitle line stays 14px, only h2 is 15px).
  const strongStyle = await main
    .locator('.aui-md-strong')
    .first()
    .evaluate((el) => {
      const cs = getComputedStyle(el);
      return { size: cs.fontSize, weight: cs.fontWeight };
    });
  expect(strongStyle.size).toBe('14px');
  expect(strongStyle.weight).toBe('670');

  // Composer input types at 13px regular 440 (opencode editor), not 450.
  const inputWeight = await main
    .getByPlaceholder(/how can i help/i)
    .first()
    .evaluate((el) => getComputedStyle(el).fontWeight);
  expect(inputWeight).toBe('440');

  // Markdown h2 subtitle renders at opencode 15px semibold.
  const h2Style = await main
    .locator('.aui-md-h2')
    .first()
    .evaluate((el) => {
      const cs = getComputedStyle(el);
      return { size: cs.fontSize, weight: cs.fontWeight };
    });
  expect(h2Style.size).toBe('15px');
  expect(h2Style.weight).toBe('600');

  // Full heading scale at opencode parity (size / weight / muted h4-h6).
  // Line-heights are 150% per level: h1 25.5px, h2 22.5px, h3-h6 21px.
  const headings = await main.evaluate(() => {
    const out: Array<Record<string, string>> = [];
    for (let i = 1; i <= 6; i++) {
      const el = document.querySelector(`.aui-md-h${i}`);
      if (!el) continue;
      const cs = getComputedStyle(el);
      out.push({
        level: `h${i}`,
        size: cs.fontSize,
        weight: cs.fontWeight,
        color: cs.color,
        lh: cs.lineHeight
      });
    }
    return out;
  });
  const expected: Record<string, { size: string; weight: string; lh: string }> = {
    h1: { size: '17px', weight: '600', lh: '25.5px' },
    h2: { size: '15px', weight: '600', lh: '22.5px' },
    h3: { size: '14px', weight: '670', lh: '21px' },
    h4: { size: '14px', weight: '530', lh: '21px' },
    h5: { size: '14px', weight: '530', lh: '21px' },
    h6: { size: '14px', weight: '530', lh: '21px' }
  };
  expect(headings.map((h) => h.level)).toEqual(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
  for (const h of headings) {
    expect(h.size, h.level).toBe(expected[h.level].size);
    expect(h.weight, h.level).toBe(expected[h.level].weight);
    expect(h.lh, h.level).toBe(expected[h.level].lh);
  }
  // h1-h3 read on the card ink; h4-h6 dim to muted, like opencode.
  // (Reference is the composer placeholder's ::placeholder color, which
  // carries text-muted-foreground in both themes.)
  const mutedColor = await main
    .getByPlaceholder(/how can i help/i)
    .first()
    .evaluate((el) => getComputedStyle(el, '::placeholder').color);
  for (const h of headings) {
    if (['h4', 'h5', 'h6'].includes(h.level)) {
      expect(h.color, h.level).toBe(mutedColor);
    } else {
      expect(h.color, h.level).toBe(titleColor);
    }
  }

  // Composer floats: transparent 1px border slot (keeps the drag-dashed
  // state from shifting layout) + raised shadow instead of a hairline.
  const composerBox = page
    .locator('[data-slot="aui_composer-shell"], [data-slot="aui-composer-shell"]')
    .first();
  const border = await composerBox.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { width: cs.borderTopWidth, color: cs.borderTopColor, shadow: cs.boxShadow };
  });
  expect(border.width).toBe('1px');
  expect(border.color).toBe('rgba(0, 0, 0, 0)');
  expect(border.shadow).not.toBe('none');

  // Footer chrome: 8px breathing room under the pill on a solid card
  // band, so scrolled turns never read through below the composer.
  const footerStyle = await main.locator('.aui-thread-viewport-footer').evaluate((el) => {
    const cs = getComputedStyle(el);
    return { bottom: cs.paddingBottom, bg: cs.backgroundColor };
  });
  expect(footerStyle.bottom).toBe('8px');
  expect(footerStyle.bg).not.toBe('rgba(0, 0, 0, 0)');

  // Header + composer fades exist once scrolled content is present
  // (scoped to main: the docked panel mounts a second composer).
  await expect(main.locator('.thread-header-fade')).toHaveCount(1);
  await expect(main.locator('.thread-composer-fade')).toHaveCount(1);

  await page.screenshot({ path: 'e2e/screenshots/agent-conversation-table.png' });
  expect(errors).toEqual([]);
});

test('share lives in the history row menu and opens the dialog', async ({ page }) => {
  // Desktop only: the row "..." menu is viewport-independent shared
  // chrome (verified here); on narrow screens the same menu lives inside
  // the history overlay drawer, whose open/close chrome is covered by
  // the existing overlay specs.
  test.skip((page.viewportSize()?.width ?? 0) < 1024, 'desktop rail rows');
  const errors = track(page);
  await stubZitadelAuth(page);
  await mockGateway(page);
  await page.goto('/w/e2e-org/agent', { waitUntil: 'commit' });

  const railRow = page.getByRole('button', { name: /Q3 forecast review/ }).first();
  await expect(railRow).toBeVisible({ timeout: 15_000 });
  await railRow.hover();
  const rowMenu = railRow.locator(
    'xpath=ancestor::div[contains(@class,"app-sidebar-item")][1]//*[@data-slot="dropdown-menu-trigger"]'
  );
  await expect(rowMenu).toBeVisible({ timeout: 10_000 });
  await rowMenu.click({ force: true });
  await expect(page.getByRole('menuitem', { name: /share/i })).toBeVisible({ timeout: 10_000 });
  await page.getByRole('menuitem', { name: /share/i }).click();
  await expect(page.getByRole('dialog')).toBeVisible({ timeout: 10_000 });
  expect(errors).toEqual([]);
});

test('assistant table renders in dark theme', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('theme', 'dark');
    // documentElement may not exist yet when init scripts run.
    try {
      document.documentElement?.classList?.add('dark');
    } catch {
      /* next-themes applies it on boot from localStorage */
    }
  });
  const errors = track(page);
  await stubZitadelAuth(page);
  await mockGateway(page);
  await page.goto('/w/e2e-org/agent', { waitUntil: 'commit' });
  await sendTablePrompt(page);
  await page.waitForTimeout(500);
  const frameBg = await page
    .locator('table')
    .first()
    .locator('xpath=ancestor::div[contains(@class,"rounded")][1]')
    .evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(frameBg).not.toBe('rgb(255, 255, 255)');
  await page.screenshot({ path: 'e2e/screenshots/agent-conversation-table-dark.png' });
  expect(errors).toEqual([]);
});
