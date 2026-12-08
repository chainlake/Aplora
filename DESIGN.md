# Chainlake App — Design System Summary

> Practical entry point for agents and contributors. The **normative spec**
> is `docs/design/DESIGN.md` (tokens, component rules, §9 self-check
> checklist, Appendix A exemptions, decision log). This file summarizes it so
> general work can proceed without re-reading the full spec; on any conflict,
> `docs/design/DESIGN.md` wins.

## 1. Foundations

- **Single token system**: `src/styles/themes/chainlake.css` (light + dark
  dual tokens, class dark mode). No second token system.
- **Typography**: Inter variable (self-hosted) for UI, IBM Plex Mono for
  code/SQL/hashes. Default body `text-body` (13px/20px); `text-sm` (14px)
  for agent replies, inputs, controls; `text-xs` (12px) for menus/options/
  tooltips; `text-dense` (11px) for badges and dense meta only. No `text-[Npx]`.
- **Spacing**: `--spacing: 0.25rem` base; `gap-2 / p-4 / px-2.5` idioms.
- **Radius**: containers `rounded-lg`, menu rows `rounded-sm` (one step smaller
  inside); `rounded-2xl` only for empty/marketing illustration zones.
- **Shadow**: `xs` (button/input), `md` (popover, floating cards), `lg`
  (dialog/sheet/dropdown-subcontent only). Content/AI cards are borderless
  floating white cards separated by shadow (opencode parity, D16)
- **Borders**: `border-border` 1px; in-popover hairlines `bg-border/60`.
- **Brand color**: `--primary` is for chart highlights and tint backgrounds,
  never body text. `--primary-strong` carries links, brand icons, focus rings,
  2px indicators. Danger: `--destructive` text/outline,
  `--destructive-solid` filled danger buttons only.

## 2. Themes & breakpoints

- Light-first, dark fully supported; every UI change is verified in both.
- `≥1024` desktop (rail expanded + inline Tier2), `768–1023` tablet (icon rail
  + overlay Tier2), `<768` phone (bottom nav). Assistant drawer pushes at
  `≥1280px`, overlays below.

## 3. Shell

Headerless: PrimaryRail (Tier1: brand + search + collapse, grouped nav,
Ask AI, bottom account button) + AppSidebar (Tier2) + floating content
card + right AI drawer card, 8px gutters and inter-card seam (opencode
grid, D16). Account popup opens **upward** and uses
Parent → Submenu → Selection for workspace / theme / language /
notifications; settings/billing navigate; sign-out is a direct action.

## 4. Components

Reuse `src/components/ui/*` (Base UI wrappers) and shared layout/feedback
components. One primary CTA per page (`Button variant="default"`, monochrome).
Forms via TanStack Form + Zod + `useAppForm`. Tables via TanStack Table with
loading skeleton / empty (with guiding action) / error (with retry) states.
Deletes only via shared `ConfirmDeleteDialog` (L1 single-click / L2 named
resource + `requireText` / L3 typed confirmation). Icons only from
`src/components/icons.tsx` (assistant-ui forks excepted, see DESIGN §2.4).

## 5. States & copy

Every data region ships loading / empty / error / no-permission states.
Errors say what happened + what to do, with technical detail folded away —
never raw stacks. All user text via i18n (`en` + `zh`, `{{var}}` only).

## 6. Quality gates (every UI change)

1. Read the relevant `docs/design/DESIGN.md` section first.
2. Zero new UI deps, zero new CSS vars, zero hardcoded colors/spacing without
   a written, confirmed reason.
3. `npm run lint:tokens` — counts must not grow vs
   `docs/design/token-baseline.json`.
4. Screenshot self-check at 1280/768/390 in light + dark (≤3 iterations).
5. `npm run build && npm run lint` (+ `typecheck`, unit tests for behavior).
6. Copy in `en` + `zh`; destructive flows use `ConfirmDeleteDialog`.
