# Plan 019: Gateway `POST /api/context/recall` (single-call grounding)

> **Executor instructions**: This plan changes only `chainlake-gateway`.
> Follow the plan step by step; run every verification command. If any STOP
> condition occurs, stop and report — do not improvise. When done, update
> the status row in `chainlake-console/plans/README.md` (cross-repo handoff
> plans live there).
>
> **Drift check (run first)**: `git -C ~/repos/chainlake-gateway diff --stat 62e6660..HEAD -- src/index.ts src/api/knowledge.ts src/api/metrics.ts src/agents/attachment-docs.ts src/api/tenant-isolation-matrix.test.ts`
> On mismatch with "Current state" excerpts, treat as STOP.

## Status

- **Priority**: P1
- **Effort**: M
- **Risk**: MED — new route + tenant-matrix bucket; read-only (no writes)
- **Depends on**: none (Console already calls it with local fallback:
  `chainlake-console/src/features/ai-agent/utils/recall-context-client.ts`)
- **Category**: direction
- **Planned at**: Gateway `62e6660`, 2026-11-12
- **Repository root**: `~/repos/chainlake-gateway` (bun + TypeScript)

## Why this matters

The Console's agent SQL has no grounding bundle: schema + metric calibers +
KB excerpts never arrive in one call, so generated SQL misses business
definitions (e.g. "revenue = net of refunds after 30 days"). The Console
already tries `POST /api/context/recall {tables, question, v:1}` and falls
back to local assembly. Shipping the endpoint turns the fallback into the
real thing with zero Console changes.

## Current state

- No `/api/knowledge/*search*` or `/api/context/*` route exists.
  `handleKnowledge` (`src/api/knowledge.ts:114-149`) serves only
  `GET/POST /files`, `/batch`, `/check`, `/by-table/:t`, `/:id`,
  `/:id/content`, `/:id/usages`, `/:id/preview`, `/:id/reindex`,
  `/:id/save`, `PATCH/DELETE /:id`.
- Reusable KB core: `searchKnowledge(env,ctx,{query,topK,documentId,rerank?})`
  (`src/agents/attachment-docs.ts:586-641`) — `embedTexts` → pgvector
  nearest-neighbor over the caller's ready docs, score `1-d/2`, optional
  rerank. Agent entry `runSearchKnowledge` (`:655-672`, tool
  `search_knowledge`, `src/agents/tools.ts:1118-1119`). Tests
  `src/agents/knowledge.test.ts:111-191`.
- Metric list: `listMetrics` (`src/api/metrics.ts:1151-1172`,
  `SELECT ... FROM metrics WHERE org_id=? [AND model_id=?]`),
  item `toClient` (`:853-868`):
  `{id, orgId, modelId, name, aggregation, expression, formula|null,
  filters[], source, createdBy, createdAt, updatedAt}`.
- Table schema sources: explorer metadata over `data_connections`, or
  `workspace_dataset_versions.schema_json` (see Plan 021 lineage work).
- Route registration: `src/index.ts` exact/`startsWith` matching; isolation
  gate `src/api/tenant-isolation-matrix.test.ts:93-163` requires every route
  in a bucket — `RESOURCE_SCOPED` (`:109-136`) already has
  `/^\/api\/datasets(\/|$)/`, `/^\/api\/metrics/`, `/^\/api\/knowledge\//`
  but **no `/api/context/` entry**: the matrix test fails unless a bucket
  line `/^\/api\/context\//` is added in the same change.
- Test pattern: `bun:sqlite` in-memory + `applyMigrations`
  (`src/api/datasets.test.ts:44-47`), `actor(orgId,sub)` (`:49-58`),
  `request(method,path,body,headers)` (`:60-66`).
- Console contract (frozen, do not reshape):
  request `{tables: string[], question: string, v: 1}`;
  response `{success: true, data: {tables: [{name, database?, schema?,
  columns: [{name, type?}]}], metrics: [{name, formula?, modelId?,
  modelName?}], docs: [{fileId, name, excerpt}]}}`.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Types | `bun run typecheck` | exactly the 13 pre-existing TS2591 errors; zero new |
| Tests (touched) | `bun test src/api/context-recall.test.ts src/api/tenant-isolation-matrix.test.ts` | all pass |
| Full suite | `bun test --isolate` | exit 0 (see baselines for flaky-file ledger rule) |

## Scope

**In scope**:
- `src/api/context-recall.ts` (new: route handler + three sub-reads)
- `src/index.ts` (register `POST /api/context/recall`)
- `src/api/tenant-isolation-matrix.test.ts` (add `/^\/api\/context\//`
  to RESOURCE_SCOPED)
- `src/api/context-recall.test.ts` (new)
- `docs/` note only if an existing doc enumerates routes (check first)

**Out of scope**:
- New embedding models, rerankers, chunk pipelines
- Write paths, new tables, permission-model changes
- Console changes (already done; fallback drops automatically)
- Connector changes

## Git workflow

- Branch from `main` tip: `feature/gateway-019-recall`
- One commit per step; do NOT push/merge without explicit order.

## Steps

### Step 0: Reproduce the missing endpoint

Call `POST /api/context/recall` against the test harness; expect 404
(unmatched route). Record the 404 as the pre-change baseline.

**Verify**: 404 observed; matrix test currently green (no new route yet).

### Step 1: Implement the handler (read-only, fail-closed)

Create `src/api/context-recall.ts` exporting `handleContextRecall(env, ctx,
request)`. Validate body: `tables` non-empty array of strings (cap 20),
`question` non-empty string (cap 2000), `v === 1`, else 400. Then:
1. Tables: resolve each `db[.schema].table` via the same explorer metadata
   path the Console uses (or `workspace_dataset_versions.schema_json` for
   `uploads`/dataset tables); unknown tables are skipped, never 500.
2. Metrics: `listMetrics`-equivalent filtered to models whose baseTable
   matches a referenced table (case-insensitive last-segment match) plus
   modeless (org-wide) metrics; return `{name, formula, modelId,
   modelName}`.
3. Docs: `searchKnowledge(env, ctx, {query: question, topK: 3})` mapped to
   `{fileId, name, excerpt}` (excerpt ≤500 chars). Never invent excerpts:
   empty hits → `docs: []`.
Wrap the whole handler so any sub-read failure degrades that section to
`[]` instead of failing the request (grounding is advisory). Auth via the
existing `verifyBrowserIdentity` single point; no storage keys in the
response (schemas + excerpts only).

**Verify**: `bun run typecheck` → only the 13 baseline TS2591 errors.

### Step 2: Register route + matrix bucket

Register in `src/index.ts` next to the knowledge routes
(`POST /api/context/recall` → handler). Add `/^\/api\/context\//` to the
RESOURCE_SCOPED bucket in `tenant-isolation-matrix.test.ts` (same change,
or the gate fails by design).

**Verify**: `bun test src/api/tenant-isolation-matrix.test.ts` green.

### Step 3: Tests

New `src/api/context-recall.test.ts` following `datasets.test.ts:1-107`
(harness, actor, request): invalid body → 400; unknown tables → 200 with
`tables: []` (not 500); metric scoping (related kept, unrelated dropped,
modeless kept); docs empty when no hits; cross-org isolation (org B cannot
recall org A's tables/metrics/docs — expect `[]` sections, not 404, to
avoid org enumeration).

**Verify**: `bun test src/api/context-recall.test.ts` all pass; full
`bun test --isolate` exit 0 (or ledger environmental flakes per the
final-report rule, never weaken tests).

## Test plan

- Shape test: response matches the Console contract exactly (field names!).
- Degradation test: kill one sub-read (e.g. no embeddings) → 200 with that
  section `[]`.
- Isolation test: cross-org recall returns empty sections.
- Matrix test green.

## Done criteria

- [ ] `POST /api/context/recall` returns the contracted shape; Console
  `fetchRecallContext` succeeds against it with no Console change.
- [ ] Unknown tables / missing embeddings degrade to `[]`, never 500/leak.
- [ ] Cross-org recall leaks nothing.
- [ ] Matrix + full gates pass; no files outside Scope modified.

## STOP conditions

- `searchKnowledge` cannot be reused outside the agent tool path without an
  auth/permission change — stop, report, do not widen permissions silently.
- The metric→table matching needs a new index/table — stop (read-only plan;
  that is a separate migration plan).
- Any touched-suite failure that is not provably environmental — stop.

## Maintenance notes

- If KB excerpts need more than topK=3/500 chars, change the caps here, not
  per caller. When the Console drops its local fallback, keep its
  `assembleGroundingBundle` shape as the test fixture.
