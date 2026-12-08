# Chainlake App — UI Quality Standard

> Enforceable bar for every UI change. Findings are triaged P0 (broken /
> severe) → P1 (major inconsistency / important UX) → P2 (minor) → P3
> (polish). Ship only with zero open P0–P2.

## 1. Visual consistency

- One token system (`chainlake.css`); `lint:tokens` counts never grow vs
  baseline. No `text-[Npx]`, no hex/`rgb`/`oklch` literals outside
  `DESIGN.md` Appendix A exemptions (each with a code comment).
- One component per job (`ui/*` + shared layout); duplicated page-local
  variants are consolidated, not restyled around.
- Contextually different components may legitimately differ — audit compares
  against the pattern catalog (`UI-PATTERNS.md`), not pixel-equality.

## 2. Accessibility

- Keyboard: every action reachable, visible tight-ring focus, submenus open
  on arrow keys, Escape closes one level, focus returns to trigger.
- Semantics: `h1` page title, landmarks, skip-to-content, labeled menus,
  `aria-busy` on loading buttons, `role=button` + Enter/Space on clickable rows.
- Contrast: body text ≥ 4.5:1; `--primary` never as text on page
  (use `--primary-strong`); placeholders use solid muted text.
- Touch: ≥ 36px chrome targets (44px coarse for composer/send controls).

## 3. Responsive

- 1280 / 768 / 390 verified in light + dark. No page-level horizontal scroll
  at 390 (tables scroll internally). Drawer pushes at `≥1280px`, overlays
  below; phone uses bottom nav, never the rail.

## 4. States

Loading / empty (with action) / error (with retry) / no-permission on every
data region. No silent failures: trigger → loading → success toast or
folded-detail error. No raw stacks or HTTP bodies in user text.

## 5. Interaction

- One primary CTA per page; destructive flows tiered via `ConfirmDeleteDialog`.
- Toasts for operation results only; field errors inline. No double feedback.
- Copy in `en` + `zh` (`{{var}}` interpolation, `_one`/`_other` plurals);
  `i18n-guard` unit test must pass.

## 6. Performance & engineering

- No new UI libs / CSS vars without a confirmed written reason; lazy-route
  pages; no remounting the tree from global hosts (kbar mounts as sibling).
- `typecheck`, `lint`, unit tests, production build, Storybook-equivalent
  screenshot review (see §7) all green.

## 7. Verification (tooling)

| Layer | Tool | Command |
|---|---|---|
| Token drift | `lint:tokens` ratchet | `npm run lint:tokens` |
| Mechanical design audit | Impeccable detector | `.opencode/skills/impeccable/scripts/impeccable detect --json <targets>` |
| Cross-page consistency | Tavero scan (gateway-env dev on 127.0.0.1 + seeded session; see `UI-WORKFLOW.md` audit guide) | `npm run tavero:scan`, `npx tavero findings`, `npx tavero diff` |
| Functional + tri-viewport screenshots | Playwright (1280/768/390 projects) | `npx playwright test e2e/p0-core.spec.ts`, project-scoped specs |
| Accessibility | axe-core spec | `npx playwright test e2e/axe-core.spec.ts` |
| Baselines | Committed `e2e/screenshots/` + `.tavero/decisions.json` | Review diffs; update only for approved changes |

Tavero covers rendered buttons / cards / colors / scales (light for
structure, dark pass for color regressions) with file:line + expected-token
fixes. It does **not** cover interaction states, loading/empty/error
variants, keyboard behavior, or information hierarchy — those stay on
Playwright specs + human screenshot review. Findings a person marks
Intended are hidden from the agent until they grow.
