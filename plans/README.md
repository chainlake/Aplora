# Workspace Data Prep — Implementation Plans

Generated 2026-11-05 after the maintainer confirmed that published datasets are
workspace-wide and `purge` means deleting a whole dataset or version. These are
cross-repository handoff plans stored in `chainlake-console`; each plan names
its actual repository root. Execute in dependency order and do not combine
unrelated batches.

## Decisions fixed for this plan set

- “Workspace” means the active organization (`ctx.organizationId ?? ctx.orgId`);
  this repository has no project permission tier.
- Newly published datasets default to `org` scope and are visible to all
  workspace members through `resource_permissions`.
- Every workspace member may create and publish an org-scoped dataset; this is
  a dataset-specific permission rule confirmed by the maintainer. Do not widen
  org-scope creation for models, data sources, or other resource types.
- Raw Knowledge/Agent uploads remain user-scoped. Publishing a derived dataset
  creates a separate workspace resource; it does not widen raw-upload access.
- Purge deletes a whole dataset or one whole version, never selected rows.
- SLayer remains the formula compiler. Do not implement a DAX engine or change
  SLayer core in this delivery.
- V1 is bounded by the existing 25 MiB upload limit and synchronous Connector
  calls. Do not add a queue, Spark job, Argo Workflow, or new runtime service in
  these batches. If representative transformations exceed the request budget,
  stop and propose a separately reviewed async execution design.

## Execution order & status

| Plan | Title | Priority | Effort | Depends on | Status |
|------|-------|----------|--------|------------|--------|
| 001 | Add safe DuckDB transform operations to Connector | P1 | L | — | DONE (merged to connector `main` as `500c81f`) |
| 002 | Add workspace dataset catalog, versions, permissions, and purge | P1 | L | 001 | DONE (merged to gateway `main` as `66a43ac`, via `b990a65`) |
| 003 | Make workspace datasets queryable and modelable through SLayer | P1 | L | 001, 002 | DONE (merged to gateway `main` as `00c54f4`, via `b990a65`) |
| 004 | Give the Agent governed data-preparation tools | P1 | M | 001, 002, 003 | DONE (merged to gateway `main` as `b990a65`) |
| 005 | Build the Console data-preparation workflow | P1 | L | 002, 003, 004 | DONE (merged to console `main` as `e4eadc26`) |
| 006 | Validate formulas on write and support time-grained SLayer metrics | P2 | M | — | DONE (gateway `928ddd5` + console `faf363a0` merged to `main`) |
| 007 | Surface table "needs prep" hints and deep-link to Data Prep | P2 | S | 004, 005 | DONE (merged to console `main` as `f211e398`) |
| 008 | Connector static web fetch, Scrapling Level 1 | P1 | M | — | DONE (merged to connector `main` as `0261c00`) |
| 009 | Gateway web-ingestion tools and Knowledge/Data Prep routing | P1 | L | 008 | DONE (merged to gateway `main` as `732159a`) |
| 010 | Console surfacing for web ingestion (display-only v1) | P2 | S | 008, 009 | DONE (merged to console `main` as `6eb96397`) |
| 011 | Web-ingestion hardening, verification, and final report | P1 | M | 008, 009, 010 | DONE (connector `aabb40e` + gateway `01ce365` merged to `main`; report: `plans/web-ingestion-final-report.md`) |
| 012 | Connector dynamic fetching via headless Chromium (Scrapling Level 2) | P2 | L | 008 | DONE (connector `b8a7804` + gateway `f9e7ac5` merged to `main`; engine re-scoped to official playwright, DynamicFetcher proven absent in scrapling 0.5.1) |
| 013 | Web-ingestion leftovers: flaky suites, image build, DNS rebinding | P2 | M | 012 (must be merged first) | TODO |
| 014 | Standalone Catalog route decoupled from SQL execution | P1 | M | — | DONE (console `90eeabc7` on `feature/console-014-catalog`) |
| 015 | Notebook multi-cell model on existing data-prep execution | P1 | L | 014 | DONE (console `d4802cbe` on `feature/console-014-catalog`) |
| 016 | Agent design-first + recall grounding surfaced in Console | P1 | M | 014, 015 | DONE (console `9f19f3eb` on `feature/console-014-catalog`) |
| 017 | Knowledge learning states + Volume mental model in copy | P2 | S | 014 | DONE (console `b1072c48` on `feature/console-014-catalog`) |
| 018 | Publish gates + gold/metric binding + lineage | P2 | M | 015, 016 | DONE (console `7e1b86fe` on `feature/console-014-catalog`) |
| 019 | Gateway `POST /api/context/recall` (single-call grounding) | P1 | M | — | TODO |
| 020 | Connector single-connection multi-cell notebook runner | P1 | M | — | TODO (Gateway 021 consumes it) |
| 021 | Gateway notebook run route + version lineage persistence | P2 | M | 020 (must be merged + deployed first) | TODO |
| 022 | Agent natively generates notebook-form pipelines (batches 1–4+6; batch 5 deferred) | P0 | M | 004, 015 (021 optional, degraded path accepted) | DONE (branch `feature/022-agent-notebook-pipeline`) |
| 022A | Catalog "Built from": expose version transformSql + resolved sources; dataset detail shows sources + SQL | P1 | S | 022 | DONE (branch `feature/022a-catalog-built-from`; gateway + console) |

## Dependency notes

- 002 calls the private Connector contract implemented in 001.
- 003 relies on the published dataset/version metadata and permissions from 002,
  and on Connector's safe Parquet query path from 001.
- 004 must use only the authorized APIs from 002/003; it must not talk directly
  to MinIO or Connector.
- 005 surfaces the data-prep and purge-request APIs from 002/004. Destructive
  actions must use the shared `ConfirmDeleteDialog`.
- 006 is independent and can be implemented separately from data prep.

## Scope boundary

These plans intentionally do not modify `chainlake-infra`: Connector and
Gateway already run in-cluster, Gateway already has MinIO access, and v1 is
limited to synchronous transforms of existing bounded uploads. Revisit Infra
only if the explicit synchronous limits prove insufficient. The SLayer repo is
also out of scope: its REST query request already accepts `time_dimensions`,
and its formula engine already supports the required expression features.

## Findings considered and rejected

- Build a new DAX-compatible calculation engine: not worth doing before using
  SLayer's existing formula compiler and fixing the Gateway integration gaps.
- Put transform execution in Cloudflare/Console: rejected; the Console is a
  static SPA and Gateway/Connector own privileged work and MinIO credentials.
- Reuse `agent_uploads` as the published dataset catalog: rejected; uploads are
  user-scoped, carry upload-specific retention/metadata, and are not durable
  workspace resources.
- Add Spark/Argo to the initial file-transform path: rejected for this bounded
  v1; the existing deployments are not yet a product-facing batch runtime.

## Repository baselines at plan creation

| Repository | Commit |
|------------|--------|
| chainlake-console | `2ec5e731` |
| chainlake-gateway | `04571e8` |
| chainlake-connector | `d87b66b` |
| slayer | `7a154ff5` |
| chainlake-infra | `c183dfa` |
