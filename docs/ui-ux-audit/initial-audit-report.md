# Initial UI audit — 2026-11-18 (feat/ui-ux-system-upgrade)

Scope: full accessible surface (shell, rail, account popup, all `/w/:orgId`
routes, `/organizations`, `/account/*`, `/notifications`), read from current
code + committed Playwright screenshots + `.impeccable/audit` latest scan
(16/20). No browser in this session; rendered verification is marked
**to-be-done-manually** per step below.

## P0 — broken / severe

| ID | Finding | Status |
|---|---|---|
| P0-1 | Account popup excessively tall: workspace list + theme radios rendered inline in the parent popover; mixed submenu/inline patterns in one menu | **Fixed this session**: workspace → submenu (trigger shows current workspace), theme → submenu (System/Dark/Light radios), language unchanged (already submenu), notifications unchanged (already submenu). File: `src/components/layout/user-account-menu.tsx` |

## P1 — major

| ID | Finding | Status |
|---|---|---|
| P1-1 | Assistant-ui composer placeholder contrast 3.2:1 (`placeholder:text-muted-foreground/65`) | Open, pre-existing (also flagged by Impeccable audit). Fix: solid `text-muted-foreground` in aui composer; then re-run detector |
| P1-2 | No root PRODUCT.md / DESIGN.md → Impeccable `context` resolves null paths, agent misses product brief | **Fixed this session**: added `PRODUCT.md`, `DESIGN.md` (summary, defers to `docs/design/DESIGN.md`), `UI-PATTERNS.md`, `UI-QUALITY.md` |

## P2 — minor

| ID | Finding | Status |
|---|---|---|
| P2-1 | Rail icon buttons 32–36px < 44px coarse ideal (top row 32px, nav rows 32px) | Accepted tradeoff (density is the rail's job; WCAG AA 2.5.8 24px floor met; coarse pointers get 36–44px on chrome buttons). Recorded, not "fixed" |
| P2-2 | Tavero not installed → no rendered cross-page token audit | Partially fixed: evaluated (compatible), wired scripts + MCP + gitignore + docs; `npm install` blocked by root-owned `node_modules` in this session (see `tavero-integration.md`) |
| P2-3 | Storybook absent (prompt §6 asks for it) | Deliberately not installed: `docs/design/ui-tooling.md` D4 records the confirmed decision (50 thin Base-UI wrappers; stories cost > value; Playwright tri-viewport screenshots + committed `e2e/screenshots/` are the regression net). Revisit if shared components pass ~80 or cross-team reuse starts |

## P3 — polish (deferred, no scope expansion)

- Org avatar white-on-hue 4.2:1 (data-driven hue, exempt class).
- Nested-card flattening in empty-state/composer markup (pre-existing).
- `styles.css:608` gradient text (pre-existing).
- Phone drawer is docked overlay, not bottom sheet (kept behavior).

## Coverage notes

- E2E: 50+ specs; P0 flows in `e2e/p0-core.spec.ts`; axe-core in
  `e2e/axe-core.spec.ts`; tri-viewport projects (1280/768/390) in
  `playwright.config.ts`; OIDC stub fallback when no test account.
- Visual regression today = committed `e2e/screenshots/` + human comparison;
  no `toHaveScreenshot` assertions yet (dynamic data + auth make strict
  baselines flaky; Tavero scan is the planned mechanical complement).
- Manual verification still required: open popup submenus at 1280/768/390 in
  light + dark, screenshot, compare with `e2e/screenshots/` goldens.
