# Plan 010: Console surfacing for web ingestion (display-only v1)

> **Executor instructions**: This plan changes only `chainlake-console`.
> Display-only: no new data path, no new visual pattern — reuse Knowledge
> table, badge, drawer, and Data Prep routes. Read the design workflow
> before UI work; no UI library or CSS tokens (mockup round only if a new
> pattern emerges, which this plan avoids by construction).
>
> **Drift check**: `git -C ~/repos/chainlake-console diff --stat f211e398..HEAD -- src/features/knowledge src/features/data-prep src/locales src/config e2e`

## Status

- **Priority**: P2
- **Effort**: S
- **Risk**: LOW — display of existing fields + deep links.
- **Execution status**: DONE — reviewed in an isolated Console worktree; merge
  deferred to the final batch merge with Plan 011.
  Implemented in `/tmp/opencode/chainlake-console-010`, branch
  `feature/console-web-surfacing-010`, commit `6eb96397`, based on Console
  `main` `f211e398`.
- **Depends on**: Plans 008 and 009
- **Category**: direction
- **Planned at**: Console `f211e398`, Gateway `928ddd5`, 2026-11-05

## Why this matters

Agent-driven ingestion is invisible unless the UI shows where web content
landed. v1 keeps this to attribution display plus the deep links that
already exist — the Agent remains the actor for fetch/refresh/publish.

## Current state and conventions

- Knowledge list/detail already render `source`, owner, status, sheets
  (`knowledge-page.tsx`, `knowledge-file-page.tsx`, `knowledge-drawer.tsx`).
- Plan 007 added the `prepareInDataPrep` link pattern in
  `knowledge-table.tsx` — reuse it for the web-source variant.
- Data Prep workspace already preselects via `?dataset=` and `?fileId=`
  (Plans 005/007); tables staged from the web appear as ordinary table
  uploads, so no picker changes are needed.
- Agent chat already renders tool results through the trace panels; new
  tools appear with zero Console changes.
- Copy via i18n (`en`+`zh`); `ConfirmDeleteDialog` tiers; token ratchet;
  DESIGN §9 checklist.

## Contract

- Knowledge rows with `source === 'web_ingest'` show an origin badge/link
  (domain text, links to the file detail) using the Plan 007 link pattern.
- File detail/drawer shows origin URL + fetched time when present
  (reuses existing detail rows; no new components).
- Agent chat needs no changes (tool results already render).
- Refresh/publish stay Agent-driven; the UI only deep-links to Data Prep
  (`/data-prep/new?fileId=…`) for staged tables.
- If no web rows exist, nothing renders — no empty-state copy added.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Agent tests | `node --experimental-strip-types --test <new test>` if a pure helper is added; else `npm run test:unit` | Pass |
| Full gates | `npm run build && npm run lint && npm run test:unit && npm run lint:tokens` | All exit 0; token counts unchanged |
| Types | `npx tsc --noEmit` | Same pre-existing error set as `main`; zero new |

## Scope

**In scope**:
- `src/features/knowledge/` display of `origin_url`/`source` (list badge + detail row)
- `src/locales/en.json`, `zh.json` (badge/label keys only)
- Focused e2e: web-sourced row shows origin and links onward

**Out of scope**:
- Refresh/publish buttons in Console (Agent-driven in v1)
- Data Prep picker changes (staged tables are ordinary uploads)
- New components, tokens, UI libraries, DESIGN.md changes
- Gateway/Connector changes

## Steps

### Step 1: Origin badge + link on Knowledge rows

Show for `source === 'web_ingest'` only. Reuse the Plan 007 link shape.

**Verify**: unit/e2e render tests; non-web rows unchanged.

### Step 2: Detail/drawer attribution row

Show origin URL + fetched time when present, reusing existing rows.

**Verify**: e2e detail render with/without origin data.

### Step 3: Locales + gates

en+zh keys; full gate run; 1280/768/390 e2e; DESIGN §9 self-check
(1 iteration; dark-mode对照 may be recorded manual).

**Verify**: all Commands pass; screenshots attached or marked manual.

## Test plan

- Web row shows origin badge/link; non-web rows byte-identical.
- Detail shows attribution; missing origin renders nothing (no empty row).
- Link targets the correct file/detail route.
- Locale parity; token ratchet clean.

## Done criteria

- [x] Web-sourced files are attributable in list and detail.
- [x] No new data path, component, token, or UI library.
- [x] All gates pass; screenshots attached or marked manual.
- [x] No files outside Scope are modified.

## Execution review — 2026-11-05

Implemented in `/tmp/opencode/chainlake-console-010` (commit `6eb96397`).

- Origin data comes from `GET /api/web/sources` joined client-side by
  `fileId` (`web-source.ts` + `webSourcesQueryOptions`, 404-tolerant).
  List shows a domain badge; detail/drawer shows Source URL (external link)
  + Fetched at; non-web rows byte-identical.
- Helper unit tests: 4 passed (explicit `node --test` run).
- `npm run build` / `lint` (no findings in changed files) /
  `test:unit` 150 passed / `lint:tokens` unchanged / `tsc` error set
  identical to `main` (15 pre-existing, zero new).
- `e2e/knowledge-web-source.spec.ts`: 3/3 on 1280/768/390, incl. the
  404-degradation path (falls back to a generic "Web" badge).
  1280-light screenshot self-checked; 390 covered by e2e; dark-mode对照
  recorded as manual per DESIGN §7.
- No STOP condition hit; no Gateway shape change needed.

## STOP conditions

- Attribution needs a Gateway shape change — stop; that belongs in Plan 009.
- Anything beyond display is requested — stop and re-scope as a new plan.

## Maintenance notes

If Agent-driven refresh/publish buttons are later wanted in the Console,
they must call explicit Gateway REST endpoints (which do not exist yet) —
never Agent tool internals.
