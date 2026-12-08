import { test, expect, type Page } from '@playwright/test';
import { stubZitadelAuth } from './helpers/zitadel-auth';
import {
  LONG_THREAD_ID,
  buildLongThreadDetail,
  buildLongThreadList,
  buildProfileStreamChunks
} from './fixtures/long-thread';

/**
 * Item 2 — virtualization profiling (measure first, virtualize only on pain).
 *
 * Loads the fixed 300-message SSE fixture thread, scrolls the transcript
 * (ThreadPrimitive.Messages, owned by thread.aui.tsx), renders the 200-row
 * history rail, and streams one follow-up — collecting:
 *   - longtask count + total blocking time during load / scroll / stream
 *   - DOM node count + transcript scrollHeight
 *   - scroll FPS (rAF deltas) top-to-bottom
 *
 * This spec is a measurement harness, not a gate: it always passes when the
 * page stays error-free and prints the profile JSON. Numbers go to
 * `docs/quality/virtualization-profile.md`. Decision rule: virtualize an
 * outer list only if its own render dominates a longtask budget (>200ms
 * total blocking on scroll or >2s extra load); the transcript
 * (thread.aui.tsx:202 scroll/follow owner) is never virtualized first.
 */
const ORGS = [{ id: 'e2e-org', name: 'E2E Workspace', role: 'org:admin' }];

function sse(chunks: unknown[]): string {
  return chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('');
}

async function mockProfileBackend(page: Page) {
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route) => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      const method = route.request().method();
      // Stream paths: current code posts to `/api/ai-chat/stream-v2`; the
      // pre-item-1 baseline generation posted to `/api/ai-chat/stream` with
      // the same SSE delta wire format. One fixed fixture serves both.
      if (
        method === 'POST' &&
        (path === '/api/ai-chat/stream-v2' || path === '/api/ai-chat/stream')
      ) {
        await route.fulfill({
          status: 200,
          contentType: 'text/event-stream',
          body: sse(buildProfileStreamChunks())
        });
        return;
      }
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
        // Legacy full-list shape (array) vs paged sidebar shape (limit param).
        // The stress case returns all 200 fixture threads in one page;
        // PROFILE_RAIL=empty isolates the transcript cost from the rail cost.
        if (process.env.PROFILE_RAIL === 'empty') {
          body = url.search.includes('limit=')
            ? { success: true, data: { threads: [], nextCursor: null } }
            : { success: true, data: [] };
        } else {
          body = url.search.includes('limit=')
            ? buildLongThreadList()
            : {
                success: true,
                data: buildLongThreadList().data.threads
              };
        }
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
      } else if (path.includes('/dashboard-folders')) {
        body = { success: true, data: [] };
      }
      await route.fulfill({ status: 200, contentType: 'application/json', json: body });
    }
  );
}

interface ProfileNumbers {
  domNodes: number;
  scrollHeight: number;
  loadLongTasks: number;
  loadBlockingMs: number;
  scrollLongTasks: number;
  scrollBlockingMs: number;
  scrollP50Fps: number;
  streamLongTasks: number;
  streamBlockingMs: number;
}

async function installLongtaskTap(page: Page) {
  // Installed before navigation so it survives goto (evaluate-based taps
  // die on navigation). Each phase drains the buffer for its own window.
  await page.addInitScript(() => {
    const store = (window as unknown as { __lt: Array<{ duration: number }> }).__lt ?? [];
    (window as unknown as { __lt: Array<{ duration: number }> }).__lt = store;
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) store.push({ duration: entry.duration });
    });
    observer.observe({ entryTypes: ['longtask'] });
  });
}

async function drainLongtasks(page: Page) {
  return (await page.evaluate(() => {
    const store = (window as unknown as { __lt: Array<{ duration: number }> }).__lt ?? [];
    (window as unknown as { __lt: Array<{ duration: number }> }).__lt = [];
    return {
      count: store.length,
      blockingMs: Math.round(store.reduce((sum, e) => sum + Math.max(0, e.duration - 50), 0))
    };
  })) as { count: number; blockingMs: number };
}

test('long-thread profile: load, scroll, stream', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  await stubZitadelAuth(page);
  await mockProfileBackend(page);
  await installLongtaskTap(page);

  // Warmup pass: vite dev transforms lazily per request, so the first
  // navigation pays module-transform cost that has nothing to do with the
  // thread render. Warm, discard, then measure a hot reload.
  await page.goto(`/w/e2e-org/agent?thread=${LONG_THREAD_ID}`, { waitUntil: 'commit' });
  await expect(page.getByPlaceholder(/how can i help/i).first()).toBeVisible({
    timeout: 60_000
  });
  await expect(page.getByText(/Profile answer 149/).first()).toBeVisible({ timeout: 60_000 });
  await drainLongtasks(page);

  await page.reload({ waitUntil: 'commit' });
  await expect(page.getByPlaceholder(/how can i help/i).first()).toBeVisible({
    timeout: 30_000
  });
  // Last fixture answer must have rendered.
  await expect(page.getByText(/Profile answer 149/).first()).toBeVisible({ timeout: 30_000 });
  const load = await drainLongtasks(page);
  console.log(`LOAD-PROFILE ${JSON.stringify({ ...load, domNodes: 0, scrollHeight: 0 })}`);

  const dom = await page.evaluate(() => ({
    nodes: document.querySelectorAll('*').length,
    scrollHeight:
      document.querySelector("[data-slot='aui_thread-viewport']")?.scrollHeight ??
      document.body.scrollHeight
  }));

  // Scroll the transcript top -> bottom in one sweep, sampling rAF FPS.
  const scrollProbe = await page.evaluate(async () => {
    const viewport = document.querySelector(
      "[data-slot='aui_thread-viewport']"
    ) as HTMLElement | null;
    const el = viewport ?? document.scrollingElement!;
    const frames: number[] = [];
    let last = performance.now();
    const raf = (t: number) => {
      frames.push(t - last);
      last = t;
    };
    const top = 0;
    const bottom = 'scrollHeight' in el ? (el as HTMLElement).scrollHeight : 0;
    el.scrollTop = top;
    await new Promise((r) => requestAnimationFrame(r));
    return await new Promise<{ deltas: number[]; height: number }>((resolve) => {
      const deltas: number[] = [];
      let prev = performance.now();
      const tick = (t: number) => {
        deltas.push(t - prev);
        prev = t;
        void raf;
        void frames;
        if (el.scrollTop < bottom - el.clientHeight - 40) {
          el.scrollTop += Math.max(600, el.clientHeight);
          requestAnimationFrame(tick);
        } else {
          resolve({ deltas, height: bottom });
        }
      };
      requestAnimationFrame(tick);
    });
  });
  const sorted = [...scrollProbe.deltas].toSorted((a, b) => a - b);
  const p50 = sorted.length ? sorted[Math.floor(sorted.length / 2)]! : 16.7;
  void scrollProbe.height;

  await page.evaluate(() => {
    const viewport = document.querySelector(
      "[data-slot='aui_thread-viewport']"
    ) as HTMLElement | null;
    const el = viewport ?? document.scrollingElement!;
    el.scrollTop = 0;
  });
  await page.waitForTimeout(500);
  const scrollTasks = await drainLongtasks(page);

  const profile: ProfileNumbers = {
    domNodes: dom.nodes,
    scrollHeight: dom.scrollHeight,
    loadLongTasks: load.count,
    loadBlockingMs: load.blockingMs,
    scrollLongTasks: scrollTasks.count,
    scrollBlockingMs: scrollTasks.blockingMs,
    scrollP50Fps: Math.round(1000 / Math.max(1, p50)),
    streamLongTasks: 0,
    streamBlockingMs: 0
  };
  console.log(`SCROLL-PROFILE ${JSON.stringify(profile)}`);

  // Stream one follow-up into the long thread.
  const composer = page.getByPlaceholder(/how can i help/i).first();
  await composer.focus();
  await composer.pressSequentially('profile follow-up', { delay: 5 });
  await page.keyboard.press('Enter');
  await expect(page.getByText(/Profiled follow-up/).first()).toBeVisible({ timeout: 30_000 });
  const stream = await drainLongtasks(page);
  profile.streamLongTasks = stream.count;
  profile.streamBlockingMs = stream.blockingMs;
  console.log(
    `STREAM-PROFILE ${JSON.stringify({ streamLongTasks: stream.count, streamBlockingMs: stream.blockingMs })}`
  );
  console.log(`LONG-THREAD-PROFILE ${JSON.stringify(profile)}`);
  expect(errors, `page errors:\n${errors.join('\n')}`).toEqual([]);
});
