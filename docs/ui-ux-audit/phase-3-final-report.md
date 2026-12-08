# Phase 3 final report — UI/UX quality system stabilization

Branch: `feat/ui-ux-system-upgrade` (Phase 2 commit `437336de` preserved).
Date: 2026-11-18. No redesign, no new frameworks, no app refactoring —
only the gaps listed below were closed. Zero `src/` runtime changes except
none (Phase 3 touches e2e, docs, harness, and config only).

## 1. Executive summary

The UI quality system is now self-sustaining: Tavero runs authenticated
full + incremental scans with human triage that provably reopens; the route
manifest covers all 38 business pages; the two stale `/p/` spec groups are
migrated to the `/w/` IA and green; the permanent workflow is documented in
`UI-WORKFLOW.md`; Storybook builds and renders its 25 stories; all final
gates pass. No open P0–P2. One documented pre-existing failure class remains
(retired-route specs are now fixed; nothing else outstanding).

## 2. Changes made (Phase 3)

- **Task A**: all 11 accepted Tavero findings re-verified against current
  code — every exception still valid and narrowly scoped (org-avatar runtime
  hue, echarts canvas hex, 440/450 Inter tuning, sonner/xyflow internals,
  computed input ring, intentional inline buttons/cards, code-literal
  inventory). Reopen behavior proven: adding 8 detail routes grew 3 findings
  and Tavero surfaced them as `reopened`; boundaries updated
  (places 14→15, 8→9, 7→8) with dated reasons.
- **Task B**: `routes.json` 30 → 38 routes (added 7 detail routes +
  `data-prep/new` + `connected-accounts/callback`). Verified against the
  router: every business page covered, redirects intentionally excluded.
- **Task C**: `dialog-screenshots.spec.ts` migrated `/p/.../sql-editor` →
  Data Sources gallery entry (browse/search/configure preserved, 7/7 green);
  `screenshots.spec.ts` metadata-panel rewritten for the catalog explorer
  tree + file detail (the Quick-view/DDL surface is retired with the SQL
  editor — documented in the spec header). Per-project connection badges
  dropped (project layer removed; only Org-shared badge exists now).
- **Task D**: measured full scan 6m03s (114 pages) vs targeted 28s (~13×);
  plant→detect→resolve loop proven on a live violation; stale-route
  carry-over semantics documented.
- **Task E**: `UI-WORKFLOW.md` (before/during/after + audit guide +
  new-route checklist, links only, no duplicated rules); one-line pointer in
  `AGENTS.md`; Tavero row in `UI-QUALITY.md` corrected to the 127.0.0.1
  origin (see §9).
- **Task F**: Storybook rebuilt green; 25 stories render-verified light/dark
  with zero page errors; boundary documented (runtime-bound components stay
  on Playwright + Tavero; dead `OrgSwitcher`/`NavMain` get no stories).

## 3. Tavero accepted-findings review

| Finding | Verdict |
|---|---|
| icon-button variants (10) | Retain — shared Button sizes + documented one-offs |
| text-button variants (15) | Retain — Button system + documented exceptions; new 15th is destructive-outline Button |
| card variants (9) | Retain — state variance, L3 tint, skeleton/placeholder family (+DashboardGridSkeleton) |
| inline `<button>` (10) | Retain — skip link, aui fork, labelled icons, dropzone, role=button card, scrim, segmented tabs |
| inline cards (8) | Retain — composer variance, empty-state/placeholder/skeleton family |
| `#ffffff` echarts, org-avatar hues ×2 | Retain — Appendix A2/A3 exemptions, verified in code |
| 440/450 weights | Retain — D6 tuning, documented in styles.css |
| off-scale shadows | Retain — third-party internals, no source literal |
| code-literal inventory | Retain — 0 rendered, covered by lint:tokens ratchet |

Reopen proven twice: detail-route expansion (3 findings) and a planted
`bg-[#ff0000]` violation (detected +2, resolved −2 after revert).

## 4. Route coverage

38 manifest routes vs router: all `/w/:orgId/*` pages (agent, chats,
data-sources, catalog, data-prep, data-prep/new, notebooks, notebooks/:id,
knowledge, knowledge/:fileId, models, models/new, models/canvas,
models/:modelId, dashboards, dashboards/:id, data-apps, data-apps/:id,
charts/:chartId, general, team, logs, billing, security, sso, ai-settings,
audit, audit-log-drains, documents), `/organizations[/new]`,
`/account/{me,security,audit,connected-accounts/callback}`,
`/notifications`, `/`. Redirects (overview, sql-editor, explorer,
settings/*, usage/*, tokens) excluded by design. Maintenance rule lives in
`UI-WORKFLOW.md` ("Adding a new business-facing route").

## 5. Legacy Playwright migration

- `dialog-screenshots`: entry `/p/e2e-proj-1/sql-editor` →
  `/w/e2e-org/data-sources` gallery; order configure→browse→search
  (auto-advance), all 3 views + both themes captured; 7/7 green.
- `screenshots` metadata-panel: retired explorer surface replaced by catalog
  tree + file-detail captures on current IA; obsolete Quick-view/DDL/sidebar
  assertions identified as unsupported (surface deleted with SQL editor).
- `p0-core` catalog mock extended with `/api/catalog/tree` (unified-tree
  API drift, test-only). p0 6/6 on 1280/768/390.

## 6. Incremental vs full audit

| Mode | Time | Use |
|---|---|---|
| Targeted (`--routes R --rules r`) | ~28s | After editing a page; proves fix via `diff` |
| Full (38 routes × 3 vp + dark) | ~6m | Pre-merge, multi-page changes |
| Targeted Playwright | seconds–min | Touched flows, keyboard/focus (invisible to Tavero) |
| Full Playwright | ~15 min | Pre-merge |

Partial rescans carry over untouched routes as "stale" — a full scan is
required to confirm global resolution. Two origins must not be mixed:
Tavero needs the gateway-env dev on **127.0.0.1** (its preflight fails on
`localhost` where ::1 wins, which once made it spawn a second dev server
and scan the wrong app — caught by screenshot inspection); Playwright
needs the plain dev on `localhost:5173` (specs mock the gateway per test).

## 7. Storybook status

10.6.7, 6 files / 25 stories, `npm run build-storybook` green,
light/dark render-verified (zero page errors), i18n-guard clean (all copy
via real `t()` keys). In Storybook: dropdown/submenu, dialog + delete
L1/L2/L3, button, tabs, badges, data table states. Deliberately out:
account menu, AI composer, charts (runtime-bound → Playwright + Tavero).

## 8. Final test results (executed)

- `tsc --noEmit`: clean. `npm run lint`: 0 errors. `lint:tokens`: 0/0/0.
  `test:unit`: 306/306. `npm run build` ✅. `build-storybook` ✅.
- Playwright: `p0-core` 6/6 × 3 viewports; `shell-smoke` 3/3;
  `account-popup` 2/2 (+1 phone skip by design); `axe-core` + account suites
  green (9 passed, 1 skip); migrated `dialog-screenshots` 7/7 +
  `screenshots` 3/3 (combined run 10/10).
- Tavero: full scan 0 actionable (5 zero-delta infos); incremental
  plant/detect/resolve proven.
- Screenshots inspected: audit popup set (20), dialog set (6),
  catalog set (2), Storybook set (12), shell goldens refreshed.

## 9. Known limitations / tech debt

1. Dev-server flavor split (Tavero gateway-env vs Playwright plain) — documented
   in `UI-WORKFLOW.md` + harness README; a single profile would need gateway
   URL injection per test run.
2. `localhost` vs `127.0.0.1` dual-stack pitfall (see §6) — worked around,
   not fixed system-wide (WSL hosts file is auto-generated).
3. Tablet/phone resize-at-runtime (desktop→narrow without reload) can leave
   the catalog overlay open; entry-state fixed, live-resize restore not
   implemented (Tier2 has it; catalog panel does not).
4. Stub-backed scans render empty/error states for unmocked endpoints —
   chrome and patterns are audited, not data density.

## 10–11. Workflows

Permanent: `UI-WORKFLOW.md`. Pre-merge: full gates table therein
(types, lint, tokens, unit, targeted + full Playwright, targeted + full
Tavero, both builds). New route: manifest + 3 viewports × 2 themes +
Playwright + Tavero + pattern review.
