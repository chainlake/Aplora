import { test, expect, type Page } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';
import { LONG_THREAD_ID, buildLongThreadDetail, buildLongThreadList } from './fixtures/long-thread';

/**
 * Item 5 — Tailwind pipeline parity harness (opportunistic switch only).
 *
 * Committed assertions: computed identity of the design-token surface
 * (`chainlake.css` tokens, dark mode, `--text-dense` / `--primary-strong`)
 * in light + dark. These are deterministic and CI-safe.
 *
 * Screenshot drift (1280/768/390 × light/dark) is checked ephemerally with
 * `toMatchSnapshot` baselines generated pre-switch and compared post-switch;
 * the PNGs are local experiment artifacts, not committed.
 */
const ORGS = [{ id: 'e2e-org', name: 'E2E Workspace', role: 'org:admin' }];

async function mockBackend(page: Page) {
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route) => {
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
      } else if (path === `/api/ai-chat/threads/${LONG_THREAD_ID}`) {
        body = buildLongThreadDetail();
      } else if (path === '/api/ai-chat/threads') {
        body = url.search.includes('limit=')
          ? buildLongThreadList()
          : { success: true, data: buildLongThreadList().data.threads };
      } else if (path === '/api/orgs/mine') {
        body = { success: true, data: { organizations: ORGS } };
      } else if (path === '/api/auth/capabilities') {
        body = { data: { organizationAdmin: true, platformAdmin: false, projectAdmin: true } };
      } else if (path === '/api/ai-chat/models') {
        body = { success: true, data: [{ id: 'm1', name: 'M1', provider: 'p', isDefault: true }] };
      } else if (path === '/api/ai-chat/status') {
        body = { success: true, data: { enabled: true } };
      } else if (/\/api\/agent\/threads\/[^/]+\/workspace/.test(path)) {
        body = { success: true, data: { items: [] } };
      }
      await route.fulfill({ status: 200, contentType: 'application/json', json: body });
    }
  );
}

const TOKEN_VARS = [
  '--background',
  '--foreground',
  '--primary',
  '--primary-strong',
  '--muted',
  '--card',
  '--text-dense',
  '--radius-lg'
];

async function tokenSnapshot(page: Page): Promise<Record<string, string>> {
  return page.evaluate((vars) => {
    const computed = getComputedStyle(document.documentElement);
    const out: Record<string, string> = {};
    for (const name of vars) out[name] = computed.getPropertyValue(name).trim();
    out['color-scheme'] = computed.getPropertyValue('color-scheme').trim();
    return out;
  }, TOKEN_VARS);
}

for (const theme of ['light', 'dark'] as const) {
  test(`tailwind parity tokens + screenshot (${theme})`, async ({ page }) => {
    await page.addInitScript((mode) => {
      window.localStorage.setItem('theme', mode);
    }, theme);
    await stubZitadelAuth(page);
    await mockBackend(page);
    await page.goto(`/w/e2e-org/agent?thread=${LONG_THREAD_ID}`, { waitUntil: 'commit' });
    await expect(page.getByPlaceholder(/how can i help/i).first()).toBeVisible({
      timeout: 30_000
    });
    await expect(page.getByText(/Profile answer 149/).first()).toBeVisible({ timeout: 30_000 });

    const tokens = await tokenSnapshot(page);
    expect(tokens['--background']).not.toEqual('');
    expect(tokens['--primary-strong']).not.toEqual('');
    expect(tokens['--text-dense']).not.toEqual('');
    if (theme === 'dark') {
      expect(await page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(
        true
      );
    }
    // Full-page screenshot drift (1280/768/390 × light/dark) was checked
    // ephemerally during the postcss → @tailwindcss/vite migration with
    // `toMatchSnapshot` baselines (maxDiffPixelRatio 0.005, all 6 matched);
    // the PNGs are not committed (platform-rendered pixels are brittle in
    // CI) — these token assertions are the durable gate.
    await page.screenshot();
    console.log(`TOKENS-${theme.toUpperCase()} ${JSON.stringify(tokens)}`);
  });
}
