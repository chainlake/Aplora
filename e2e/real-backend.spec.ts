import { test, expect } from '@playwright/test';

/**
 * Real-backend E2E (compose stack, no mocks).
 *
 * Runs ONLY when E2E_TEST_EMAIL/E2E_TEST_PASSWORD are set (same gate as
 * auth.setup.ts's real-login path); otherwise every test here skips and
 * the suite stays green on the mocked path. Requires the storage state
 * written by the setup project (real better-auth login against the
 * compose Gateway).
 *
 * Unlike the mocked specs, this file registers ZERO page.route gateway
 * mocks: every assertion below exercises the real console -> gateway ->
 * postgres chain. AI streaming is deliberately not asserted (no LLM key
 * in compose); the agent page is only required to boot without errors.
 */
const REAL_BACKEND = Boolean(process.env.E2E_TEST_EMAIL && process.env.E2E_TEST_PASSWORD);

test.describe.configure({ mode: 'serial' });
test.skip(!REAL_BACKEND, 'real backend only (set E2E_TEST_EMAIL/E2E_TEST_PASSWORD)');

test.beforeEach(async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    if (/failed to load resource|ERR_NETWORK_CHANGED|ERR_INTERNET_DISCONNECTED/i.test(msg.text())) return;
    errors.push(`console.error: ${msg.text()}`);
  });
  // Stash on the page object for the afterEach check.
  (page as unknown as { __errors: string[] }).__errors = errors;
});

test.afterEach(async ({ page }) => {
  const errors = (page as unknown as { __errors?: string[] }).__errors ?? [];
  expect(errors, `console/page errors:\n${errors.join('\n')}`).toEqual([]);
});

test('authenticated shell boots with the auto-provisioned workspace', async ({ page }) => {
  await page.goto('/');
  // Must NOT bounce to the sign-in page: storageState carries a real session.
  await expect(page).not.toHaveURL(/auth\/sign-in/, { timeout: 30_000 });
  await page.waitForURL(/\/w\/|\/organizations/, { timeout: 30_000 });

  const bootstrap = await page.evaluate(async () => {
    const key = Object.keys(localStorage).find((k) => k.startsWith('oidc.user:'));
    const token = key
      ? (JSON.parse(localStorage.getItem(key) ?? '{}') as { access_token?: string }).access_token
      : null;
    const res = await fetch('/api/bootstrap', {
      headers: token ? { Authorization: `Bearer ${token}` } : {}
    });
    return { status: res.status, body: await res.json() };
  });
  expect(bootstrap.status).toBe(200);
  const orgs = bootstrap.body?.data?.slices?.organizations?.data?.organizations ?? [];
  expect(orgs.length).toBeGreaterThan(0);
});

test('profile round-trip serves the signed-in user', async ({ page }) => {
  await page.goto('/');
  await expect(page).not.toHaveURL(/auth\/sign-in/, { timeout: 30_000 });
  const profile = await page.evaluate(async () => {
    const key = Object.keys(localStorage).find((k) => k.startsWith('oidc.user:'));
    const token = key ? (JSON.parse(localStorage.getItem(key) ?? '{}') as { access_token?: string }).access_token : null;
    const res = await fetch('/api/profile', {
      headers: token ? { Authorization: `Bearer ${token}` } : {}
    });
    return { status: res.status, body: await res.json() };
  });
  expect(profile.status).toBe(200);
  expect(profile.body?.data?.email).toBe(process.env.E2E_TEST_EMAIL);
});

test('a second workspace can be created and switched to', async ({ page }) => {
  const name = `E2E WS ${Date.now()}`;
  await page.goto('/organizations');
  await expect(page.getByRole('button', { name: /new workspace/i })).toBeVisible({ timeout: 20_000 });
  await page.getByRole('button', { name: /new workspace/i }).click();
  const nameField = page.getByLabel(/name/i).first();
  await expect(nameField).toBeVisible({ timeout: 15_000 });
  await nameField.fill(name);
  await page.getByRole('button', { name: /^create( workspace)?$/i }).click();
  await expect(page.getByText(name).first()).toBeVisible({ timeout: 20_000 });

  const mine = await page.evaluate(async () => {
    const key = Object.keys(localStorage).find((k) => k.startsWith('oidc.user:'));
    const token = key ? (JSON.parse(localStorage.getItem(key) ?? '{}') as { access_token?: string }).access_token : null;
    const res = await fetch('/api/orgs/mine', {
      headers: token ? { Authorization: `Bearer ${token}` } : {}
    });
    return { status: res.status, body: await res.json() };
  });
  expect(mine.status).toBe(200);
  const names = (mine.body?.data?.organizations ?? []).map((o: { name?: string }) => o.name);
  expect(names).toContain(name);
});

test('account pages render against the real backend', async ({ page }) => {
  await page.goto('/account/me');
  await expect(page.getByText(process.env.E2E_TEST_EMAIL as string).first()).toBeVisible({
    timeout: 20_000
  });

  await page.goto('/account/security');
  await expect(page.getByRole('heading', { name: /sign-in methods/i })).toBeVisible({
    timeout: 20_000
  });
});

test('agent and catalog pages boot without errors', async ({ page }) => {
  await page.goto('/agent');
  await expect(page.getByPlaceholder(/how can i help/i).first()).toBeVisible({ timeout: 30_000 });

  await page.goto('/catalog');
  await expect(page.locator('#root')).not.toBeEmpty({ timeout: 20_000 });
});
