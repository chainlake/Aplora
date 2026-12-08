# Final verification report — Phase 2 (feat/ui-ux-system-upgrade)

Date: 2026-11-18. Environment: WSL (Ubuntu 26.04), browsers installed,
`node_modules`/`dist` ownership repaired (`chown ubuntu:ubuntu`, least
invasive — project-local dirs only, no system changes).

## 1. Environment blockers — resolved

| Blocker (Phase 1) | Resolution |
|---|---|
| Root-owned `node_modules` (`EACCES` on install) | `sudo chown -R ubuntu:ubuntu node_modules` — project-local only |
| Root-owned `dist/` (vite `prepare-out-dir EACCES`) | Same chown on `dist/` |
| Missing Playwright system libs (`libnspr4.so`) | `sudo npx playwright install-deps chromium` (apt) |
| Tavero's bundled Playwright 1.61.1 browser missing | `node node_modules/tavero/node_modules/playwright/cli.js install chromium` (1228 builds; repo spec still uses 1.62.1/1234) |
| `tsc` stale `simple-icons` error | Gone after `npm install` completed (missing dep installed) |

No `node_modules` deletion, no system-wide ownership changes.

## 2. Tavero — actual scans completed

Harness: `scripts/tavero-harness/` (stub gateway :8787 + stub OIDC +
`seed-session.mjs` → `.tavero/session.json`; concrete routes in
`.tavero/routes.json`). First full scan crawled a stale server
("Static Console is not configured" on all pages) — caught by screenshot
inspection, server restarted with `VITE_GATEWAY_BASE_URL`, re-verified via
`verify-route.mjs`, then rescanned. Lesson recorded in the harness README.

- Scan 3 (baseline, real render): 90 pages (23 routes × mobile/tablet/
  desktop + dark), 120 components, 5801 instances — 3 high / 8 medium / 5 info.
- Genuine fixes shipped from findings:
  - `PlanBadge` `px-[5.5px] py-[3px]` → `px-1.5 py-0.5` (off-scale 3px padding).
  - `TabsList` `p-[3px]` → `p-0.5` ( surfaced by rescan after the PlanBadge fix).
  - Logs segmented tabs `rounded` (4px) → `rounded-sm` (scale alignment).
- Rescan + `tavero diff`: padding finding → "Every padding value is on the
  declared scale" (0 off-scale). `findings` (default): only 5 zero-off-scale
  inventory infos — **zero actionable findings remain**.
- 11 findings triaged `accepted` with reasons in `.tavero/decisions.json`
  (committed): runtime OIDC-hue avatar (A3), echarts canvas hex (A2),
  fractional 440/450 weights (D6), sonner/xyflow internals, composer
  focus-state border variance, documented `role=button`/dropzone/aui/skip-link
  buttons, empty-state panels. Each reopens automatically if evidence grows.

## 3. Storybook — focused adoption (D4 revised)

- Installed: `storybook`, `@storybook/react-vite`, `@storybook/addon-docs`,
  `@storybook/addon-a11y` (10.6.7, Vite 7 + React 19 compatible).
  Lockfile `resolved` stays on `registry.npmjs.org`.
- `.storybook/`: real `@` alias, Sentry plugin stripped for stories,
  preview with real tokens CSS + `next-themes` + real `en`/`zh` bundles and
  theme/locale toolbars, axe a11y config.
- 6 story files / 25 stories, all real production components + real `t()`
  keys (i18n-guard passes): Dropdown+Nested Submenu, Dialog + ConfirmDelete
  L1/L2/L3, Button (11), Tabs, Badge/PlanBadge, DataTable
  (populated/empty/loading skeleton/error/compact).
- Verified: `npm run build-storybook` passes; sampled stories screenshot in
  light + dark with zero page errors (`verify-stories.mjs`); `npm run storybook`
  serves on :6006.
- Deliberately NOT storied (documented alternative): account popup, AI
  composer, chart container — runtime-bound (auth/org/router, assistant-ui
  runtime, echarts); covered by `e2e/account-popup.spec.ts`, shell-shots and
  Tavero instead of mocks. Dead `OrgSwitcher`/`NavMain` (zero production
  references) got no stories.

## 4. Playwright — results

Dev server :5173 (standard config; specs mock the gateway per-test).

| Spec | 1280 | 768 | 390 |
|---|---|---|---|
| `shell-smoke` (rail/popup/drawer incl. new submenu flow) | ✅ | ✅ | ✅ |
| `account-popup` (new: workspace/theme/language/notifications flyouts + Escape) | ✅ | ✅ | skipped (bottom nav, no popup) |
| `axe-core` | ✅ | ✅ | ✅ |
| `account-audit` + `account-preferences` | ✅ | ✅ | ✅ |
| `p0-core` (6 P0 flows) | ✅ 6/6 | ✅ 6/6 | ✅ 6/6 |
| `screenshots` metadata-panel + `dialog-screenshots` | ❌ pre-existing (see §6) | ❌ | ❌ |

## 5. Static gates

- `tsc --noEmit`: clean. `npm run lint`: 0 errors (warnings pre-existing,
  mostly e2e `console`; `storybook-static/` added to oxlint ignores).
- `npm run lint:tokens`: M1/M2/M3 0 = baseline.
- `npm run test:unit`: **306/306** (incl. i18n-guard 4/4, now also covering stories).
- `npm run build`: ✅ (~21s). `npm run build-storybook`: ✅ (~60s).

## 6. Remaining issues (no open P0–P2 from this upgrade)

0. **Fixed during verification** (would have been P0/P1):
   - `e2e/p0-core` catalog test mocked a pre-unified-tree API: added
     `/api/catalog/tree` mock (test-only, intent unchanged) — 6/6 on
     1280/768/390.
   - Genuine P1 responsive bug found by the 768 run: the catalog nav panel
     opened as an overlay drawer by default, covering the file list
     (`catalog-nav-panel.tsx`: `collapsed` defaulted false with no
     narrow-entry collapse, unlike Tier2/agent-history). Fixed: narrow
     viewports (`<1024px`, matching `useBreakpoint`) now start collapsed
     unless the user explicitly expanded before (stored `'0'` still wins).
     Verified: 768 catalog test passes; desktop behavior unchanged
     (no stored pref → still open).
1. **Stale specs on retired `/p/:id/*` routes** (`dialog-screenshots`, `screenshots`
   metadata-panel): navigate to routes removed by the workspace flattening
   (commits `0f22fcaa`/`49955bc3`, predating this branch; router has no `/p/`
   route — verified by code read; my diff touches none of those files). They
   fail identically with or without this branch. Rewriting them to `/w/`
   routes + the new explorer UI is a separate workstream, tracked here, not
   silently fixed.
2. **P1-1 composer placeholder**: fixed (`placeholder:text-muted-foreground`)
   + thread-list group label brought to solid muted in the same pass;
   Impeccable `detect` on touched files: zero findings. Rendered check via
   dark/light screenshots (agent page renders; placeholder visible in composer).
3. **Tavero `/` route**: lands on `/auth/sign-in` (redirect bootstrap needs a
   real gateway session); the route itself is a redirect, not a page — no
   coverage lost.
4. Decorative `/60` muted icon tones + `/70` meta text: accepted as-is
   (non-text/decorative or below-action threshold), recorded in the audit.

## 7. Screenshots

- `docs/ui-ux-audit/screenshots/popup-{base,workspace,theme,language,notifications}-{1280,768}-{light,dark}.png`
  (20 files): popup + every flyout, both themes, both rail viewports — all
  show the Parent → Submenu → Selection contract with consistent widths,
  chevrons, checkmarks, and compact parent height.
- `e2e/screenshots/` goldens refreshed by the passing shell run
  (`shell-account-popup-light.png` etc.).
- Storybook story shots: `/tmp/opencode/sb-*.png` (harness output, not committed).

## 8. Verdict

- Completed + verified: account-menu remediation (browser-tested), P1-1 fix,
  Tavero scan→fix→rescan loop (0 actionable), focused Storybook (built +
  rendered), new popup regression spec, static gates, production + storybook builds.
- Implemented, covered by committed tests: p0 mock-shape fix (`/api/catalog/tree`).
- Blocked / out of scope: stale `/p/`-route specs (§6.1) — documented, unrelated.
