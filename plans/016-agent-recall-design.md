# Plan 016: Agent design-first + recall grounding surfaced in Console

> **Executor instructions**: Console-only plan. Do not add server routes,
> secrets, or model keys. The Gateway `recall-context` endpoint does not
> exist yet — this plan builds the Console UX against a versioned client with
> a mocked fallback, and writes the exact Gateway contract as a handoff spec.
> If STOP conditions hit, stop and report. Update `plans/README.md` when done.
>
> **Drift check**: `git -C ~/repos/chainlake-console diff --stat 938a7862..HEAD -- src/features/ai-agent src/features/data-prep src/lib src/locales`

## Status

- **Priority**: P1
- **Effort**: M
- **Risk**: MED — agent UX + forward-compatible client; no backend change
- **Depends on**: 014, 015
- **Category**: direction
- **Planned at**: Console `938a7862`, 2026-11-12

## Why this matters

DataBuddy's highest-leverage loop is: `recall-context(tables + question) →
schema + metric calibers + KB excerpts in one call → generate SQL`, preceded
by a human-approved design (`solution-design`: facts/dims, grain, SCD,
bronze/silver/gold plan). Our agent today deep-links raw SQL
(`?sql=&run=1`, see `sql-editor-workspace.tsx:931-956` and
`ai-agent/aui/convert.ts:82`) with no grounding bundle and no design step —
the source of wrong-caliber SQL (e.g. "revenue = net of refunds").

## Current state

- Agent → editor handoff: `convert.ts:82` builds
  `/w/<id>/sql-editor?database=&sql=`; workspace consumes `?sql`, `?conn`,
  `?run=1`, `?table + nonce`, `?saved=` (`sql-editor-workspace.tsx:931-1103`).
- Explorer metadata: `getExplorerTableDetails(database, table, schema?,
  connectionId?)` (`sql-editor/api/service.ts`), intellisense via
  `getExplorerIntellisense()`; KB files via `knowledgeListQueryOptions`;
  metrics via `models` queries (`modelKeys`).
- i18n guard: `src/features/ai-agent/utils/i18n-guard.test.ts` (CJK only in
  comments/whitelist; `{{var}}` only; en/zh parity).
- No `recall` client exists. Do not invent Gateway routes in this repo.

## Commands you will need

| Purpose | Command | Expected |
|---|---|---|
| Build | `npm run build` | Exit 0 |
| Lint | `npm run lint` | Changed files clean |
| Types | `npm run typecheck` | Parity, zero new |
| Unit | `npm run test:unit` | All pass |

## Scope

**In scope**:
- `src/features/ai-agent/utils/recall-context.ts` (new versioned client
  `fetchRecallContext({tables, question})` hitting `gatewayFetch('/api/context/recall')`
  with `fallback: local-assemble` from existing explorer+knowledge+models
  hooks when 404; pure function `assembleGrounding()` unit-tested)
- `src/features/ai-agent/components/agent-panel/` — render a `GroundingBundle`
  card (tables referenced, metric used, KB excerpts with `download_uri`-style
  links into Knowledge) above generated `sql-block`
- `src/features/data-prep/notebook/` — cell kind `design` (markdown template:
  goal / sources / grain / transforms / gold target + metric); agent "propose
  design" creates a notebook with a `design` cell + empty SQL cells; user
  confirms before codegen fills them
- `docs/design/reference/` mockup for the design-cell + grounding card
- `src/locales/en.json`, `zh.json`; tests

**Out of scope**:
- Implementing the Gateway endpoint (write its spec in-plan as handoff)
- Changing SLayer formula engine or model APIs
- New tokens/libs; `DESIGN.md` edits

## Steps

### Step 0: Mockup gate

Analysis + HTML mockup: design cell (approval checkbox) + grounding card
(schema chips + metric formula + 2 KB excerpts) + generated SQL cells.
Confirm before code. STOP if unconfirmed.

**Verify**: recorded approval.

### Step 1: Recall client with mocked fallback

Implement `recall-context.ts`: try Gateway `POST /api/context/recall`
`{tables: string[], question: string}` → `{schema[], metrics[], kbExcerpts[]}`;
on 404/failure, `assembleGrounding()` from existing hooks (explorer details
+ `knowledgeList` search + model metrics) so UI works today. Version the
payload (`v: 1`).

**Verify**: unit tests — Gateway-shape parse, 404-fallback path, empty
tables error; `npm run test:unit` green.

### Step 2: Grounding card in agent panel

Render the bundle above each generated SQL: table chips (link to Catalog),
metric formula line (link to model), KB excerpts (link to Knowledge file).
Reuse `ui/collapsible` (default collapsed per DESIGN §1.1), `cn()`, tokens.

**Verify**: component tests with fixture bundle; `lint:tokens` unchanged.

### Step 3: Design-cell flow into notebook

Add `design` cell type (badge + markdown render/edit; never executes —
`compileNotebook` already filters to `kind === 'sql'`). Agent deep-link gains
`?notebook=<base64url {v:1, cells[]}>` (see `notebook-payload.ts`: 20-cell /
8KB caps, invalid → default empty SQL cell). SqlBlock gains a
"Prepare in Data Prep" action building that payload (design context + the
SQL as first cell). Human-in-loop is the user's own Run-all / Publish —
no auto-run, no fake "approve generates code" button.

**Verify**: e2e mocked — agent SQL row → Prepare in Data Prep lands on
`/data-prep/new?notebook=` with design badge + seeded SQL;
`?notebook=` direct seed test; `i18n-guard` green.

## Test plan

- `recall-context.test.ts`: extract, assemble, empty-bundle cases.
- `notebook-payload.test.ts`: round-trip, rejection, size caps.
- `e2e/agent-grounding.spec.ts` (mocked): fixture SSE `run_select_query` →
  tool row → Grounding disclosure + "Prepare in Data Prep" → seeded
  notebook; `?notebook=` direct seed test.
- No real LLM in tests (fixtures only, per quality gates).

## Done criteria

- [ ] Grounding card + design-cell flow live behind existing hooks; works
  with and without the future Gateway endpoint.
- [ ] Exact Gateway handoff spec written below is complete and reviewed.
- [ ] i18n/build/lint/unit/tokens gates pass; screenshots or manual steps.

## Gateway handoff spec (NOT implemented here)

`POST /api/context/recall` `{tables: string[], question: string, v: 1}` →
`{schema: [{table, columns[]}], metrics: [{name, formula, modelId}], kb:
[{fileId, excerpt, uri}]}`. Auth via existing `verifyBrowserIdentity`; no
storage keys in response; bounded excerpts (e.g. ≤3, ≤500 chars each).

## STOP conditions

- Requires touching Gateway code in this repo — stop (that is a separate
  Gateway plan).
- Agent SSE/UIMessage dual-track semantics unclear — align with
  `mock-llm.ts`对照表 or stop and report.
- New UI primitive needed without justification — stop, request decision.

## Maintenance notes

- When Gateway ships the endpoint, delete the fallback path's assembly but
  keep its shape as the test fixture.
- Reviewer: check no storage keys/KB full-text leak into the bundle.
- Note: new cross-feature imports use the `@/` alias, which the current
  `depcruise` config does not resolve (verified: violation count unchanged).
  Precedent: `sql-block.tsx` already imported `@/features/sql-editor/*`.

## Execution review — 2026-11-12 (console `9f19f3eb`)

- Gates: build exit 0, lint exit 0, tsc clean, tokens unchanged,
  `node:test` 6/6 (recall) + i18n 4/4 green.
- New `e2e/agent-grounding.spec.ts` 2/2 (SSE `run_select_query` → grounding
  disclosure + Prepare-in-Data-Prep → seeded notebook; `?notebook=` direct
  seed); `p0-core` + `data-prep` regressions green.
- Deviation from draft: design cell has no "Approve generates code" button
  (approval is the user's own Run-all/Publish); KB excerpts only ever come
  from the Gateway endpoint (local fallback shows tables + metrics only).
