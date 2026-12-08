# Progress tracker — Phases 1–3 (feat/ui-ux-system-upgrade)

## Phase 3 — done (final stabilization, verified)

- [x] Task A: 11 accepted findings re-verified; reopen proven (detail routes
  + planted violation); boundaries updated in `.tavero/decisions.json`.
- [x] Task B: manifest 30 → 38 routes; full router cross-check done.
- [x] Task C: both stale `/p/` spec groups migrated to `/w/` IA and green
  (dialog 7/7, catalog screenshots 3/3); obsolete scenarios documented.
- [x] Task D: full 6m03s vs targeted ~28s measured; plant/detect/resolve
  proven; origin + dev-flavor pitfalls documented.
- [x] Task E: `UI-WORKFLOW.md` + AGENTS.md pointer + UI-QUALITY row.
- [x] Task F: Storybook rebuilt green, 25 stories render-verified.
- [x] Task G: all gates green (see phase-3-final-report.md §8).
- [x] Report: `docs/ui-ux-audit/phase-3-final-report.md`.

## Phase 2 — done (verified, browser-backed)

- [x] Env blockers resolved (project-local `chown` for `node_modules`/`dist`,
  `install-deps chromium`, Tavero's nested-Playwright browser). No system-wide changes.
- [x] Account popup P0 fix — browser-verified: 20 screenshots
  (`docs/ui-ux-audit/screenshots/popup-*-{1280,768}-{light,dark}.png`),
  new `e2e/account-popup.spec.ts` passes on 1280 + 768 (390 uses bottom nav).
- [x] P1-1 composer placeholder fixed (`placeholder:text-muted-foreground`;
  thread-list group label to solid muted in the same pass) + Impeccable
  `detect` clean on touched files.
- [x] Tavero: 3 real scans (stub gateway + seeded session + routes.json).
  Genuine fixes: PlanBadge padding, TabsList padding, logs segmented radius.
  Rescan + diff: 0 actionable findings; 11 `accepted` with reasons in
  committed `.tavero/decisions.json`. See `final-verification-report.md` §2.
- [x] Storybook focused adoption (D4 revised in `docs/design/ui-tooling.md`):
  6 story files / 25 stories, real components + tokens + `t()` copy,
  `npm run storybook` / `npm run build-storybook` both pass, light/dark
  render-verified, i18n-guard passes on stories.
- [x] P0 mock-shape fix: `e2e/p0-core.spec.ts` catalog test mocks
  `/api/catalog/tree` (unified-tree refactor drift, test-only change).
- [x] Genuine P1 found by the 768 run and fixed: catalog nav panel no longer
  opens as an overlay covering content on tablet/phone entry
  (`catalog-nav-panel.tsx` narrow-default collapsed, stored prefs respected).
- [x] Static gates: `tsc` clean, `lint` 0 errors, `lint:tokens` 0/0/0,
  `test:unit` 306/306, `npm run build` ✅, `npm run build-storybook` ✅.

## Open / known

1. Stale specs on retired `/p/:id/*` routes (`dialog-screenshots`,
   `screenshots` metadata-panel): fail identically with/without this branch
   (router has no `/p/` route). Rewrite to `/w/` IA is a separate workstream.
2. p0-core: 6/6 on 1280/768/390 (run pending at time of writing — now complete).
   `final-verification-report.md` §4 is filled in.
3. First Tavero scan lesson: always verify the dev server content
   (`verify-route.mjs`) before scanning — a stale server yields a clean but
   meaningless scan.

## Acceptance mapping (prompt §10, updated)

- Product/design docs: DONE. Impeccable integration: DONE.
- Account menu corrected: DONE + browser-verified.
- Storybook: DONE (focused, built, rendered).
- Playwright: integrated + new popup spec; p0 6/6 on 1280.
- Zero open P0–P2 from this upgrade; stale-spec failures documented, unrelated.
