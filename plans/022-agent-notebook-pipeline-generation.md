# Plan 022: AI Agent natively generates notebook-form pipelines

> **Executor instructions**: Execute in batch order (Batch 1 → 2 → 3 → 4 → 6).
> Batch 5 is DEFERRED by maintainer decision (2026-11-13) — do not implement.
> Each batch is independently shippable and verifiable; do not start the next
> batch until the current one's Done criteria pass. Gateway batches change only
> `chainlake-gateway` Agent code/tests (tools call handlers/services, never
> storage directly). Console batch changes only `chainlake-console` SPA code
> (no server routes, no secrets). If anything in "Global STOP conditions"
> occurs, stop and report. When done, update the status row in `plans/README.md`.
>
> **Drift check (run first, per batch)**: compare the "Current state" excerpts
> below against the files cited; on mismatch, treat as STOP.
>
> **North star (reference UX, not to be copied)**: Databricks Jobs & Pipelines
> center + MotherDuck Notebooks/Dives coexistence. We implement only the
> capability loop — Agent generates notebook → preview-verified → published as
> dataset pipeline — in notebook/SQL form. No visual canvas is introduced.

## Status

- **Priority**: P0 (Batches 1–2), P1 (Batches 3–4, 6)
- **Effort**: M overall (S per batch)
- **Risk**: HIGH — Batch 2 touches workspace-wide publish path (additive only,
  gated by preview)
- **Depends on**: Plans 004 (agent data-prep tools), 015 (notebook container),
  020/021 noted per batch below
- **Category**: direction
- **Planned at**: Gateway + Console `main`, 2026-11-13
- **Maintainer decisions (2026-11-13)**: (1) Batch 2 lineage degradation
  ACCEPTED — if Plan 021 is unmerged, link `datasetId` only, keep console
  localStorage lineage; (2) Batch 5 DEFERRED to a later round;
  (3) plan file `plans/022-agent-notebook-pipeline-generation.md` OK

## Why this matters

The Agent can profile sources, preview SQL, edit existing notebooks
(`write_notebook`), and publish raw SQL — but it cannot mint a notebook and
cannot publish a notebook as a unit. Closing those two gaps turns the Agent
from "chat + edit" into "generates a complete, verified, publishable
notebook pipeline", referencing Duckle's proven headless loop
(catalog → fenced generation → compile gate → preview run → publish →
receipts) without Duckle's canvas.

## Current state (verified 2026-11-13, read-only survey)

- Console notebook model (`chainlake-console/src/features/notebooks/api/types.ts:12-30`):
  `Notebook { id, title, description, cells: NotebookCell[], sources:
  DataPrepSourceRef[], datasetId | null }`,
  `NotebookCell { id, kind: 'markdown'|'sql'|'validation'|'output', content }`.
  No ipynb anywhere.
- Publish today (`notebook-publish-dialog.tsx:43-49,105-137`,
  `notebook-compile.ts:36-46`): non-empty `sql` cells joined with `';\n'`
  (`validation`/`output` excluded) → `publishDataset({sources, sql})` →
  `PATCH /api/notebooks/:id {datasetId}` (`notebook-page.tsx:562-576`) +
  display-only lineage in localStorage (`notebook-lineage.ts`).
- Gateway agent tools (`chainlake-gateway/src/agents/tools.ts`):
  data-prep `list_workspace_datasets, list_data_prep_sources,
  profile_data_source, preview_data_transform, publish_data_transform,
  request_dataset_purge` (`:3225-3245`); notebook (Plan 022 survey: "Plan 022"
  there refers to agent plans) `list_notebooks, read_notebook, write_notebook`
  (`:666-674,3229-3243`) — `write_notebook` takes `notebookId + ops[≤50]`,
  "does NOT execute or publish". No `create_notebook`, no
  `publish_notebook`, no execute-in-place.
- Gateway validation: `parseCells` (≤200 cells, 400KB JSON, strict kind/id)
  in `chainlake-gateway/src/api/notebooks.ts:14-79`. Console has no validator.
- DataPrep refs (`chainlake-console/src/features/data-prep/api/types.ts:1-10`):
  `{id, kind:'upload', fileId} | {id, kind:'dataset_version', ...}` — never
  bucket/key/credential. This invariant must hold for all new tools.
- Plan 021 (gateway notebook lineage persistence): if merged, Batch 2 writes
  cell hashes server-side; else degraded path (§Batch 2 step 3).

## Batch 1 — `create_notebook` tool [gateway, P0]

1. Add `create_notebook {title, description?, sources?, cells?}` in
   `src/agents/tools.ts` following the `createTool(env,ctx,observer,name,desc,
   schema,audit,category)` convention. Sources reuse the `parseSources`
   contract; cells default to `[]` and pass through existing `parseCells`.
   Reject storage keys in sources.
2. Register description + category alongside the data-prep block
   (`tools.ts:3225-3245` area); budget `substantive` (it is a persistent
   write); audit records title + sources summary (no full SQL in audit).
3. Tests in `src/agents/tools.test.ts`: mint OK; bad kind / over-limit
   rejected; storage-key source rejected.
4. Verify: gateway unit suite green for the touched files.

**Done**: Agent mints an empty notebook visible via `GET /api/notebooks/:id`;
console 5s poll (`notebook-page.tsx:76-82`) shows it live with no console change.

## Batch 2 — `publish_notebook({notebookId})` + preview gate [gateway, P0]

1. Add `publish_notebook {notebookId, name?, mode?}` implementing server-side
   the EXACT semantics of console `compileNotebook` + publish dialog
   (document the contract in the tool description — dual implementation, one
   contract, mirroring Duckle's compile-is-validation-that-cannot-be-routed-around):
   - compile: non-empty `kind==='sql'` cells only, joined `';\n'`;
     `validation`/`markdown`/`output` never published;
   - preview gate: dry-run the compiled SQL via the existing preview handler;
     any failure → refuse with structured error (cell id + engine message),
     **zero versions written**;
   - publish via the existing publish handler with a server-generated
     `Idempotency-Key`; then link back `PATCH notebook {datasetId}`.
2. Budget `substantive`; audit records notebookId + dataset + row counts.
3. Lineage: if Plan 021 merged → persist cell hashes + compiled-SQL digest
   server-side; else degraded path (datasetId link only, console localStorage
   unchanged) with a code comment referencing this plan.
4. Tests: dirty SQL blocked with zero side effects; happy path publishes and
   links; repeated call with same idempotency key yields no duplicate version.

**Done**: mock-agent "generate → publish" end-to-end succeeds; intentionally
broken SQL produces no version.
**Depends on**: Batch 1; Plan 021 optional (degraded path accepted).

## Batch 3 — Generation protocol: schema-card grounding + fenced cells + retry loop [gateway profiles, P1]

1. Append a data-prep generation instruction block (prompts/profiles, no
   execution code): `list_data_prep_sources → profile (build schema card:
   columns + types + samples, cap ~60 cols) → emit fenced SQL/cell JSON →
   preview → publish_notebook`; refs-only secret rule stated explicitly.
2. Retry rule: preview errors return cell id + native engine error; agent may
   fix and retry up to N times, then stops and asks the user for a business
   judgment (e.g. "what does this dirty value mean") — no guessing.
3. One-sentence placeholder for a future `python` cell kind (row-wise /
   whole-table / streaming), no implementation.
4. Tests: mock-LLM fixture covering
   create → write → preview-fail → fix → publish-succeed (follow
   `evals/mock-llm.md` + existing `E2E_MOCK_LLM` scenario style).

**Done**: fixture green; no other tool/budget behavior changed.
**Depends on**: Batch 2.

## Batch 4 — Console validator + publish-dialog provenance [console, P1]

1. Add pure `validateNotebookForPublish` in
   `src/features/notebooks/lib/` (SQL non-empty, kind whitelist, limits
   mirroring Gateway `parseCells`) + colocated unit test; call it in
   `notebook-publish-dialog.tsx` before any request.
2. Publish dialog shows one read-only provenance line (origin agent/manual,
   preview rows, cell-hash short) sourced from Batch 2's persisted fields;
   hidden when absent (defensive).
3. i18n: all new copy in `en.json` + `zh.json` via `useTranslation` with
   `{{var}}`; keep `i18n-guard` green.
4. Design gate: read `docs/design/DESIGN.md` §9 first (it is a UI change);
   `npm run lint:tokens` must show zero growth vs `token-baseline.json`.
5. Verify: `npm run lint`, `npm run typecheck`, `npm run test:unit`,
   `npm run build`.

**Done**: malformed notebook blocked in-dialog with no request sent; manual
publish flow unchanged (regression).
**Depends on**: Batch 2's contract (can start in parallel against the
contract stated here).

## Batch 5 — DEFERRED

Dive-style single-chart generation (MotherDuck Dives analogue). Deferred by
maintainer to a later round. Do not implement in this plan.

## Batch 6 — E2E, evals, docs [console + gateway, P1]

1. `e2e/fixtures/`: new `E2E_MOCK_LLM` scenario
   (create → write → broken-SQL-blocked → fix → publish OK), no real LLM, no
   business data; run the P0 spec segment + `evals/check-grounding.py`.
2. Update `docs/quality/feature-inventory.md` (+`.yaml`): register
   `create_notebook` / `publish_notebook`; unknowns stay "待确认".
3. Baselines in `docs/quality/baselines.md` only raised, never lowered.
4. Full gates: console `npm run build && npm run lint`; gateway unit suite.

**Done**: all gates green; `plans/README.md` 022 row marked DONE per batch.

## Global STOP conditions (any batch — stop and report)

- Console asked to add server routes / Workers / secrets.
- Publish path gains a skippable check, duplicate versions, or
  tenant-isolation-matrix changes.
- Tests use a real LLM or real business data.
- Any other tool/budget behavior changes; any baseline lowered.
- `sources` contract deviates from `DataPrepSourceRef` (refs only).

## Commands reference

| Purpose | Console | Gateway |
|---|---|---|
| Unit | `npm run test:unit` | gateway unit suite (same runner as `src/agents/tools.test.ts`) |
| Types | `npm run typecheck` | — |
| Lint | `npm run lint` (+ `lint:tokens` for UI) | repo lint |
| Build | `npm run build` | — |
| E2E | `npx playwright test e2e/p0-core.spec.ts` | `evals/check-grounding.py` |
