/**
 * TEMPORARY diagnostic spec — Settings dialog right-edge crop investigation.
 * Opens the Settings dialog at several viewport widths and records:
 *  - dialog geometry
 *  - content scroll container geometry
 *  - the reported cut-off elements (Update profile / Add email / Verified badge)
 *  - descendants of the content container that overflow its right edge
 *
 * Run: npx playwright test e2e/diag-settings-crop.spec.ts
 */

import { test, expect, type Page } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

const OUT_DIR = 'e2e/screenshots/diag';

const PROJECT = {
  id: 'e2e-proj-1',
  orgId: 'e2e-org',
  name: 'E2E Settings Smoke',
  description: 'Mocked project',
  createdAt: '2024-01-01T00:00:00Z',
  updatedAt: '2024-01-01T00:00:00Z',
  createdBy: 'e2e-user',
  memberCount: 4,
  dashboardCount: 0,
  threadCount: 0,
  isDefault: 1,
  isDisabled: 0
};

async function mockGateway(page: Page) {
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route) => {
      const path = new URL(route.request().url()).pathname;
      let body: unknown = { success: true, data: [] };
      if (path === '/api/auth/capabilities') {
        body = { data: { organizationAdmin: true, platformAdmin: false, projectAdmin: true } };
      } else if (path === '/api/projects') {
        body = { success: true, data: [PROJECT] };
      } else if (path.includes('/dashboard-folders')) {
        body = { success: true, data: [] };
      } else if (path.startsWith('/api/projects/')) {
        body = { success: true, data: PROJECT };
      } else if (path === '/api/connectors/types') {
        body = { success: true, data: [] };
      } else if (
        path.startsWith('/api/ai-settings/shared-providers') ||
        path.startsWith('/api/ai-settings/shared-models')
      ) {
        body = { success: true, data: [] };
      } else if (path.startsWith('/api/ai-settings/')) {
        body = { success: true, data: [] };
      }
      await route.fulfill({ status: 200, contentType: 'application/json', json: body });
    }
  );
}

async function signIn(page: Page) {
  // Zitadel-era stub: seed the OIDC session so the app boots authenticated
  // without any external auth service (replaces @clerk/testing).
  await stubZitadelAuth(page);
}

async function openSettingsFromHeader(page: Page) {
  const header = page.locator('header').first();
  await header.locator('button').first().waitFor({ timeout: 15_000 });
  const inner = header.locator('button', { hasText: 'Account' }).first();
  await inner.locator('..').click();
  const settingsItem = page.getByRole('menuitem', { name: /^settings$/i });
  await settingsItem.waitFor({ timeout: 5_000 });
  await settingsItem.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible({ timeout: 10_000 });
  return dialog;
}

async function openSettingsDialog(page: Page) {
  await page.goto(`/p/${PROJECT.id}/overview`);
  await page.waitForLoadState('domcontentloaded');
  await page.waitForTimeout(1000);
  return openSettingsFromHeader(page);
}

test('measure dialog geometry at multiple widths', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(`[pageerror] ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`[console:error] ${m.text().slice(0, 300)}`);
  });

  await page.setViewportSize({ width: 700, height: 900 });
  await signIn(page);
  await mockGateway(page);
  await page.waitForTimeout(1500);

  await openSettingsDialog(page);

  const widths = [700];
  for (const width of widths) {
    await page.setViewportSize({ width, height: 900 });
    await page.waitForTimeout(500);

    const ps = await page.evaluate(() => ({
      innerWidth: window.innerWidth,
      bodyScrollWidth: document.body.scrollWidth,
      hasRoot: !!document.querySelector('#root'),
      rootChildren: document.querySelector('#root')?.childElementCount ?? -1,
      hasHeader: !!document.querySelector('header'),
      headerButtons: document.querySelector('header')?.querySelectorAll('button').length ?? -1,
      bodyText: (document.body.innerText ?? '').replace(/\n/g, '\\n').slice(0, 120)
    }));
    console.log(`  [state@${width}] ${JSON.stringify(ps)}`);
    console.log(`  [errors@${width}] ${errors.length ? errors.join(' | ').slice(0, 600) : 'none'}`);

    // Reopen the dialog at each width to avoid stale state.
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    let d = page.getByRole('dialog');
    const visible = (await d.count()) > 0 && (await d.isVisible().catch(() => false));
    if (!visible) {
      await page.keyboard.press('Escape').catch(() => {});
      await page.waitForTimeout(300);
      d = await openSettingsFromHeader(page);
    }
    await d
      .getByRole('tab', { name: /profile/i })
      .click()
      .catch(() => {});
    await page.waitForTimeout(700);

    const data = await d.evaluate((el: HTMLElement) => {
      const rect = el.getBoundingClientRect();
      return {
        viewport: window.innerWidth,
        dialogRect: { x: rect.x, width: rect.width, right: rect.right }
      };
    });

    const contentScroll = d.locator('div.overflow-y-auto.p-6').first();
    const contentInfo = await contentScroll.evaluate((el: HTMLElement) => {
      const r = el.getBoundingClientRect();
      return {
        clientWidth: el.clientWidth,
        offsetWidth: el.offsetWidth,
        scrollWidth: el.scrollWidth,
        clientHeight: el.clientHeight,
        scrollHeight: el.scrollHeight,
        scrollbarWidth: el.offsetWidth - el.clientWidth,
        hasOverflowY: el.scrollHeight > el.clientHeight,
        rect: { x: r.x, width: r.width, right: r.right }
      };
    });

    // Measure the content container's min-content width and find the widest
    // descendant by min-content (the element that forces the grid column wide).
    const minInfo = await contentScroll.evaluate((el) => {
      const base = el.getBoundingClientRect().width;
      const saved = el.style.width;
      el.style.width = 'min-content';
      const mc = el.getBoundingClientRect().width;
      el.style.width = saved;
      type W = { w: number; cls: string; tag: string; text: string };
      const all: W[] = [];
      el.querySelectorAll<HTMLElement>('*').forEach((n) => {
        const cs = getComputedStyle(n);
        if (cs.position === 'absolute' || cs.position === 'fixed') return;
        const prev = n.style.width;
        n.style.width = 'min-content';
        const w = n.getBoundingClientRect().width;
        n.style.width = prev;
        if (w > 0) {
          all.push({
            w,
            cls: (n.className ?? '').toString().slice(0, 90),
            tag: n.tagName.toLowerCase(),
            text: (n.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 45)
          });
        }
      });
      all.sort((a, b) => b.w - a.w);
      return { baseContentWidth: base, minContentWidth: mc, top: all.slice(0, 8) };
    });
    console.log(
      `  [min-content] contentBase=${minInfo.baseContentWidth.toFixed(1)} ` +
        `contentMinContent=${minInfo.minContentWidth.toFixed(1)}`
    );
    for (const w of minInfo.top) {
      console.log(`    top: ${w.tag} w=${w.w.toFixed(1)} cls="${w.cls}" text="${w.text}"`);
    }

    // Find descendants overflowing the content container's right edge.
    const overflowing = await contentScroll.evaluate((el: HTMLElement) => {
      const r = el.getBoundingClientRect();
      const out: { tag: string; cls: string; right: number; width: number; text: string }[] = [];
      el.querySelectorAll<HTMLElement>('*').forEach((n) => {
        const nr = n.getBoundingClientRect();
        if (nr.width > 0 && nr.right > r.right + 0.5 && nr.right - r.right <= 120) {
          out.push({
            tag: n.tagName.toLowerCase(),
            cls: (n.className ?? '').toString().slice(0, 90),
            right: nr.right,
            width: nr.width,
            text: (n.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 30)
          });
        }
      });
      return out.slice(0, 25);
    });

    interface RectInfo {
      rect: { x: number; width: number; right: number };
      offsetWidth: number;
      scrollWidth: number;
      text: string;
    }

    const measure = async (loc: ReturnType<typeof d.locator>, label: string) => {
      const n = await loc.count();
      if (!n) {
        console.log(`  [${label}] NOT FOUND`);
        return undefined;
      }
      const info = await loc.first().evaluate(
        (el: HTMLElement): RectInfo => ({
          rect: (() => {
            const r = el.getBoundingClientRect();
            return { x: r.x, width: r.width, right: r.right };
          })(),
          offsetWidth: el.offsetWidth,
          scrollWidth: el.scrollWidth,
          text: (el.textContent ?? '').trim().slice(0, 40)
        })
      );
      console.log(
        `  [${label}] text="${info.text}" rect=${JSON.stringify(info.rect)} ` +
          `offsetW=${info.offsetWidth} scrollW=${info.scrollWidth} ` +
          `beyondContentRight=${(info.rect.right - contentInfo.rect.right).toFixed(1)}px ` +
          `beyondDialogRight=${(info.rect.right - data.dialogRect.right).toFixed(1)}px`
      );
      return info;
    };

    console.log(`\n=== viewport=${data.viewport}px dialog=${JSON.stringify(data.dialogRect)} ===`);
    console.log(
      `  [content-scroll] clientW=${contentInfo.clientWidth} offsetW=${contentInfo.offsetWidth} ` +
        `scrollbarW=${contentInfo.scrollbarWidth} scrollW=${contentInfo.scrollWidth} ` +
        `h=${contentInfo.clientHeight}/${contentInfo.scrollHeight} overflowY=${contentInfo.hasOverflowY} ` +
        `rect=${JSON.stringify(contentInfo.rect)}`
    );

    await measure(d.getByRole('button', { name: /^update profile$/i }), 'Update profile');
    await measure(d.getByRole('button', { name: /^add email$/i }).first(), 'Add email');
    await measure(d.getByText('Verified', { exact: true }).first(), 'Verified badge');

    console.log('  [overflowing descendants]:');
    if (!overflowing.length) console.log('    (none)');
    for (const o of overflowing) {
      console.log(
        `    ${o.tag} right=${o.right.toFixed(1)} w=${o.width.toFixed(1)} cls="${o.cls}" text="${o.text}"`
      );
    }

    // FIX-direction experiment: compare candidate fixes.
    const fixTest = await d.evaluate((popup) => {
      const content = document.querySelector<HTMLElement>('div.overflow-y-auto.p-6');
      const nav = content?.parentElement?.querySelector<HTMLElement>('div.flex-col');
      const btn = Array.from(document.querySelectorAll('button')).find((b) =>
        (b.textContent ?? '').trim().includes('Update profile')
      );
      const measure = () => {
        void popup.getBoundingClientRect().width;
        return {
          contentW: content?.getBoundingClientRect().width ?? -1,
          navW: nav?.getBoundingClientRect().width ?? -1,
          btnOverflow:
            (btn?.getBoundingClientRect().right ?? -1) - popup.getBoundingClientRect().right
        };
      };
      const results: Record<string, { contentW: number; navW: number; btnOverflow: number }> = {};
      const saved = {
        display: popup.style.display,
        gridTemplateColumns: popup.style.gridTemplateColumns
      };

      // A) flex on popup
      popup.style.display = 'flex';
      results.A = measure();
      popup.style.display = '';

      // B) explicit two-column grid
      popup.style.gridTemplateColumns = '240px minmax(0, 1fr)';
      results.B = measure();
      popup.style.gridTemplateColumns = '';

      // C) content min-width:0 !important (grid item)
      const cw = content?.style.minWidth;
      content!.style.minWidth = '0px';
      results.C = measure();
      content!.style.minWidth = cw ?? '';

      void saved;
      return results;
    });
    console.log(
      `  [fix-experiment] A(flex) content=${fixTest.A.contentW.toFixed(1)} nav=${fixTest.A.navW.toFixed(1)} ` +
        `btnOverflow=${fixTest.A.btnOverflow.toFixed(1)} | ` +
        `B(grid-cols[240px,minmax(0,1fr)]) content=${fixTest.B.contentW.toFixed(1)} nav=${fixTest.B.navW.toFixed(1)} ` +
        `btnOverflow=${fixTest.B.btnOverflow.toFixed(1)} | ` +
        `C(content min-w:0) content=${fixTest.C.contentW.toFixed(1)} btnOverflow=${fixTest.C.btnOverflow.toFixed(1)}`
    );

    await page.screenshot({ path: `${OUT_DIR}/settings-crop-${width}.png` });
  }
});
