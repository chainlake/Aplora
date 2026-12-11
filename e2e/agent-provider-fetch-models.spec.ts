import { test, expect, type Page, type Route } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';

/**
 * Provider connect flow — Astonish-style model auto-discovery.
 *
 * After entering a base URL, "Fetch models" probes the provider's
 * OpenAI-compatible `/models` endpoint (mocked here) and offers the
 * returned ids as checkboxes; "Add selected" appends them as model
 * rows instead of typing ids by hand.
 */
const ORGS = [{ id: 'e2e-org', name: 'E2E Workspace', role: 'org:admin' }];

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
    async (route: Route) => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      const method = route.request().method();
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
        res = { data: { organizationAdmin: true, platformAdmin: false } };
      } else if (path === '/api/ai-catalog/native-providers') {
        res = { success: true, data: [] };
      } else if (path === '/api/org-providers/fetch-models' && method === 'POST') {
        res = { success: true, data: { models: ['qwen3:14b', 'qwen3:8b'] } };
      } else if (path === '/api/org-providers') {
        res = { success: true, data: [] };
      }
      await route.fulfill({ status: 200, contentType: 'application/json', json: res });
    }
  );
}

test('connect flow fetches models and adds the selected ones', async ({ page }) => {
  const errors = track(page);
  await stubZitadelAuth(page);
  await mockGateway(page);
  await page.goto('/w/e2e-org/ai-settings', { waitUntil: 'commit' });

  // Open the Custom provider connect form.
  const customRow = page.locator('li', { hasText: 'Custom provider' }).first();
  await expect(customRow).toBeVisible({ timeout: 15_000 });
  await customRow.getByRole('button', { name: /connect/i }).click();

  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible({ timeout: 10_000 });
  await dialog
    .getByPlaceholder(/display name|name/i)
    .first()
    .fill('E2E Ollama');
  await dialog.getByPlaceholder('https://api.example.com').fill('https://llm.example.com/v1');

  // Fetch models from the mocked provider.
  await dialog.getByRole('button', { name: /fetch models/i }).click();
  await expect(dialog.getByText('qwen3:14b')).toBeVisible({ timeout: 10_000 });
  await expect(dialog.getByText('qwen3:8b')).toBeVisible();

  // Deselect one, add the rest as model rows.
  await dialog.getByText('qwen3:8b').click();
  await dialog.getByRole('button', { name: /add selected/i }).click();
  await expect(dialog.getByText('qwen3:14b')).toBeHidden();

  // The remaining selection landed as an editable model row.
  const rows = dialog.locator('input[value="qwen3:14b"]');
  await expect(rows.first()).toBeVisible();

  expect(errors).toEqual([]);
});
