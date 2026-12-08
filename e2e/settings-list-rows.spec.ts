/**
 * Settings list-row smoke (narrow viewport).
 *
 * Exercises the four list-row refactors: Profile / Workspace / Members & access
 * / Projects. The list-row primitive (src/features/settings/components/
 * settings-list.tsx) replaces the previous `<Table>` layout, which forced
 * `hidden md:table-cell` patches at the ~690px content width. This spec:
 *
 *   1. Opens Settings at a 700px viewport (dialog shrinks to 668px wide so the
 *      list rows are under real width pressure).
 *   2. Clicks through all 7 tabs, asserting the tab body renders, the action
 *      controls are present, and there are no React runtime errors.
 *   3. Opens the Projects ellipsis popover on a non-default, non-disabled
 *      project to confirm the consolidated action menu
 *      (Set default / Disable / Edit / Delete) still renders.
 *
 * The Settings dialog is opened via the user-account menu in the header
 * (clicks the outer DropdownMenuTrigger that wraps the inner "Account"
 * button). We avoid the KBar `mod+,` shortcut because that path is
 * gated behind a `mod+k` open + search sequence and is harder to drive
 * reliably from a test.
 *
 * Captured screenshots go to e2e/screenshots/ for review.
 *
 *   npx playwright test e2e/settings-list-rows.spec.ts
 */

import { test, expect, type Page } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

const OUT_DIR = 'e2e/screenshots';

const PROJECT = {
  id: 'e2e-proj-1',
  orgId: 'e2e-org',
  name: 'E2E Settings Smoke',
  description: 'Mocked project for settings list-row smoke.',
  createdAt: '2024-01-01T00:00:00Z',
  updatedAt: '2024-01-01T00:00:00Z',
  createdBy: 'e2e-user',
  memberCount: 4,
  dashboardCount: 0,
  threadCount: 0,
  isDefault: 1,
  isDisabled: 0
};

const PROJECT_DISABLED = {
  ...PROJECT,
  id: 'e2e-proj-2',
  name: 'Archived Project',
  description: 'An older project kept for reference.',
  isDefault: 0,
  isDisabled: 1,
  memberCount: 2
};

// Third project — active AND not the default — so the ellipsis popover
// surfaces all four action items (Set as default / Disable / Edit / Delete).
// The default project only shows 2 (Edit / Delete); the disabled project
// only shows 3 (Enable / Edit / Delete).
const PROJECT_OTHER = {
  ...PROJECT,
  id: 'e2e-proj-3',
  name: 'Marketing Site',
  description: 'A second active project to test the full popover.',
  isDefault: 0,
  isDisabled: 0,
  memberCount: 3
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
        body = { success: true, data: [PROJECT, PROJECT_DISABLED, PROJECT_OTHER] };
      } else if (path.includes('/dashboard-folders')) {
        body = { success: true, data: [] };
      } else if (path.startsWith('/api/projects/')) {
        body = { success: true, data: PROJECT };
      } else if (path === '/api/connectors/types') {
        body = { success: true, data: [] };
      } else if (path === '/api/data-connections') {
        body = { success: true, data: [] };
      } else if (
        path.startsWith('/api/ai-settings/shared-providers') ||
        path.startsWith('/api/ai-settings/shared-models')
      ) {
        body = { success: true, data: [] };
      } else if (
        path.startsWith('/api/ai-settings/org-providers') ||
        path.startsWith('/api/ai-settings/native')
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

/**
 * Opens the Settings dialog via the user-account menu in the header.
 * The header is rendered at every viewport size — the only thing that
 * changes is whether the sidebar is icon-only (at narrow widths) or
 * labelled. The user-account trigger is the last button in the header.
 *
 * base-ui's DropdownMenuTrigger wraps the inner <button> with its own
 * <button> (nested buttons — invalid HTML, but how the library works).
 * The visible label "Account" (the fallback when the stub user
 * has no fullName/username) lives on the INNER button. To open the
 * dropdown we need to click the OUTER one, so we walk up two levels
 * from the inner button.
 */
async function openSettingsDialog(page: Page) {
  // Land on a real project page so the capabilities query and other
  // context-loading hooks have something to work with.
  await page.goto(`/p/${PROJECT.id}/overview`);
  await page.waitForLoadState('domcontentloaded');
  // Give the stub session a moment to settle.
  await page.waitForTimeout(1000);
  // Find the user-account trigger in the header. Try a few selectors in
  // order of robustness so this works regardless of viewport / user name.
  const header = page.locator('header').first();
  // Wait for at least one button in the header — confirms the header
  // mounted and the session settled.
  await header.locator('button').first().waitFor({ timeout: 15_000 });
  // Pick the trigger button: the outer button that contains a button
  // with text "Account" (the base-ui nested-button pattern). The outer
  // is two levels up from the inner.
  const inner = header.locator('button', { hasText: 'Account' }).first();
  const trigger = inner.locator('..'); // outer button (the trigger)
  await trigger.click();
  const settingsItem = page.getByRole('menuitem', { name: /^settings$/i });
  await settingsItem.waitFor({ timeout: 5_000 });
  await settingsItem.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible({ timeout: 10_000 });
  // The default tab is profile — make sure the body mounted.
  await dialog.getByRole('tab', { name: /profile/i }).waitFor({ timeout: 5_000 });
  return dialog;
}

test('Settings list rows render at narrow viewport without React errors', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
  });

  // Narrow viewport — the dialog shrinks to ~668px so the rows are at the
  // bottom of the original width range we were worried about.
  await page.setViewportSize({ width: 700, height: 900 });
  await signIn(page);
  await mockGateway(page);

  const dialog = await openSettingsDialog(page);

  // ── Profile ──
  await expect(
    dialog.getByText(/profile information|email addresses|active sessions/i).first()
  ).toBeVisible({ timeout: 5_000 });
  await page.screenshot({ path: `${OUT_DIR}/settings-list-profile.png` });

  // ── Workspace ──
  const workspaceTab = dialog.getByRole('tab', { name: /^workspace$/i });
  await workspaceTab.click();
  await expect(dialog.locator('ul li, p:has-text("You are not a member")').first()).toBeVisible({
    timeout: 5_000
  });
  await page.screenshot({ path: `${OUT_DIR}/settings-list-workspace.png` });

  // ── Members & access ──
  const membersTab = dialog.getByRole('tab', { name: /members.*access/i });
  await membersTab.click();
  await expect(
    dialog.getByText(/members|organization info|select an organization/i).first()
  ).toBeVisible({ timeout: 5_000 });
  await page.screenshot({ path: `${OUT_DIR}/settings-list-members.png` });

  // ── Projects ──
  // The Projects tab is unique because the side-nav has a top-level "Projects"
  // link, so we scope to the dialog.
  const projectsTab = dialog.getByRole('tab', { name: /^projects$/i });
  await projectsTab.click();
  await expect(dialog.getByText('E2E Settings Smoke').first()).toBeVisible({ timeout: 5_000 });
  await expect(dialog.getByText('Archived Project').first()).toBeVisible({ timeout: 5_000 });
  // Member count + description should fit on one line (subtitle) for the
  // active project.
  await expect(dialog.getByText(/4 members/)).toBeVisible({ timeout: 5_000 });
  await page.screenshot({ path: `${OUT_DIR}/settings-list-projects.png` });

  // Open the ellipsis popover on the THIRD project (Marketing Site —
  // not the default, not disabled). This is the only state where the
  // popover surfaces all four action items: Set as default / Disable /
  // Edit / Delete. The default project only shows 2 (Edit / Delete);
  // the disabled project shows 3 (Enable / Edit / Delete).
  const manageBtn = dialog.getByRole('button', { name: /manage project marketing site/i }).first();
  await manageBtn.scrollIntoViewIfNeeded();
  await manageBtn.click();
  // The popover content is rendered as a role="dialog" by base-ui and
  // portalled to body. Assert via the page-level locator.
  await page.getByRole('button', { name: /set as default/i }).waitFor({ timeout: 5_000 });
  await expect(page.getByRole('button', { name: /disable project/i })).toBeVisible();
  await expect(page.getByRole('button', { name: /edit project/i })).toBeVisible();
  await expect(page.getByRole('button', { name: /delete project/i })).toBeVisible();
  await page.screenshot({ path: `${OUT_DIR}/settings-list-projects-popover.png` });
  await page.keyboard.press('Escape');
  // Give the popover time to close before we move on.
  await page.waitForTimeout(200);

  // ── Appearance (regression — should still be a single switch row) ──
  const appearanceTab = dialog.getByRole('tab', { name: /appearance/i });
  await appearanceTab.click();
  await expect(dialog.getByText(/dark mode/i).first()).toBeVisible({ timeout: 5_000 });
  await page.screenshot({ path: `${OUT_DIR}/settings-list-appearance.png` });

  // ── Providers (regression — unchanged layout) ──
  const providersTab = dialog.getByRole('tab', { name: /^providers$/i });
  await providersTab.click();
  await expect(dialog.getByText(/connected providers/i).first()).toBeVisible({ timeout: 5_000 });
  await page.screenshot({ path: `${OUT_DIR}/settings-list-providers.png` });

  // ── Models (regression — unchanged layout) ──
  const modelsTab = dialog.getByRole('tab', { name: /^models$/i });
  await modelsTab.click();
  // The Models tab body uses CardTitle which renders as a <div> not a
  // heading, so look for the literal "Models" text in the tab panel.
  await expect(dialog.getByText(/^Models$/).first()).toBeVisible({ timeout: 5_000 });
  await page.screenshot({ path: `${OUT_DIR}/settings-list-models.png` });

  // ── Fatal error gate ──
  const fatal = errors.filter(
    (e) =>
      e.includes('Minified React error') ||
      e.includes('Uncaught') ||
      e.includes('is not a function') ||
      e.includes('Cannot read properties of undefined') ||
      e.includes('Element type is invalid') ||
      e.includes('Cannot read properties of null')
  );
  expect(fatal, `Unexpected runtime errors:\n${fatal.join('\n')}`).toEqual([]);
});
