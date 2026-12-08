# Chainlake App — UI Development Workflow

> The single checklist for Coding Agents changing UI. Normative details live
> in the linked docs — this file states the order of operations, not the rules.
> Product context: `PRODUCT.md` · Design system: `DESIGN.md` (+ normative
> `docs/design/DESIGN.md`) · Patterns: `UI-PATTERNS.md` · Quality bar: `UI-QUALITY.md`.

## Before implementation

1. Read `PRODUCT.md` (what the surface is for) and the relevant `DESIGN.md` /
   `UI-PATTERNS.md` sections (which tokens, components, patterns apply).
2. Find the existing shared component or page that already does this
   (`src/components/ui/*`, layout, feedback). Reuse beats rebuild; a new
   custom component needs a written justification.
3. Check a sibling page at 1280/768/390 in light + dark for the density,
   hierarchy, and empty/loading/error conventions to match.

## During implementation

1. Tokens only (`chainlake.css`); no hardcoded colors/spacing/radii/shadows/
   type. Exemptions (`DESIGN.md` Appendix A) carry a code comment.
2. Interaction from `UI-PATTERNS.md` (Parent → Submenu → Selection for nested
   menus; `ConfirmDeleteDialog` L1/L2/L3 for deletes; `useAppForm` for forms;
   TanStack Table with skeleton/empty-with-action/error-with-retry).
3. Keyboard + focus-visible ring + `aria` labels on everything interactive;
   no `window.confirm`; copy via i18n `en`+`zh` (`{{var}}` only).

## After implementation

| Check | Command / target | When |
|---|---|---|
| Types + lint + tokens | `npm run typecheck`, `npm run lint`, `npm run lint:tokens` (counts must not grow) | Every change |
| Unit | `npm run test:unit` | Behavior change |
| Detector | `.opencode/skills/impeccable/scripts/impeccable detect --json <targets>` | Every UI change |
| Targeted Playwright | `npx playwright test <spec> --project=chromium-1280` (+768/390 for chrome) | Touched flows |
| Targeted Tavero | `npx tavero scan --url http://127.0.0.1:5173 --routes <route> --rules <rules>` → `tavero diff` | Touched pages (~30s; see audit guide below) |
| Storybook | `npm run build-storybook` (+ story for new/changed shared states) | Shared component change |
| Full gates | `npm run build`, full Playwright suite, full Tavero scan | Pre-merge |

## Audit guide (Tavero vs Playwright)

- **Targeted Tavero** (one route + rules, ~30s): after editing a page — catches
  rendered token/component drift on that page. Findings on untouched routes
  are carried over ("stale"); a full scan is required to confirm global
  resolution. Requires the gateway-env dev server on 127.0.0.1
  (`VITE_GATEWAY_BASE_URL=http://127.0.0.1:8787 npm run dev`) + seeded
  `.tavero/session.json` (origin-bound — scan the same origin).
  Playwright specs use `http://localhost:5173` with the **plain** dev server
  instead (they mock the gateway per test). See `scripts/tavero-harness/README.md`.
- **Full Tavero** (~6 min, 38 routes × 3 viewports + dark): pre-merge and
  after multi-page changes. Triage new findings; `accepted` decisions live
  in `.tavero/decisions.json` with reasons and auto-reopen when evidence grows.
- **Targeted Playwright**: touched flows incl. keyboard/Escape/focus behavior
  (things Tavero cannot see: interaction states, empty/loading/error variants,
  focus management, information hierarchy).
- **Full Playwright regression**: pre-merge.

## Adding a new business-facing route

1. Implement behind the real IA (`src/spa/static-console-shell.tsx`).
2. Add the concrete path to `.tavero/routes.json` (no dynamic segments;
   one example id per `:param`) — see `scripts/tavero-harness/README.md`.
3. Verify 1280/768/390 × light/dark; add Playwright coverage;
   run targeted Tavero; confirm shared navigation/patterns match.
