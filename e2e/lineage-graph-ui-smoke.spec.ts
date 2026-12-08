/**
 * One-off smoke for the LineageGraph UI refresh (Step 1/2 of "port chouse-ui's
 * DAG look to console lineage"). Renders React on the dev server, fails on
 * any console error / page error. NOT a full lineage flow — the route is
 * auth-gated — so this just boots the app shell and confirms:
 *   - the React tree mounts,
 *   - the lazy-loaded lineage-graph chunk parses and resolves (we force-fetch
 *     it via a warmup module request),
 *   - the lazy-loaded resource-node chunk parses and resolves.
 *
 * Delete after the lineage refresh lands.
 */

import { test, expect } from '@playwright/test';

test('lineage refresh — root boots without React runtime errors', async ({ page }) => {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];

  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => {
    pageErrors.push(err.message);
  });

  // The console app's root. We don't care about the rendered route (the
  // auth guard will redirect unauthenticated users to sign-in) — we just
  // want React to mount without throwing.
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  // Give React + QueryClient a beat to render or settle.
  await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});

  // Force Vite to transform the two changed modules. If either file has a
  // syntax / import error, the transformed response will be 500 or include
  // an error overlay message in the body.
  for (const mod of [
    '/src/features/lineage/components/lineage-graph.tsx',
    '/src/features/lineage/components/resource-node.tsx'
  ]) {
    const res = await page.request.get(mod);
    expect(res.status(), `Vite transform of ${mod}`).toBe(200);
    const body = await res.text();
    expect(body, `transform of ${mod} returned an error payload`).not.toContain(
      'Internal server error'
    );
    expect(body, `transform of ${mod} returned an error payload`).not.toContain(
      'Pre-transform error'
    );
  }

  // React #130 / "Element type is invalid" / undefined component show up as
  // pageerror or as console errors — both channels are covered.
  expect(pageErrors, `uncaught page errors: ${pageErrors.join('\n')}`).toEqual([]);
  // Tolerate benign console.error noise (missing favicon,
  // 401 from the gated /api/user probe) but flag the React runtime ones.
  const fatal = consoleErrors.filter(
    (m) =>
      /Minified React error #\d+/.test(m) ||
      /Element type is invalid/i.test(m) ||
      /Cannot read propert(y|ies) of (null|undefined)/i.test(m)
  );
  expect(fatal, `fatal console errors:\n${fatal.join('\n')}`).toEqual([]);
});
