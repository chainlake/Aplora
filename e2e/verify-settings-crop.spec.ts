/**
 * Verification spec — Settings dialog right-edge crop fix validation.
 *
 * The Vite dev server needs a warm-up load before app mounts are reliable, so
 * the first test boots the app, and every width then runs in its own fresh
 * browser context at that exact viewport (this test env unmounts the React
 * tree when resizing an already-loaded page, so we never resize after load).
 *
 * Asserts:
 *   1. the content panel never overflows the dialog's right edge
 *   2. the "Update profile" button (previously clipped) stays inside the panel
 *   3. no VISIBLY-visible descendant bleeds past the content panel's right
 *      edge (elements clipped by an ancestor's overflow are intentionally
 *      truncated, e.g. `truncate`, and are excluded)
 *   4. the nav column keeps its intended width
 *
 * Run: npx playwright test e2e/verify-settings-crop.spec.ts
 */

import { test, expect, type Page } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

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

async function openSettingsDialog(page: Page) {
  await page.goto(`/p/${PROJECT.id}/overview`);
  await page.waitForLoadState('domcontentloaded');

  const header = page.locator('header').first();
  // Cold dev-server loads can be slow; keep retrying until the shell appears.
  await expect
    .poll(
      async () => {
        const up = await header
          .locator('button')
          .first()
          .isVisible({ timeout: 500 })
          .catch(() => false);
        if (!up) {
          await page.reload().catch(() => {});
          await page.waitForTimeout(1500);
        }
        return up;
      },
      { timeout: 60_000 }
    )
    .toBe(true);

  const inner = header.locator('button', { hasText: 'Account' }).first();
  const menu = page.getByRole('menu');
  await inner.click();
  await menu.waitFor({ timeout: 5_000 }).catch(async () => {
    await inner.click({ force: true });
    await menu.waitFor({ timeout: 5_000 });
  });
  const settingsItem = page.getByRole('menuitem', { name: /^settings$/i });
  await settingsItem.waitFor({ timeout: 5_000 });
  await settingsItem.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible({ timeout: 10_000 });
  dialog
    .getByRole('tab', { name: /profile/i })
    .click()
    .catch(() => {});
  await page.waitForTimeout(700);
  return dialog;
}

const WIDTHS = [1600, 1200, 900, 700, 600, 480];

test('warmup: app shell mounts', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 900 });
  await signIn(page);
  await mockGateway(page);
  await openSettingsDialog(page);
});

for (const width of WIDTHS) {
  test(`width ${width}px: settings dialog content is never clipped`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await signIn(page);
    await mockGateway(page);

    const dialog = await openSettingsDialog(page);

    const m = await dialog.evaluate((popup: HTMLElement) => {
      const pr = popup.getBoundingClientRect();
      const content = document.querySelector<HTMLElement>('div.overflow-y-auto.p-6');
      const nav = popup.querySelector<HTMLElement>('nav.flex-col.w-\\[240px\\]');
      const cr = content?.getBoundingClientRect();
      const nr = nav?.getBoundingClientRect();
      const btn = Array.from(document.querySelectorAll('button')).find((b) =>
        (b.textContent ?? '').trim().includes('Update profile')
      );
      const br = btn?.getBoundingClientRect();

      // Right edge as actually visible, taking ancestor overflow clipping into
      // account. Elements whose right edge is clipped by an ancestor with
      // overflow hidden/auto/scroll are intentionally truncated (e.g. `truncate`)
      // and must NOT be counted as a crop.
      const visibleRight = (el: HTMLElement): number => {
        let right = el.getBoundingClientRect().right;
        let node = el.parentElement;
        while (node && node !== content) {
          const cs = getComputedStyle(node);
          if (/(auto|scroll|hidden)/.test(cs.overflowX)) {
            right = Math.min(right, node.getBoundingClientRect().right);
          }
          node = node.parentElement;
        }
        return right;
      };

      let maxBleed = 0;
      let bleedEl = '';
      content?.querySelectorAll<HTMLElement>('*').forEach((n) => {
        if (getComputedStyle(n).position === 'absolute') return;
        const r = n.getBoundingClientRect();
        if (r.width > 0 && cr && r.right > cr.right + 0.5) {
          const bleed = visibleRight(n) - cr.right;
          if (bleed > maxBleed) {
            maxBleed = bleed;
            bleedEl =
              `${n.tagName.toLowerCase()}.${(n.className ?? '').toString().slice(0, 60)}` +
              ` :: "${(n.textContent ?? '').trim().slice(0, 50)}"`;
          }
        }
      });

      return {
        viewport: window.innerWidth,
        dialogRight: pr.right,
        dialogWidth: pr.width,
        navWidth: nr?.width ?? -1,
        contentRight: cr?.right ?? -1,
        contentWidth: cr?.width ?? -1,
        contentScrollW: content?.scrollWidth ?? -1,
        contentClientW: content?.clientWidth ?? -1,
        btnRight: br?.right ?? -1,
        btnBeyondContent: br && cr ? br.right - cr.right : NaN,
        maxBleed,
        bleedEl
      };
    });

    const btnInside = m.btnBeyondContent <= 0.5;
    const noBleed = m.maxBleed <= 0.5;
    const navOk = m.navWidth >= 230 && m.navWidth <= 250;
    const contentFits = m.contentRight <= m.dialogRight + 0.5;
    const pass = btnInside && noBleed && navOk && contentFits;

    // eslint-disable-next-line no-console
    console.log(
      `[width=${m.viewport}] dialogW=${m.dialogWidth.toFixed(0)} navW=${m.navWidth.toFixed(0)} ` +
        `contentW=${m.contentWidth.toFixed(0)} (scrollW=${m.contentScrollW}/clientW=${m.contentClientW}) ` +
        `btnBeyondContent=${m.btnBeyondContent.toFixed(1)} maxBleed=${m.maxBleed.toFixed(1)} ` +
        `(el=${m.bleedEl || 'none'}) => ${pass ? 'PASS' : 'FAIL'}`
    );

    expect(btnInside, `width ${width}: Update profile clipped`).toBe(true);
    expect(
      noBleed,
      `width ${width}: descendant bleeds past panel${m.bleedEl ? ` (${m.bleedEl})` : ''}`
    ).toBe(true);
    expect(navOk, `width ${width}: nav width ${m.navWidth.toFixed(0)} out of range`).toBe(true);
    expect(contentFits, `width ${width}: content panel beyond dialog edge`).toBe(true);
  });
}
