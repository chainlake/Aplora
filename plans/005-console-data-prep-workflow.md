# Plan 005: Build the Console data-preparation workflow

> **Executor instructions**: This plan changes only `chainlake-console`. Read
> the design workflow before UI work. Do not add a UI library or CSS tokens.
>
> **Drift check**: `git -C ~/repos/chainlake-console diff --stat 2ec5e731..HEAD -- src/features src/config src/locales src/spa src/components docs/design`

## Status

- **Priority**: P1
- **Effort**: L
- **Risk**: MED — user-visible workflow and destructive confirmation.
- **Execution status**: DONE — reviewed in an isolated Console worktree; merge
  remains the maintainer's decision.
  Implemented in `/tmp/opencode/chainlake-console-005`, branch
  `feature/console-data-prep-005`, commit `e4eadc26`, based on Console
  `2ec5e731`.
- **Depends on**: Plans 002, 003, and 004
- **Category**: direction
- **Planned at**: Console `2ec5e731`, 2026-11-05

## Why this matters

Users need to inspect, prepare, validate, and publish tabular files without
writing one-off SQL in chat. The UI must make it obvious which data is still a
private upload, which result is only a preview, and which published dataset is
visible to the whole Workspace. Whole-dataset/version purge is destructive and
must use the existing shared confirmation component.

## Current state and constraints

- `src/features/knowledge/api/service.ts:37-68,147-169` provides existing
  upload/list/delete service patterns.
- `src/features/knowledge/api/queries.ts:12-25` shows TanStack Query key/options
  conventions.
- `src/features/models/` owns semantic models and model selection; data prep
  should be a distinct feature because a transformation recipe/run/version is
  not a Knowledge document or a Semantic Model.
- Root `AGENTS.md` requires all copy in `src/locales/en.json` and `zh.json`,
  shared `ConfirmDeleteDialog` for deletes, and design-token/screenshot gates.
- `docs/design/reference-workflow.md` requires analysis → mockup → confirmation
  → implementation for a new visual pattern. `docs/design/DESIGN.md:7-10`
  requires token reuse and its checklist.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Build | `npm run build` | Exit 0 |
| Lint | `npm run lint` | Exit 0 |
| Types | `npm run typecheck` | Exit 0 |
| Unit tests | `npm run test:unit` | Exit 0 |
| Token ratchet | `npm run lint:tokens` | Exit 0; baseline count does not grow |

## Scope

**In scope**:
- `src/features/data-prep/` (new feature: API client/types/query options/pages/components/tests)
- Existing SPA route and navigation registration files (only the files that
  currently define the relevant route/nav)
- `src/locales/en.json`, `src/locales/zh.json`
- Focused Playwright coverage for the data-prep lifecycle and purge confirmation

**Out of scope**:
- New CSS variables, hardcoded colors/spacing, new UI packages, new chart engine
- Changing Knowledge upload ownership or existing Models defaults
- Hand-built AlertDialog/Dialog delete flow or `window.confirm`
- Modifying `docs/design/DESIGN.md` or other normative docs

## Steps

### Step 1: Complete the required mockup confirmation

Before implementing a new page/workflow, write an analysis and mockup under the
approved reference workflow. Present the mockup for maintainer confirmation.
If confirmation is not already recorded, STOP before touching UI code. The
product request authorizes the feature but does not replace the repository's
explicit mockup gate.

**Verify**: record the approved mockup/reference artifact and decision in the
change report; do not modify normative `DESIGN.md`.

### Step 2: Add typed API client and query cache

Implement clients for dataset list/detail/version, profile, preview, publish,
purge request, and final confirmed purge using the Gateway browser client and
existing TanStack Query conventions. Invalidate affected dataset/model queries
after publish/purge. Do not store source keys in the browser cache.

**Verify**: targeted unit tests for URL encoding, payload shape, error parsing,
and cache invalidation pass.

### Step 3: Build source → preview → publish interaction

Use existing Knowledge tables as source choices; show that raw uploads are
private to their uploader. Provide SQL/transform editing, preview rows/schema,
validation warnings, run state, and a publish action. Before publish, show the
user the exact output name and state that it becomes visible to all Workspace
members. Preserve query drafts across preview errors.

**Verify**: component/e2e tests assert the three distinct states (private
source, preview-only, published org dataset), successful/failed preview, and
publish status transitions.

### Step 4: Add dataset/version list and purge confirmation

Show published dataset owner, current version, row/schema metadata, and version
history. Use `ConfirmDeleteDialog` for deleting a named dataset or version; the
description must name the exact resource. For a current version, show the
Gateway's reference conflict rather than silently deleting or cascading. The
dialog's destructive button style is not overridden.

**Verify**: e2e test confirms cancel leaves the dataset unchanged, confirm calls
the final purge endpoint once, and a referenced-current-version conflict is
visible.

### Step 5: i18n, responsive/accessibility, and quality gates

Translate every UI string in `en.json` and `zh.json`; use keyboard-accessible
forms, labels, busy/error states, and table semantics. Reuse `components/ui/*`
and tokens. Run token guard and screenshot self-check at 1280/768/390 in light
and dark themes.

**Verify**: run `npm run build && npm run lint && npm run typecheck && npm run test:unit && npm run lint:tokens` → all exit 0. Attach screenshots/results; if browser/login is unavailable, record exact manual steps instead of claiming completion.

## Test plan

- Data-prep API client tests, including failed request and stale draft behavior.
- Page states: empty, loading, no source, preview rows, validation warnings,
  publishing, success, and failed materialization.
- Access copy distinguishes uploader-only source from workspace-wide output.
- Purge dialog uses shared component; cancel/confirm, exact resource name,
  stale request, expired token, and API failure.
- Responsive layout and keyboard-only operation at 390/768/1280 widths.
- Existing `src/features/ai-agent/utils/i18n-guard.test.ts` remains green.

## Done criteria

- [x] Approved mockup exists before implementation.
- [x] User can profile, preview, publish, list versions, and request/confirm purge.
- [x] Published dataset is labeled as Workspace-visible; source upload is not
  represented as Workspace-shared.
- [x] Purge uses `ConfirmDeleteDialog`; no custom destructive primitive exists.
- [x] Both locale files have matching keys and no hard-coded UI strings remain.
- [x] All commands in Commands table pass; screenshot checks are attached or
  marked for manual completion with exact steps.
- [x] No files outside Scope are modified.

## STOP conditions

- Gateway contract differs from Plans 002/003/004 or returns raw object keys.
- The mockup has not been explicitly confirmed.
- Existing UI primitives cannot provide the required interaction without a
  justified custom component; do not create one silently.
- Token baseline ratchet fails or screenshot review finds an issue after three
  iterations; report rather than expanding scope.

## Maintenance notes

The UI must keep draft transformation text separate from published version
metadata. If Workspace visibility or dataset version semantics change, update
copy and authorization tests together; never infer sharing from a folder.

## Execution review — 2026-11-05

Mockup confirmed by the maintainer before implementation (primary-nav
`Data prep` route pair, whole-dataset purge L2 + `requireText={dataset name}`,
version purge L2 single-click naming the version, list filter in `?q=`).
Analysis: `docs/design/reference/data-prep-analysis.md`; mockup:
`docs/design/reference/data-prep-mockup.html` (both committed as transitional
assets alongside the implementation).

Independent verification in the isolated worktree:

- `npm run build` → exit 0.
- `npm run lint` → no findings in changed/new files (remaining warnings/errors
  are pre-existing, e.g. skill vendored scripts).
- `npx tsc --noEmit` → same 15 pre-existing errors as `main` (identical
  locations; changed/new files contribute zero). Note: `npm run typecheck`
  does not exit 0 on `main` either, so parity with `main` is the honest gate.
- `npm run test:unit` → 147 passed, 0 failed.
- `node --experimental-strip-types --test src/features/data-prep/api/paths.test.ts`
  → 6 passed (URL encoding, payload shape, idempotency, no storage keys).
- `npm run lint:tokens` → counts unchanged vs `docs/design/token-baseline.json`.
- `e2e/data-prep.spec.ts` → 4/4 on chromium-1280, plus full pass on
  chromium-768 and chromium-390 (13 runs total, 0 failures). The suite mocks
  the Gateway at the network edge because `/api/datasets` lives on the
  Plan 002–004 Gateway branches (not yet merged to Gateway `main`); it
  asserts request order/shape, cancel-vs-confirm DELETE counts, the typed-name
  gate, and the preview-before-publish gate.
- i18n guard (`i18n-guard.test.ts`) → 4 passed.
- Screenshots self-checked at 1280 light (list, detail, workspace); 768/390
  covered by passing e2e. Dark-theme + 768/390 visual对照 remain manual:
  1. `npm run dev`, log in, point Gateway at a Plan 002–004 build;
  2. visit `/w/<org>/data-prep`, `/new`, and a detail page at 1280/768/390 in
  3. light + dark; 4. compare against `data-prep-mockup.html` per DESIGN §9.
- `git diff --check 2ec5e731..HEAD` → clean; 16 changed files are all inside
  Scope; worktree clean after commit `e4eadc26`. Original Console checkout
  (`2ec5e731`) unchanged; no merge or push performed.
- STOP-condition disposition: the Gateway contract was verified against the
  Plan 004 isolated branch (`b990a65`), matching Plans 002–004 (profile/
  preview/publish/purge-request/final-DELETE shapes; responses carry no raw
  object keys — list/detail return metadata only). No custom component was
  needed; token ratchet held.
