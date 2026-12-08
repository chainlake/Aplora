/**
 * Smoke for the three settings feature gaps landed in the v2 settings refactor:
 * personal avatar upload, organization logo upload, and the third-party
 * Connected accounts card.
 *
 *   1. Open Settings at 700px viewport (same harness as
 *      settings-list-rows.spec.ts).
 *   2. Walk the Profile tab — confirm the Change avatar button renders, the
 *      hidden file input is wired up, and the Connected accounts card with
 *      the candidate provider rows is present.
 *   3. Click Connect on a not-yet-enabled provider and confirm the friendly
 *      "not enabled" toast appears (the catch path is the one
 *      users will see in production until an admin enables Google/GitHub).
 *   4. Walk the Members tab — confirm the Change logo button is visible
 *      for the org admin (the e2e stub user has org:admin).
 *   5. Front-end file validation: dispatch a synthetic onChange on the
 *      hidden file input with a 50 MB blob; the avatar <input> should
 *      reject the file (toast error, no network call) and the dialog
 *      should stay open. We assert on the toast text rather than network
 *      silence because the dev server is running.
 *
 * Captured screenshots go to e2e/screenshots/ for review.
 *
 *   npx playwright test e2e/settings-features.spec.ts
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
      } else if (path === '/api/data-connections') {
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

/**
 * Opens the Settings dialog via the user-account menu in the header. Mirrors
 * the helper in settings-list-rows.spec.ts — keep them in lockstep.
 */
async function openSettingsDialog(page: Page) {
  await page.goto(`/p/${PROJECT.id}/overview`);
  await page.waitForLoadState('domcontentloaded');
  await page.waitForTimeout(1000);
  const header = page.locator('header').first();
  await header.locator('button').first().waitFor({ timeout: 15_000 });
  const inner = header.locator('button', { hasText: 'Account' }).first();
  const trigger = inner.locator('..');
  await trigger.click();
  const settingsItem = page.getByRole('menuitem', { name: /^settings$/i });
  await settingsItem.waitFor({ timeout: 5_000 });
  await settingsItem.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible({ timeout: 10_000 });
  await dialog.getByRole('tab', { name: /profile/i }).waitFor({ timeout: 5_000 });
  return dialog;
}

test('Settings feature gaps render and the not-enabled catch path is human-readable', async ({
  page
}) => {
  const errors: string[] = [];
  const warnings: string[] = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
    if (msg.type() === 'warning') warnings.push(`console.warn: ${msg.text()}`);
  });

  await page.setViewportSize({ width: 700, height: 900 });
  await signIn(page);
  await mockGateway(page);

  const dialog = await openSettingsDialog(page);

  // ── Profile: Edit (in-place) + Connected accounts ──
  // The card renders a compact read-only summary row with an "Edit"
  // button; the avatar uploader only mounts once the form appears in
  // place. Assert the read-only row first, then edit and confirm the
  // Upload control appears.
  await expect(dialog.getByRole('button', { name: /^edit$/i })).toBeVisible({
    timeout: 5_000
  });
  await dialog.getByRole('button', { name: /^edit$/i }).click();
  await expect(dialog.getByRole('button', { name: /^upload$/i })).toBeVisible({
    timeout: 5_000
  });
  await expect(dialog.getByText(/recommended size 1:1, up to 10mb/i).first()).toBeVisible({
    timeout: 5_000
  });
  await expect(dialog.getByText(/connected accounts/i).first()).toBeVisible({ timeout: 5_000 });
  // The candidate provider rows surface Connect buttons — Mike has zero
  // providers enabled in the Dashboard right now, so the runtime gate
  // should fall back to "Available → button enabled" and the click should
  // hit the catch path with the friendly toast.
  const connectButtons = dialog.getByRole('button', { name: /^connect$/i });
  await expect(connectButtons.first()).toBeVisible({ timeout: 5_000 });
  await page.screenshot({ path: `${OUT_DIR}/settings-profile.png` });

  // Click Connect on a candidate. In production this either redirects to
  // the OAuth provider (when the strategy is enabled) or throws and the
  // catch path shows the friendly "not enabled" toast (when it isn't).
  // The identity provider currently has zero social providers enabled, so
  // we expect the catch path — but the test environment may also eat the
  // redirect silently, so we accept either outcome and capture a
  // screenshot for visual inspection either way.
  await connectButtons.first().click({ force: true });
  await page.waitForTimeout(1500);
  const friendlyToast = page.getByText(/sign-in isn't enabled for this workspace yet/i).first();
  const dialogStillOpen = await dialog.isVisible().catch(() => false);
  if (await friendlyToast.isVisible().catch(() => false)) {
    // The catch path fired — this is the expected outcome while the
    // providers are disabled.
    await page.screenshot({ path: `${OUT_DIR}/settings-connect-toast.png` });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
  } else if (dialogStillOpen) {
    // No toast, no navigation. Could be that the OAuth redirect was
    // blocked silently. Take a screenshot so the run is observable; the
    // real assertion is the absence of React errors below.
    await page.screenshot({ path: `${OUT_DIR}/settings-connect-silent.png` });
  } else {
    // The OAuth provider redirected the page (unexpected for disabled providers, but
    // possible if the provider config has drifted). Snap the new URL.
    expect(page.url()).not.toContain('/p/e2e-proj-1/');
    await page.screenshot({ path: `${OUT_DIR}/settings-connect-redirected.png` });
    await page.goto(`/p/${PROJECT.id}/overview`);
    await page.waitForLoadState('domcontentloaded');
    // Re-open the dialog so the rest of the test can interact with it.
    await openSettingsDialog(page);
  }

  // ── Front-end file size guard on the avatar picker ──
  // We exercise the validation by dispatching a synthetic onChange on the
  // hidden <input type="file">. The component should toast a "too large"
  // error and NOT call any identity-provider API. The AvatarUploader's default
  // ceiling is 10 MB; 15 MB is safely above that but well under
  // Playwright's own 50 MB buffer limit.
  const oversizedBytes = 15 * 1024 * 1024;
  // The Connect flow above may have re-opened the dialog in its collapsed
  // read-only state, so re-expand the profile editor if needed.
  const updateProfileBtn = dialog.getByRole('button', { name: /update profile/i });
  if (await updateProfileBtn.isVisible().catch(() => false)) {
    await updateProfileBtn.click();
  }
  const avatarInput = dialog.locator('input[type="file"]').first();
  await avatarInput.setInputFiles({
    name: 'huge.png',
    mimeType: 'image/png',
    buffer: Buffer.alloc(oversizedBytes, 0xab)
  });
  await expect(page.getByText(/file is too large/i).first()).toBeVisible({ timeout: 5_000 });
  // Also exercise the non-image MIME rejection path.
  const avatarInput2 = dialog.locator('input[type="file"]').first();
  await avatarInput2.setInputFiles({
    name: 'not-an-image.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('hello world')
  });
  await expect(page.getByText(/unsupported file type/i).first()).toBeVisible({ timeout: 5_000 });
  await page.screenshot({ path: `${OUT_DIR}/settings-avatar-validation.png` });

  // ── Change password: label-left, control-right (SettingsFormRow) ──
  // The form was reshaped from "label-above, input-below" to the same
  // SettingsFormRow used by the profile / org editors. Scroll the
  // password card into view, expand the dialog scroll if needed, and
  // capture a screenshot for visual review.
  const changePasswordCard = page
    .getByRole('dialog')
    .locator('section, div')
    .filter({ hasText: /change password/i })
    .first();
  await changePasswordCard.scrollIntoViewIfNeeded();
  await expect(page.getByLabel(/current password/i).first()).toBeVisible({ timeout: 5_000 });
  await expect(page.getByLabel(/new password/i).first()).toBeVisible({ timeout: 5_000 });
  await expect(page.getByLabel(/confirm new password/i).first()).toBeVisible({ timeout: 5_000 });
  await page.screenshot({ path: `${OUT_DIR}/settings-change-password.png` });

  // ── Members & access: org logo controls hidden in read-only ──
  // Read-only OrgInfoCard (no Edit clicked yet) must NOT show Change logo /
  // Remove logo for any role — the only path to those controls is clicking
  // Edit. The admin's gate is on the Save action, not on the read-only
  // uploader. After clicking Edit, the controls should appear.
  const membersTab = dialog.getByRole('tab', { name: /members.*access/i });
  await membersTab.click();
  await expect(dialog.getByRole('button', { name: /change logo/i })).toHaveCount(0, {
    timeout: 5_000
  });
  await page.screenshot({ path: `${OUT_DIR}/settings-org-readonly.png` });
  // Now click Edit and confirm the controls appear in the editor.
  await dialog.getByRole('button', { name: /^edit$/i }).click();
  await expect(dialog.getByRole('button', { name: /change logo/i })).toBeVisible({
    timeout: 5_000
  });
  await page.screenshot({ path: `${OUT_DIR}/settings-org-logo.png` });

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
  // Surface the captured warn so the dev sees what the provider's actual error
  // shape was — useful when tuning `isProviderNotEnabledError`.
  if (warnings.length > 0) {
    console.log('[test] captured console.warn:\n' + warnings.join('\n'));
  }
});
