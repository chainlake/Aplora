# Plan 018: Publish gates + gold/metric binding + lineage to models/dashboards

> **Executor instructions**: Console-only closing plan for the Notebook
> program. Turns 015's notebook into a governed pipeline exit: validation
> gates, mandatory gold/metric binding, lineage display. No Gateway changes.
> STOP instead of improvising. Update `plans/README.md` when done.
>
> **Drift check**: `git -C ~/repos/chainlake-console diff --stat 938a7862..HEAD -- src/features/data-prep src/features/models src/features/dashboards src/locales`

## Status

- **Priority**: P2
- **Effort**: M
- **Risk**: MED — touches publish path copy + model/dashboard links
- **Depends on**: 015, 016
- **Category**: direction
- **Planned at**: Console `938a7862`, 2026-11-12

## Why this matters

DataBuddy closes the loop: trial runs + `sql-test-generator` + quality
checks before anything feeds BI; semantic layer (metric/dimension) binds to
physical gold tables; Catalog↔compute decoupled so Parquet can move engines.
Our `publishDataset` today has only `previewFresh` gating and an optional
name/description — a notebook could publish a gold table with no metric, no
checks, and dashboards would silently consume it.

## Current state

- Publish gate: `canPublish = previewFresh && ...` in
  `data-prep-workspace.tsx:152-156`; publish via `publishDataset()` with
  `Idempotency-Key` (`data-prep/api/service.ts:84-90`); post-publish
  invalidates `dataPrepKeys` + `modelKeys`.
- Models: `modelsQueryOptions`, `modelKeys`; dashboards consume datasets via
  existing metric-query path (`models/api/service.ts:143,293`).
- Quality gates (repo): test-first, `ConfirmDeleteDialog` tiers, i18n guard,
  token ratchet, baselines in `docs/quality/baselines.md` (never lower a gate
  to pass), E2E deterministic (no real LLM; SSE/UIMessage fixtures mirroring
  Gateway `E2E_MOCK_LLM`).

## Commands you will need

| Purpose | Command | Expected |
|---|---|---|
| Build | `npm run build` | Exit 0 |
| Lint | `npm run lint` | Clean |
| Types | `npm run typecheck` | Parity, zero new |
| Unit | `npm run test:unit` | All pass |
| Tokens | `npm run lint:tokens` | No growth |
| P0 E2E | `npx playwright test e2e/p0-core.spec.ts` | Green (mocked) |

## Scope

**In scope**:
- `src/features/data-prep/` — publish panel: checklist gate UI
  (`profile passed` + `all SQL cells previewed` + `gold target named` +
  `metric bound`), gold-cell → metric picker (existing models queries),
  `cellHashes` recorded alongside `versionNumber` in success copy
- `src/features/data-prep/components/data-prep-detail.tsx` — version row
  shows `notebook + cells` lineage chips + `metric` link + `Open in Catalog`
- `src/features/models`, `src/features/dashboards` — link-only affordances
  (`View dataset`, `View metric`) reusing existing route helpers
- Locales, tests, mocked e2e

**Out of scope**:
- Real quality-rule engine, scheduling, backfill/rerun (Gateway follow-ups)
- SLayer/Connector changes; new tokens/libs; `DESIGN.md` edits

## Steps

### Step 1: Publish checklist gate (no new API)

Extend `canPublish` to require: every SQL cell has a fresh successful
preview (reuse `previewedKey` per `cellHashes` from 015) + profile has run
at least once (reuse `profileSources`) + gold dataset name non-empty.
Render as a checklist with per-item status; keep existing button behavior
otherwise. No endpoint change.

**Verify**: unit tests for gate matrix (stale cell blocks publish, profile
missing blocks publish); existing publish test green.

### Step 2: Gold/metric binding (link-only)

Add optional `metricId` picker (from `modelsQueryOptions`) to the publish
panel; store it in the notebook draft (localStorage) and echo it in the
success copy (`Published vN from N cells · metric M`). Dashboards/models
read nothing new — this is a Console-recorded intent for the Gateway
follow-up. Validate: unknown metric id blocks publish (fail-closed).

**Verify**: component tests; `typecheck` parity.

### Step 3: Lineage display + e2e

Detail page: per-version chips `notebook:<hash>`, `cells:<n>`,
`metric:<name>` (when present), each linking to Catalog/Knowledge/Models.
Add `e2e/data-prep-gates.spec.ts` (mocked): publish blocked until
checklist complete; success shows lineage; metric link navigates.

**Verify**: `npx playwright test e2e/data-prep-gates.spec.ts` green;
screenshots 1280/768/390 × light/dark (≤3 rounds) or manual steps.

## Test plan

- Gate-matrix unit tests; metric-id validation test.
- Mocked e2e above; regression `p0-core.spec.ts` + `data-prep.spec.ts`.
- `i18n-guard` + token ratchet green.

## Done criteria (as-built 2026-11-12, all met)

- [x] No notebook publishes without fresh per-cell previews + profile +
  named gold target; metric binding recorded when chosen (browser-local).
- [x] Versions published from this browser display their producing
  notebook/cells/metric lineage with working links, labeled browser-local
  (Gateway persistence is the documented follow-up; older/foreign versions
  show no lineage section rather than a fake one).
- [x] Detail page links to Catalog (`?datasetId=`) and to the bound model;
  metric chips show the model name. Models/dashboards list pages are
  unchanged (no guessing links from baseTable strings).
- [x] All gates pass (`build`, `lint` exit 0, `tsc` clean, `test:unit`,
  `lint:tokens`, `i18n-guard`, `p0-core` + `data-prep` + new e2e green);
  scope respected.

## STOP conditions

- Requires Gateway to persist `cellHashes/metricId` — record as handoff,
  keep Console draft-only; do NOT smuggle new fields into `publishBody`.
- Checklist needs async orchestration (queue/schedule) — stop (v1 stays
  synchronous per plans README).
- Any gate would need weakening to pass — stop (baselines never lowered).

## Maintenance notes

- Gateway follow-up: persist `{notebookId, cellHashes[], metricId}` on
  version; enforce metric-bound gold before dashboard consumption.
- Reviewer: confirm fail-closed on unknown metric/connection ids, mirroring
  the saved-query stale-connection handling in
  `sql-editor-workspace.tsx:1046-1052`.
