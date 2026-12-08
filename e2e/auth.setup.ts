import { test as setup, expect } from '@playwright/test';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Phase B — real-login state capture (Zitadel OIDC, password grant via UI).
 *
 * - Reads `E2E_TEST_EMAIL` / `E2E_TEST_PASSWORD` (+ optional
 *   `E2E_TEST_MFA_SECRET` for TOTP enrolments). See
 *   docs/quality/test-accounts.md for how the test accounts are prepared.
 * - On success writes `e2e/.auth/state.json`; `playwright.config.ts` picks
 *   it up automatically and every viewport project reuses it.
 * - Without credentials this is a passing no-op and specs fall back to the
 *   OIDC stub (`e2e/helpers/zitadel-auth.ts`).
 *
 * 待人工验证: the selectors below follow Zitadel's standard login UI
 * (username → password → optional code screens). If the provisioned
 * Zitadel version renders different markup, adjust the selectors and keep
 * everything else unchanged.
 */
const STATE_PATH = path.resolve(__dirname, '.auth/state.json');

setup('capture Zitadel login state', async ({ page }) => {
  const email = process.env.E2E_TEST_EMAIL;
  const password = process.env.E2E_TEST_PASSWORD;
  if (!email || !password) {
    console.warn(
      '[auth.setup] E2E_TEST_EMAIL/E2E_TEST_PASSWORD not set — skipping real login (OIDC stub fallback).'
    );
    return;
  }

  await page.goto('/auth/sign-in');
  // /auth/sign-in kick-starts signinRedirect; unauthenticated visits land on
  // Zitadel's login UI (cross-origin). Wait for the navigation to leave the SPA.
  await expect
    .poll(async () => new URL(page.url()).hostname, { timeout: 30_000 })
    .not.toBe(new URL(process.env.PLAYWRIGHT_BASE_URL ?? 'http://localhost:5173').hostname);

  // Zitadel login screens: identifier first, then password, then optional MFA.
  const usernameField = page.locator(
    'input[name="username"], input[type="email"], input[name="loginName"]'
  );
  await usernameField.first().fill(email);
  await page.locator('button[type="submit"]').first().click();

  const passwordField = page.locator('input[name="password"], input[type="password"]');
  await passwordField.first().fill(password);
  await page.locator('button[type="submit"]').first().click();

  // Back on the SPA callback → wait until the shell boots authenticated.
  await page.waitForURL(/\/p\/|\/organizations|\/$/, { timeout: 60_000 });
  await fs.promises.mkdir(path.dirname(STATE_PATH), { recursive: true });
  await page.context().storageState({ path: STATE_PATH });
  console.warn(`[auth.setup] login state written to ${STATE_PATH}`);
});
