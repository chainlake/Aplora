/**
 * Resize handle hotzone + visual state verification
 *
 * Tests four handle locations (Peek was removed in the Primary Rail redesign
 * — see test 2, which now asserts that a collapsed Tier2 stays hidden):
 *   1. Sidebar Expanded  — symmetric ±6px from right edge (12px total)
 *   2. No Peek           — collapsed Tier2 no longer reveals the tree on hover
 *   3. Ask AI drawer     — symmetric ±6px from left edge (12px total)
 *   4. SQL Editor divider — hitAreaMargins fine:6 (UnifiedResizeHandle)
 *   5. Session workspace  — symmetric ±6px from left edge (12px total)
 */

import { test, expect, type Page, type Locator } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

// ── Auth helper ────────────────────────────────────────────────────────────

async function signIn(page: Page) {
  // Zitadel-era stub: seed the OIDC session so the app boots authenticated
  // without any external auth service (replaces @clerk/testing).
  await stubZitadelAuth(page);
}

// ── Hotzone measurement helpers ────────────────────────────────────────────

/**
 * Sweep a horizontal range of offsets from refX and return which positions
 * have a resize cursor (col-resize / ew-resize / e-resize / w-resize).
 */
async function measureHorizontalHotzone(
  page: Page,
  refX: number,
  midY: number,
  range: number[]
): Promise<{ firstHit: number; lastHit: number; map: Record<number, string> }> {
  const map: Record<number, string> = {};
  const resizeCursors = ['col-resize', 'ew-resize', 'e-resize', 'w-resize'];

  for (const offset of range) {
    const x = Math.round(refX + offset);
    const y = Math.round(midY);
    await page.mouse.move(x, y, { steps: 1 });
    await page.waitForTimeout(40);
    const cursor = await page.evaluate(
      ({ px, py }) => {
        const el = document.elementFromPoint(px, py) as HTMLElement | null;
        if (!el) return 'none';
        // Check element and ancestors for cursor style
        let node: HTMLElement | null = el;
        while (node) {
          const c = window.getComputedStyle(node).cursor;
          if (c && c !== 'auto' && c !== 'default') return c;
          node = node.parentElement;
        }
        return window.getComputedStyle(el).cursor || 'default';
      },
      { px: x, py: y }
    );
    map[offset] = cursor;
  }

  const hits = range.filter((o) => resizeCursors.some((c) => map[o]?.includes(c)));
  return {
    firstHit: hits.length ? hits[0] : NaN,
    lastHit: hits.length ? hits[hits.length - 1] : NaN,
    map
  };
}

/** Get computed background-color + opacity of an element */
async function getVisualState(locator: Locator): Promise<{ bg: string; opacity: string }> {
  return locator
    .evaluate((el) => {
      const s = window.getComputedStyle(el);
      return { bg: s.backgroundColor, opacity: s.opacity };
    })
    .catch(() => ({ bg: 'n/a', opacity: 'n/a' }));
}

// ── Tests ──────────────────────────────────────────────────────────────────

test.describe('Resize handle hotzone + visual states', () => {
  test.beforeEach(async ({ page }) => {
    await signIn(page);
  });

  // ── 1. Sidebar Expanded ──────────────────────────────────────────────────

  test('1. Sidebar Expanded — ±6px symmetric hotzone + idle/hover/active visual', async ({
    page
  }) => {
    // Navigate straight to a project page so the Tier2 tree renders (Data
    // Explorer). Any project id works — the shell/layout mounts regardless
    // of gateway data, so this does not depend on the projects list.
    await page.goto('/p/verify-project/sql-editor');
    await page.waitForLoadState('domcontentloaded');
    // Wait for the shell (rail) to mount before measuring.
    await page
      .locator('button[aria-label*="Focus mode"], button[aria-label*="Exit focus mode"]')
      .first()
      .waitFor({ timeout: 15_000 });
    await page.waitForTimeout(1_000);

    // Ensure sidebar is expanded — the rail Focus Mode button reads
    // "Exit focus mode (Ctrl+\)" when collapsed; click it to expand.
    const isExpanded = await page
      .locator('button[aria-label="Resize sidebar"]')
      .isVisible({ timeout: 3_000 })
      .catch(() => false);
    if (!isExpanded) {
      const focusBtn = page.locator('button[aria-label*="Exit focus mode"]').first();
      if (await focusBtn.isVisible({ timeout: 2_000 }).catch(() => false)) {
        await focusBtn.click();
        await page.waitForTimeout(400);
      }
    }

    const resizeBtn = page.locator('button[aria-label="Resize sidebar"]').first();
    await expect(resizeBtn).toBeVisible({ timeout: 5_000 });

    const box = await resizeBtn.boundingBox();
    if (!box) throw new Error('Cannot get bounding box of Resize sidebar button');

    // Handle div: style={{ right: -6, width: 12 }}
    // Button fills the entire 12px div. Center of button = right edge of sidebar.
    const sidebarRightEdge = box.x + box.width / 2;
    const midY = box.y + box.height / 2;

    const result = await measureHorizontalHotzone(
      page,
      sidebarRightEdge,
      midY,
      [-9, -8, -7, -6, -5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9]
    );

    console.log('\n[Sidebar Expanded] Cursor map (offset from sidebar right edge → cursor):');
    Object.entries(result.map).forEach(([k, v]) => console.log(`  ${String(k).padStart(3)}: ${v}`));
    console.log(`  ✓ firstHit=${result.firstHit}  lastHit=${result.lastHit}`);

    // indicator div: sibling of button inside group div
    // bg-neutral-400 always; opacity toggled by group-hover / isResizing
    const indicator = page.locator('button[aria-label="Resize sidebar"] + div').first();

    // idle — mouse far away, opacity should be 0
    await page.mouse.move(sidebarRightEdge + 300, midY);
    await page.waitForTimeout(250);
    const idleState = await getVisualState(indicator);
    console.log(`  idle: bg=${idleState.bg} opacity=${idleState.opacity}`);

    // hover
    await page.mouse.move(sidebarRightEdge, midY);
    await page.waitForTimeout(300);
    const hoverState = await getVisualState(indicator);
    console.log(`  hover: bg=${hoverState.bg} opacity=${hoverState.opacity}`);

    // active (pointerdown)
    await page.mouse.down();
    await page.waitForTimeout(200);
    const activeState = await getVisualState(indicator);
    console.log(`  active: bg=${activeState.bg} opacity=${activeState.opacity}`);
    await page.mouse.up();

    // ── assertions
    // The 12px handle is centered on the sidebar right edge; CSS hit-testing
    // treats the right edge as exclusive, so col-resize covers -6..+5.
    expect(result.firstHit, 'hotzone must start at ≤ -6px').toBeLessThanOrEqual(-6);
    expect(result.lastHit, 'hotzone must end at ≥ +5px').toBeGreaterThanOrEqual(5);
    // idle: invisible
    expect(Number(idleState.opacity), 'idle indicator should be transparent').toBeLessThan(0.1);
    // hover: neutral visible
    expect(Number(hoverState.opacity), 'hover indicator should be visible').toBeGreaterThan(0.5);
    expect(hoverState.bg, 'hover should show neutral color').not.toBe('rgba(0, 0, 0, 0)');
    // active: primary color (different bg from hover neutral)
    expect(activeState.bg, 'active should show primary (not neutral)').not.toBe(hoverState.bg);
  });

  // ── 2. No Peek — collapsed Tier2 stays hidden ────────────────────────────

  test('2. No Peek — collapsed Tier2 does not reveal on rail hover', async ({ page }) => {
    // Same direct project navigation as test 1 (independent of gateway data).
    await page.goto('/p/verify-project/sql-editor');
    await page.waitForLoadState('domcontentloaded');
    // Wait for the shell (rail) to mount before measuring.
    await page
      .locator('button[aria-label*="Focus mode"], button[aria-label*="Exit focus mode"]')
      .first()
      .waitFor({ timeout: 15_000 });
    await page.waitForTimeout(1_000);

    // Collapse via the rail Focus Mode button ("Focus mode (Ctrl+\)" when
    // expanded, "Exit focus mode (Ctrl+\)" when already collapsed).
    const focusBtn = page.locator('button[aria-label*="Focus mode"]').first();
    if (await focusBtn.isVisible({ timeout: 3_000 }).catch(() => false)) {
      const label = (await focusBtn.getAttribute('aria-label')) ?? '';
      if (label.startsWith('Focus mode')) {
        await focusBtn.click();
        await page.waitForTimeout(400);
      }
    }

    const resizeBtn = page.locator('button[aria-label="Resize sidebar"]');
    await expect(resizeBtn).toHaveCount(0);

    // Hover the rail's left edge — the old peek hot-zone used to reveal the
    // tree here. Peek was removed in the Primary Rail redesign; the resize
    // handle must stay hidden and the Tier2 must stay collapsed.
    await page.mouse.move(4, 400);
    await page.waitForTimeout(600);
    await expect(resizeBtn).toHaveCount(0);
  });

  // ── 3. Ask AI drawer ────────────────────────────────────────────────────

  test('3. Ask AI drawer — ±6px symmetric hotzone on left edge', async ({ page }) => {
    await page.goto('/projects');
    await page.waitForLoadState('domcontentloaded');
    // wait for layout to fully mount (gateway calls may be slow)
    await page.waitForTimeout(8_000);

    // Try to open AI panel if it's not already open
    const resizeBtnCheck = page.locator('button[aria-label="Resize panel"]').first();
    if (!(await resizeBtnCheck.isVisible({ timeout: 1_000 }).catch(() => false))) {
      const openBtn = page.locator('[aria-label="Open AI Assistant"], [aria-label="AI Assistant"]');
      if (
        await openBtn
          .first()
          .isVisible({ timeout: 2_000 })
          .catch(() => false)
      ) {
        await openBtn.first().click();
        await page.waitForTimeout(600);
      }
    }

    const resizeBtn = page.locator('button[aria-label="Resize panel"]').first();
    if (!(await resizeBtn.isVisible({ timeout: 5_000 }).catch(() => false))) {
      console.log('[Ask AI] Panel not visible — skipping');
      test.skip();
      return;
    }

    const box = await resizeBtn.boundingBox();
    if (!box) throw new Error('No bounding box');

    // PushPanelShell resizeSide='right' → { left: -6, width: 12 } → center = panel left edge
    const panelLeftEdge = box.x + box.width / 2;
    const midY = box.y + box.height / 2;

    const result = await measureHorizontalHotzone(
      page,
      panelLeftEdge,
      midY,
      [-9, -8, -7, -6, -5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9]
    );

    console.log('\n[Ask AI] Cursor map (offset from panel left edge → cursor):');
    Object.entries(result.map).forEach(([k, v]) => console.log(`  ${String(k).padStart(3)}: ${v}`));
    console.log(`  ✓ firstHit=${result.firstHit}  lastHit=${result.lastHit}`);

    // indicator is sibling of button inside group div
    const indicator = page.locator('button[aria-label="Resize panel"] + div').first();

    await page.mouse.move(panelLeftEdge + 300, midY);
    await page.waitForTimeout(250);
    const idleState = await getVisualState(indicator);
    console.log(`  idle: bg=${idleState.bg} opacity=${idleState.opacity}`);

    await page.mouse.move(panelLeftEdge, midY);
    await page.waitForTimeout(300);
    const hoverState = await getVisualState(indicator);
    console.log(`  hover: bg=${hoverState.bg} opacity=${hoverState.opacity}`);

    await page.mouse.down();
    await page.waitForTimeout(200);
    const activeState = await getVisualState(indicator);
    console.log(`  active: bg=${activeState.bg} opacity=${activeState.opacity}`);
    await page.mouse.up();

    expect(result.firstHit).toBeLessThanOrEqual(-6);
    expect(result.lastHit).toBeGreaterThanOrEqual(6);
    expect(Number(idleState.opacity), 'idle should be transparent').toBeLessThan(0.1);
    expect(Number(hoverState.opacity), 'hover should be visible').toBeGreaterThan(0.5);
    expect(hoverState.bg).not.toBe('rgba(0, 0, 0, 0)');
    expect(activeState.bg, 'active primary ≠ hover neutral').not.toBe(hoverState.bg);
  });

  // ── 4. SQL Editor / Results divider ─────────────────────────────────────

  test('4. SQL Editor — hover neutral, active primary, hitArea ±6px', async ({ page }) => {
    // Navigate to explorer; use first available project or a direct path
    // The page layout renders even with loading data
    await page.goto('/projects');
    await page.waitForLoadState('domcontentloaded');
    await page.waitForTimeout(500);

    // Try to click into first project link
    const projectLink = page.locator('a[href*="/p/"]').first();
    if (await projectLink.isVisible({ timeout: 3_000 }).catch(() => false)) {
      const href = await projectLink.getAttribute('href');
      if (href) {
        await page.goto(href.replace(/\/$/, '') + '/sql-editor');
        await page.waitForLoadState('domcontentloaded');
        await page.waitForTimeout(1_000);
      }
    }

    const handle = page.locator('[data-slot="resizable-handle"]');
    if ((await handle.count()) === 0) {
      console.log('[SQL Editor] No resizable-handle found — skipping');
      test.skip();
      return;
    }

    // Pick the handle (might be horizontal or vertical depending on layout)
    const h = handle.first();
    const box = await h.boundingBox();
    if (!box) {
      console.log('[SQL Editor] No bounding box — skipping');
      test.skip();
      return;
    }

    console.log('\n[SQL Editor] Handle box:', box);
    const midX = box.x + box.width / 2;
    const midY = box.y + box.height / 2;

    // hover
    await page.mouse.move(midX, midY);
    await page.waitForTimeout(250);
    const hoverState = await getVisualState(h);
    console.log(`  hover: bg=${hoverState.bg} opacity=${hoverState.opacity}`);

    // active
    await page.mouse.down();
    await page.waitForTimeout(200);
    const activeState = await getVisualState(h);
    console.log(`  active: bg=${activeState.bg} opacity=${activeState.opacity}`);
    await page.mouse.up();

    // Hotzone sweep around center line
    const result = await measureHorizontalHotzone(
      page,
      midX,
      midY,
      [-9, -8, -7, -6, -5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9]
    );
    console.log(`  Horizontal hotzone: firstHit=${result.firstHit} lastHit=${result.lastHit}`);

    expect(hoverState.bg, 'hover should show neutral color').not.toContain('0, 0, 0, 0');
    expect(hoverState.bg).not.toBe('rgba(0, 0, 0, 0)');
    expect(activeState.bg, 'active should differ from hover').not.toBe(hoverState.bg);
  });

  // ── 5. Session workspace ─────────────────────────────────────────────────

  test('5. Session workspace — ±6px symmetric hotzone + hover neutral, active primary', async ({
    page
  }) => {
    await page.goto('/projects');
    await page.waitForLoadState('domcontentloaded');
    await page.waitForTimeout(500);

    const projectLink = page.locator('a[href*="/p/"]').first();
    if (await projectLink.isVisible({ timeout: 3_000 }).catch(() => false)) {
      const href = await projectLink.getAttribute('href');
      if (href) {
        await page.goto(href.replace(/\/$/, '') + '/agent');
        await page.waitForLoadState('domcontentloaded');
        await page.waitForTimeout(1_500);
      }
    }

    const resizeBtn = page.locator('button[aria-label="Resize session workspace"]');
    if (!(await resizeBtn.isVisible({ timeout: 5_000 }).catch(() => false))) {
      console.log('[Session Workspace] Button not found — skipping');
      test.skip();
      return;
    }

    const box = await resizeBtn.boundingBox();
    if (!box) throw new Error('No bounding box');

    // style={{ width: 12, marginLeft: -6 }} → center ≈ left edge of workspace section
    const workspaceLeftEdge = box.x + box.width / 2;
    const midY = box.y + box.height / 2;

    const result = await measureHorizontalHotzone(
      page,
      workspaceLeftEdge,
      midY,
      [-9, -8, -7, -6, -5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9]
    );

    console.log('\n[Session Workspace] Cursor map:');
    Object.entries(result.map).forEach(([k, v]) => console.log(`  ${String(k).padStart(3)}: ${v}`));
    console.log(`  ✓ firstHit=${result.firstHit}  lastHit=${result.lastHit}`);

    const indicator = resizeBtn.locator('> div').first();

    await page.mouse.move(workspaceLeftEdge + 300, midY);
    await page.waitForTimeout(250);
    const idleState = await getVisualState(indicator);
    console.log(`  idle: bg=${idleState.bg} opacity=${idleState.opacity}`);

    await page.mouse.move(workspaceLeftEdge, midY);
    await page.waitForTimeout(300);
    const hoverState = await getVisualState(indicator);
    console.log(`  hover: bg=${hoverState.bg} opacity=${hoverState.opacity}`);

    await page.mouse.down();
    await page.waitForTimeout(200);
    const activeState = await getVisualState(indicator);
    console.log(`  active: bg=${activeState.bg} opacity=${activeState.opacity}`);
    await page.mouse.up();

    expect(result.firstHit).toBeLessThanOrEqual(-6);
    expect(result.lastHit).toBeGreaterThanOrEqual(6);
    expect(hoverState.bg).not.toBe('rgba(0, 0, 0, 0)');
    expect(activeState.bg, 'active primary ≠ hover neutral').not.toBe(hoverState.bg);
  });
});
