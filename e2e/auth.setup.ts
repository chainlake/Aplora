import { test as setup, expect, type Page } from '@playwright/test';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Real-login state capture (runs only when E2E_TEST_EMAIL/E2E_TEST_PASSWORD
 * are set; otherwise a passing no-op and specs fall back to the OIDC stub).
 *
 * Provider is resolved live from /api/public/auth-config at
 * PLAYWRIGHT_BASE_URL:
 * - better-auth (compose default): ensures the user exists via the
 *   sign-up API (idempotent — 422 means "already registered"), then
 *   performs the real UI sign-in form flow
 *   (/auth/sign-in -> OIDC authorize -> /auth/callback) and saves the
 *   storage state.
 * - zitadel (legacy): the original cross-origin OIDC flow. Kept for
 *   deployments that still use Zitadel; selectors follow Zitadel's
 *   standard login UI.
 */
const STATE_PATH = path.resolve(__dirname, '.auth/state.json');

async function authConfigProvider(baseURL: string): Promise<string> {
  try {
    const response = await fetch(`${baseURL}/api/public/auth-config`);
    const body = (await response.json()) as { data?: { provider?: string } };
    return body?.data?.provider ?? 'zitadel';
  } catch {
    return 'zitadel';
  }
}

setup('capture login state', async ({ page }) => {
  const email = process.env.E2E_TEST_EMAIL;
  const password = process.env.E2E_TEST_PASSWORD;
  if (!email || !password) {
    console.warn(
      '[auth.setup] E2E_TEST_EMAIL/E2E_TEST_PASSWORD not set — skipping real login (OIDC stub fallback).'
    );
    return;
  }

  const baseURL = process.env.PLAYWRIGHT_BASE_URL ?? 'http://localhost:5173';
  const provider = await authConfigProvider(baseURL);
  console.warn(`[auth.setup] provider=${provider} baseURL=${baseURL}`);

  if (provider === 'better-auth') {
    await captureBetterAuth(page, baseURL, email, password);
  } else {
    await captureZitadel(page, baseURL, email, password);
  }

  await fs.promises.mkdir(path.dirname(STATE_PATH), { recursive: true });
  await page.context().storageState({ path: STATE_PATH });
  console.warn(`[auth.setup] login state written to ${STATE_PATH}`);
});

async function captureBetterAuth(
  page: Page,
  baseURL: string,
  email: string,
  password: string
): Promise<void> {
  // Idempotent seed: sign-up succeeds on first run, 422 afterwards (or a
  // 400 "already exists" on some versions). Anything else is a REAL problem
  // (wrong endpoint, gateway down) — surface it instead of letting the form
  // fail later with a misleading "invalid email or password".
  const seed = await page.request.post(`${baseURL}/api/auth/sign-up/email`, {
    data: { name: 'E2E Tester', email, password }
  });
  if (!seed.ok()) {
    const body = await seed.text().catch(() => '');
    const benign = seed.status() === 422 || /already|exists/i.test(body);
    if (!benign) {
      throw new Error(`[auth.setup] seed sign-up failed (${seed.status()}): ${body.slice(0, 300)}`);
    }
  }

  await page.goto('/auth/sign-in');
  // Two paths converge here: a fresh visitor sees the email form; a
  // visitor with a live better-auth session (e.g. the sign-up call above
  // already set the session cookie — page.request shares the jar) is
  // bounced straight through authorize to the callback.
  const emailField = page.getByLabel(/email/i);
  const usingForm = await emailField
    .waitFor({ state: 'visible', timeout: 10_000 })
    .then(() => true)
    .catch(() => false);
  if (usingForm) {
    await emailField.fill(email);
    await page.getByLabel(/password/i).fill(password);
    const submit = page.getByRole('button', { name: /^sign in$/i });
    // Reject signups: this tab only signs in; a missing account surfaces the
    // form error instead of silently creating an account mid-test.
    await expect(submit).toBeEnabled();
    await submit.click();
  }

  // Console-hosted sign-in hands off to the OIDC authorize round trip,
  // which lands back on /auth/callback and then boots the shell.
  await page.waitForURL(/\/w\/|\/organizations|\/$/, { timeout: 60_000 });
  await expect(page.locator('#root')).not.toBeEmpty({ timeout: 20_000 });
}

async function captureZitadel(
  page: Page,
  baseURL: string,
  email: string,
  password: string
): Promise<void> {
  await page.goto('/auth/sign-in');
  // /auth/sign-in kick-starts signinRedirect; unauthenticated visits land on
  // Zitadel's login UI (cross-origin). Wait for the navigation to leave the SPA.
  await expect
    .poll(async () => new URL(page.url()).hostname, { timeout: 30_000 })
    .not.toBe(new URL(baseURL).hostname);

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
}
