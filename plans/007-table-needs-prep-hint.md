# Plan 007: Surface table "needs prep" hints and deep-link to Data Prep

> **Executor instructions**: This plan changes only `chainlake-console`.
> No Gateway/Connector changes, no migrations, no new status enum. Reuse
> existing badge/link patterns — no new visual pattern, so no mockup round.
>
> **Drift check**: `git -C ~/repos/chainlake-console diff --stat faf363a0..HEAD -- src/features/knowledge src/features/data-prep src/locales e2e`

## Status

- **Priority**: P2
- **Effort**: S
- **Risk**: LOW — additive UI hint + deep link; no data path changes.
- **Execution status**: DONE — reviewed in an isolated Console worktree; merge
  remains the maintainer's decision. Implemented in
  `/tmp/opencode/chainlake-console-007`, branch
  `feature/table-needs-prep-hint-007`, commit `f211e398`, based on Console
  `main` `faf363a0`.
- **Depends on**: Plans 004 and 005
- **Category**: correctness
- **Planned at**: Console `faf363a0`, Gateway `928ddd5`, 2026-11-05

## Why this matters (and what was deliberately rejected)

A proposal asked to physically cut table Rows materialization in the Gateway
(`documents.ts`), reroute all spreadsheets through Docling/RAG, and build a
parallel `publish_data_transform(steps: List[ETLStep])` engine with
auto-generated SLayer models. Verification rejected it:

- The RAG pipeline (`src/api/documents.ts`: `processDocumentIndex`,
  `indexParsedDocument`, `chunkMarkdown`, `embedDocumentChunks`) never sees
  spreadsheets — `DOCUMENT_MIMES = PDF|DOCX|PPTX|HTML` only. Cutting there is
  a no-op; the real materialization is upload-time `buildTableSheets`
  (`src/api/agent-files.ts:350`) into per-sheet parquet + `schema_json`.
- Cutting materialization breaks merged Plans 001–006: Explorer
  `__uploads__`, Agent `describe_file`/`query_file`, Plan 004
  `list_data_prep_sources` (Data Prep's own inputs), the Console Data Prep
  source picker, and their tests/e2e.
- Raw uploads are `(org_id, user_id)`-scoped — materializing the uploader's
  own file is not cross-user escalation. The genuine gap is surfacing *dirty*
  files, not removing the pipeline.
- The proposed `derived/{org_id}/` key violates Plan 002's injective safe
  workspace encoding (raw org ids contain illegal path characters);
  auto-generating SLayer models per publish bypasses model governance.
- Docling table→markdown quality, opt-in gating, and the 25 MiB sync budget
  are unproven for this path.

So this plan does the honest minimal version: badge the cases we can compute
from existing metadata, and link them into the Data Prep flow that already
exists. Generic-column / multi-header / merged-cell detection stays an
explicit follow-up — it needs a connector warnings contract that does not
exist today (`parse_table` returns columns/row_count/preview_rows only).

## Current state and conventions

- `src/api/agent-files.ts:350-388` (`buildTableSheets`, Gateway `main`):
  sheets carry `{name, columns, rowCount, previewRows, derivedKey}`;
  parse failure stores `schema_json: null` and empty sheets (never throws).
- Console `KnowledgeFileSummary.sheets` is `{name, table}[]` plus top-level
  `rowCount`/`status` — enough to detect *unreadable* (kind table, no
  sheets) and *empty* (`rowCount === 0`), but NOT generic column names
  (columns are only in detail/content payloads).
- Console Data Prep workspace already preselects via `?dataset=` (Plan 005);
  there is no `?fileId=` preselect for uploads yet.
- Badge precedent: `knowledge-table.tsx` `UseAsBadge`
  (`border-border rounded-md border px-2 py-0.5 text-xs`); link precedent:
  `text-primary underline underline-offset-2`.
- `test:unit` glob does not cover `src/features/knowledge/**` or
  `src/features/data-prep/**`; Plan 005 precedent is an explicit
  `node --experimental-strip-types --test <file>` run, recorded here.

## Proposed contract

`needsPrepHint(file: {kind, status, sheets, rowCount}): 'unreadable' | 'empty' | null`

- kind table + (status failed OR sheets empty) → `unreadable`
- kind table + sheets present + rowCount === 0 → `empty`
- everything else → null (no badge; specifically NO generic-column
  detection — would be a guess without column data at list level)

Badge copy points at Data Prep: link `WorkspaceRouteResolver.dataPrepNew`
with `?fileId=<fileId>`; the workspace checks that file on load (caller-owned
table upload, non-ephemeral, same as its existing source query) and otherwise
ignores the param. Sheet choice stays manual.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Helper tests | `node --experimental-strip-types --test src/features/knowledge/api/prep-hint.test.ts` | All pass |
| Full unit | `npm run test:unit` | Exit 0 (incl. i18n-guard) |
| Build/lint/tokens | `npm run build && npm run lint && npm run lint:tokens` | Exit 0; token counts unchanged |
| Types | `npx tsc --noEmit` | Same 15 pre-existing errors as `main`; zero new |

## Scope

**In scope**:
- `src/features/knowledge/api/prep-hint.ts` (new pure helper) + `prep-hint.test.ts`
- Knowledge table UI: badge + Data Prep link in table rows/empty-failed states
- `src/features/data-prep/components/data-prep-workspace.tsx`: `?fileId=`
  preselect (validated like existing sources; ignored when invalid)
- `src/locales/en.json`, `zh.json`
- Focused e2e: unreadable-table link → lands on `/data-prep/new?fileId=…`
  with the source checked

**Out of scope**:
- Any Gateway/Connector change, migration, or new status enum value
  (`Pending Prep` / `0 rows (Unprepared)` are NOT introduced — existing
  failed/empty states are reused, which is the whole point of this plan)
- Generic-column / multi-header / merged-cell detection
- Data Prep publish flow, model, or purge changes
- New components, tokens, or UI libraries

## Steps

### Step 1: Add the pure hint helper and its tests

Implement `needsPrepHint` per the contract above. Cover: unreadable
(failed, ready-but-no-sheets), empty (sheets but 0 rows), null cases
(documents/images, healthy tables, ephemeral rows are filtered upstream).

**Verify**: explicit `node --experimental-strip-types --test` run → green.

### Step 2: Badge + deep link in Knowledge table UI

Render the badge next to the existing usage badge on kind=table rows that
return non-null; the badge (or its adjacent link) routes to
`dataPrepNew + ?fileId=`. Reuse `UseAsBadge` styling and the link pattern.
All strings via i18n (`dataPrep.*` or `knowledge.*` — one namespace, en+zh).

**Verify**: `test:unit` green (i18n-guard covers key parity).

### Step 3: `?fileId=` preselect in the Data Prep workspace

Mirror the existing `?dataset=` effect: look up the file through the same
caller-scoped table-upload query the source list uses; check its box when
valid, ignore otherwise (never trust the param for authorization — the
Gateway re-validates ownership at profile/publish time anyway).

**Verify**: unit-covered where pure; e2e covers the wired path.

### Step 4: e2e and quality gates

New `e2e/knowledge-prep-hint.spec.ts` with mocked Gateway: a failed table
upload shows the badge/link; clicking lands on `/data-prep/new?fileId=…`
with that source checked; an invalid `fileId` is ignored without error.
Run 1280/768/390. Screenshot self-check per DESIGN §9 (badge-only change,
max 1 iteration; dark-mode对照 may be recorded as manual steps).

**Verify**: `npm run build && npm run lint && npm run test:unit && npm run lint:tokens`
→ all exit 0; `tsc` parity with `main`.

## Test plan

- Hint matrix: failed table, ready table without sheets, zero-row table,
  healthy table, document/image kinds, ephemerals.
- Invalid/foreign `fileId` param is ignored; never leaks another user's file
  (Gateway ownership checks remain the enforcement point).
- Locale parity en/zh; no hard-coded strings (i18n-guard).
- Responsive: badge wraps, no 390px page overflow.

## Done criteria

- [x] Knowledge table rows distinguish unreadable/empty tables with a Data
  Prep deep link; healthy tables are unchanged.
- [x] `?fileId=` preselects a valid caller-owned table source and ignores
  everything else.
- [x] No new status enum, migration, Gateway/Connector change, or UI primitive.
- [x] All gates in Commands pass; screenshots attached or marked manual.
- [x] No files outside Scope are modified.

## Execution review — 2026-11-05

Implemented in `/tmp/opencode/chainlake-console-007` (commit `f211e398`).
During implementation the helper test caught a real gap (a `failed` row
with a stale sheet entry must still flag), fixed before review.

Independent verification:

- `node --experimental-strip-types --test src/features/knowledge/api/prep-hint.test.ts` → 4 passed.
- `npm run test:unit` → 150 passed (incl. i18n-guard); `npm run lint` →
  no findings in changed files; `npm run lint:tokens` → baseline unchanged.
- `npx tsc --noEmit` → error set identical to `main` (15 pre-existing, zero
  new).
- `e2e/knowledge-prep-hint.spec.ts` (new) → 3/3 on chromium-1280/768/390:
  failed-table link → `/data-prep/new?fileId=…` with the source checked;
  empty flagged, healthy quiet; foreign `fileId` ignored without error.
- Visual self-check at 1280 light (failed row shows the link, healthy row
  unchanged); 768/390 covered by passing e2e; dark-mode对照 recorded as
  manual per DESIGN §7.
- `git diff --check` clean; 7 changed files, all inside Scope; worktree
  clean after commit. Original Console `main` unchanged; no merge or push.

## STOP conditions

- The badge needs list-level column data (i.e. a Gateway response shape
  change) — stop and re-scope instead of growing this plan.
- `?fileId=` cannot reuse the workspace's existing source validation —
  stop; do not invent a parallel auth path.
- Token ratchet grows or i18n-guard fails — fix within scope, never by
  loosening the guards.

## Maintenance notes

If connector parse ever emits per-sheet warnings, extend `needsPrepHint` to
consume them (the helper is the single decision point) rather than adding a
second badge system. Generic-column detection belongs to that follow-up,
not here.
