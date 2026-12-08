# Plan 015: Notebook multi-cell model on top of existing data-prep execution

> **Executor instructions**: Follow this plan step by step. This plan changes
> only `chainlake-console`. Do not add server routes or secrets. Execution
> must reuse the Gateway browser client only. If anything in "STOP conditions"
> occurs, stop and report. When done, update the status row in `plans/README.md`.
>
> **Drift check (run first)**: `git -C ~/repos/chainlake-console diff --stat 938a7862..HEAD -- src/features/data-prep src/features/sql-editor src/locales`
> On mismatch with "Current state" excerpts, treat as STOP.

## Status

- **Priority**: P1
- **Effort**: L
- **Risk**: HIGH — new execution mental model; must stay visibly draft-vs-published
- **Depends on**: 014 (Catalog standalone)
- **Category**: direction
- **Planned at**: Console `938a7862`, 2026-11-12

## Why this matters

`data-prep-workspace.tsx` is a single `sources + SQL textarea → preview →
publish` flow — effectively a one-cell notebook. The DataBuddy/MotherDuck
pattern is `Notebook = doc + pipeline`: markdown cells for design/notes, SQL
cells executed in order sharing one session, inline results per cell, `Run
all` compiling to one publishable transform. Agent-generated ETL ("with
comments, full notebook") needs this container before skill-based codegen
(016) is useful.

## Current state

- `src/features/data-prep/components/data-prep-workspace.tsx:342-358`:
  single `<textarea id="data-prep-sql">`, `runPreview` calls
  `previewTransform(sources, sql)` (`api/service.ts:75`), `runPublish` calls
  `publishDataset({sources, sql})` (`api/service.ts:84-90`). Preview-before-
  publish gate: `canPublish = previewFresh && ...` (`workspace.tsx:152-156`).
- `src/features/sql-editor/components/sql-editor.tsx:191-206` is the reusable
  editor (`value/onChange/onRun`); `sql-editor-workspace.tsx:510-` shows the
  tab + streaming results pattern (`ResultsTable`, per-tab `connectionId`).
- `src/features/data-prep/api/types.ts:8-11` — `DataPrepSourceRef`
  (`upload/fileId/sheet` or `dataset_version` ids). Browser never sends
  storage keys.
- Constraints: Gateway owns execution (AGENTS.md runtime architecture);
  V1 stays synchronous bounded transforms (plans README §Decisions: no queue/
  Spark/Argo in v1). So "Run all" in this plan = sequential
  `previewTransform` calls per SQL cell sharing the same `sources`, NOT a new
  session API. True session-scoped `notebook run` endpoint is deferred to a
  Gateway plan.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Build | `npm run build` | Exit 0 |
| Lint | `npm run lint` | Changed files clean |
| Types | `npm run typecheck` | Parity with main, zero new |
| Unit | `npm run test:unit` | All pass |
| Tokens | `npm run lint:tokens` | No growth |

## Scope

**In scope**:
- `src/features/data-prep/` — new `notebook/` subdir: `types.ts`
  (`NotebookCell = markdown | sql`), `notebook-compile.ts` (cells → ordered
  SQL + cell hashes), `NotebookEditor.tsx`, `NotebookCell.tsx`,
  `useNotebookRun.ts` (sequential preview runner)
- Refactor `data-prep-workspace.tsx` to render the notebook in place of the
  single textarea (keep source picker + publish panel unchanged)
- `src/locales/en.json`, `zh.json` (`dataPrep.notebook.*`)
- Tests + `e2e/data-prep-notebook.spec.ts` (mocked)

**Out of scope**:
- New Gateway endpoints; session-scoped execution; scheduling/cron
- New UI libs/tokens; changing publish/purge semantics (002/005 contracts)
- `DESIGN.md` edits

## Git workflow

- Branch: `feature/console-015-notebook`
- Commits per step; do NOT push/merge.

## Steps

### Step 0: Mockup gate

Per `reference-workflow.md`: analysis + single-file HTML mockup
(MotherDuck-style: cell list, per-cell Run, Run-all bar with per-cell timing,
inline results, markdown rendering) in `docs/design/reference/`. Confirm
with maintainer before React. STOP if unconfirmed.

**Verify**: recorded approval; no code yet.

### Step 1: Notebook model + compiler (no UI)

Create `src/features/data-prep/notebook/types.ts`:
`{id, kind:'markdown'|'sql', sql?, text?, connectionId?}` plus
`notebook-compile.ts`: `compileNotebook(cells) → {orderedSql: string[],
cellHashes: string[]}` (concatenate non-empty SQL cells with `;\n`,
record sha per cell for lineage). Unit-test only.

**Verify**: `npm run test:unit -- notebook-compile` green (empty cells
skipped, order preserved, hashes stable).

### Step 2: Notebook editor UI (local state, no execution change)

Build `NotebookEditor` reusing `SqlEditor` per SQL cell + Markdown render
(existing `ai-markdown` path) + add/delete/move cell buttons (`ui/button`,
`icons.tsx` only). State persists to `localStorage` like explorer tabs
(`useExplorerStore` pattern). Publish still sends the OLD single `sql`
until Step 3 flips it.

**Verify**: `npm run build` exit 0; manual render shows cells; no execution
regression (`e2e/data-prep.spec.ts` still green mocked).

### Step 3: Sequential run + publish wiring

`useNotebookRun`: `runCell(i)` → single `previewTransform(sources, cell.sql)`;
`runAll()` → loop cells in order, stop on first error, surface per-cell
`elapsed/rows/error` inline (MotherDuck "Running statements" pattern).
`runPublish` compiles `orderedSql.join(';\n')` and calls existing
`publishDataset({sources, sql: compiled})`; keep `previewFresh` gate but
computed over ALL sql cells (`previewedKey = sourcesKey + cellHashes`).
Keep `Idempotency-Key` behavior from `service.ts`.

**Verify**: mocked e2e — run-all executes N preview calls in order, failure
stops the chain, publish sends compiled SQL; `npm run test:unit` green.

### Step 4: i18n, gates, screenshots

All strings via `t('dataPrep.notebook.*')`; four states per cell
(loading/empty/error/ready) with retry; dangerous publish unchanged
(existing buttons, no new destructive flow). Screenshot check
1280/768/390 × light/dark vs mockup, ≤3 iterations.

**Verify**: full gates pass; `i18n-guard` green; screenshots attached or
marked manual with exact steps.

## Test plan

- `notebook-compile.test.ts`: ordering, empty-skip, hash stability, source
  alias preservation (`upload_1`, `dataset_1_current` untouched).
- `useNotebookRun.test.ts` (mocked service): single-cell success/error,
  run-all order + stop-on-error, preview-fresh gating.
- `e2e/data-prep-notebook.spec.ts` (mocked Gateway): add markdown+2 SQL
  cells → run all → inline results → publish sends compiled SQL.
- Regression: existing `e2e/data-prep.spec.ts` green.

## Done criteria

- [ ] Notebook renders markdown+SQL cells; per-cell and run-all work via
  existing `previewTransform` only (no new endpoint).
- [ ] Publish sends compiled ordered SQL; preview-before-publish enforced.
- [ ] Draft (notebook) vs published (dataset version) copy is explicit.
- [ ] i18n + tokens + build/lint/unit gates pass.
- [ ] Scope respected (`git status` clean outside scope).

## STOP conditions

- Requires a true session/temp-table Gateway API to be useful — stop and
  file it as the Gateway follow-up; do NOT add console-side SQL stitching
  beyond `;` concatenation.
- Transforms exceed the synchronous bounded-upload budget (plans README v1
  limit) — stop, report, do not build a queue.
- Mockup unconfirmed or `ui/*` insufficient — stop, request decision.

## Maintenance notes

- The compiler output (`cellHashes`) is the lineage hook for 018
  (version detail should show which notebook+cells produced it).
- When the Gateway ships `POST /api/notebooks/:id/runs`, replace
  `useNotebookRun`'s loop with that call; the cell model stays.

## Execution review — 2026-11-12 (console `d4802cbe`)

- Mockup + analysis in `docs/design/reference/notebook-{analysis.md,mockup.html}`.
- Gates: build exit 0, lint exit 0, tsc clean, tokens unchanged,
  `node:test` notebook 5/5 + i18n 4/4 green.
- `e2e/data-prep.spec.ts` updated to the notebook flow (run-all gates
  publish, compiled SQL published) — 4/4 on chromium-1280; `p0-core` 5/5
  green. Screenshot at 1280 (light) verified vs mockup.
- No new endpoint, no `publishBody` change; depcruise infos unchanged (no
  cross-feature imports added — notebook uses local textarea + direct
  `react-markdown`).
