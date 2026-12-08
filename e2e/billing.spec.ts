import { test, expect, type Page, type Route } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

/**
 * Billing page: plan summary, usage meters with quotas, plan comparison,
 * and the manual upgrade-request flow (no checkout yet).
 *
 * Captured screenshots go to e2e/screenshots/ for review.
 *
 *   npx playwright test e2e/billing.spec.ts
 */
const ORGS = [{ id: 'e2e-org', name: 'E2E Workspace', role: 'org:admin' }];

let requested: { target_plan: string } | null = null;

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
      } else if (path === '/api/orgs/e2e-org/billing') {
        body = {
          success: true,
          data: {
            plan: 'free',
            period: {
              start_iso: '2026-11-01T00:00:00.000Z',
              end_iso: '2026-11-12T00:00:00.000Z',
              source: 'natural-month'
            },
            usage: {
              tokens_input: 270000,
              tokens_output: 180000,
              tokens_total: 450000,
              invocations: 120,
              agent_sessions: 25,
              queries_run: 900,
              rows_scanned: 1000000,
              storage_bytes: 768 * 1024 * 1024,
              seats: 2
            },
            quotas: {
              monthlyTokens: 500000,
              monthlyQueries: 1000,
              storageBytes: 1073741824,
              seats: 3
            },
            status: { tokens: 'warning', queries: 'warning', storage: 'ok', seats: 'ok' },
            upgradeRequest: requested
              ? {
                  target_plan: requested.target_plan,
                  status: 'pending',
                  created_at: '2026-11-12T00:00:00.000Z'
                }
              : null
          }
        };
      } else if (
        path === '/api/orgs/e2e-org/plan-requests' &&
        route.request().method() === 'POST'
      ) {
        const payload = (route.request().postDataJSON() ?? {}) as { target_plan?: string };
        if (!payload.target_plan || !['free', 'pro', 'team'].includes(payload.target_plan)) {
          await route.fulfill({
            status: 400,
            contentType: 'application/json',
            json: { success: false, error: { message: 'bad plan' } }
          });
          return;
        }
        if (requested) {
          await route.fulfill({
            status: 409,
            contentType: 'application/json',
            json: { success: false, error: { message: 'pending exists' } }
          });
          return;
        }
        requested = { target_plan: payload.target_plan };
        body = {
          success: true,
          data: {
            id: 'req-1',
            org_id: 'e2e-org',
            target_plan: payload.target_plan,
            status: 'pending',
            created_at: '2026-11-12T00:00:00.000Z'
          }
        };
      }
      await route.fulfill({ status: 200, contentType: 'application/json', json: body });
    }
  );
}

test('billing page shows plan, meters and upgrade flow', async ({ page }) => {
  requested = null;
  await stubZitadelAuth(page);
  await mockGateway(page);
  await page.goto('/w/e2e-org/billing', { waitUntil: 'commit' });

  // Current plan + meters render with quota text.
  await expect(page.getByText('Current plan').first()).toBeVisible({ timeout: 20000 });
  await expect(page.getByText('AI tokens', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('450K of 500K')).toBeVisible();
  await expect(page.getByText('Nearing limit').first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Upgrade to Pro' })).toBeVisible();

  // Upgrade flow: dialog -> send -> pending banner, CTA disabled.
  await page.getByRole('button', { name: 'Upgrade to Pro' }).click();
  await expect(page.getByText('Plan changes are currently reviewed manually.')).toBeVisible();
  await page.getByRole('button', { name: 'Send request' }).click();
  await expect(page.getByText('Upgrade requested').first()).toBeVisible({ timeout: 10000 });
  await expect(page.getByRole('button', { name: 'Upgrade to Pro' })).toBeDisabled();
  await page.screenshot({ path: 'e2e/screenshots/billing-1280.png' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(500);
  await page.screenshot({ path: 'e2e/screenshots/billing-390.png' });
});

test('removed tokens page redirects to preferences', async ({ page }) => {
  await stubZitadelAuth(page);
  await mockGateway(page);
  await page.goto('/account/tokens', { waitUntil: 'commit' });
  await expect.poll(() => page.url(), { timeout: 10000 }).toContain('/account/me');
});

test('billing page shows merged usage content (calls, sessions, in/out)', async ({ page }) => {
  requested = null;
  await stubZitadelAuth(page);
  await mockGateway(page);
  await page.goto('/w/e2e-org/billing', { waitUntil: 'commit' });

  await expect(page.getByText('Current plan').first()).toBeVisible({ timeout: 20000 });
  await expect(page.getByText('120 calls · 25 sessions · 270K in / 180K out')).toBeVisible();
});

test('removed usage page redirects to billing', async ({ page }) => {
  await stubZitadelAuth(page);
  await mockGateway(page);
  await page.goto('/w/e2e-org/usage', { waitUntil: 'commit' });
  await expect.poll(() => page.url(), { timeout: 10000 }).toContain('/w/e2e-org/billing');
});
