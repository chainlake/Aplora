# Plan 002: Add workspace dataset catalog, versions, permissions, and purge

> **Executor instructions**: This plan changes only `chainlake-gateway`.
> Run the drift check and all verification commands before completing.
>
> **Drift check**: `git -C ~/repos/chainlake-gateway diff --stat 04571e8..HEAD -- src/api src/permissions src/connectors migrations migrations-pg/0001_init.sql src/index.ts src/api/tenant-isolation-matrix.test.ts AGENTS.md .github/workflows/quality-gates.yml`

## Status

- **Priority**: P1
- **Effort**: L
- **Risk**: HIGH — new tenant-visible persistent data and irreversible object deletion.
- **Execution status**: DONE — reviewed in isolated worktrees; merge remains
  the maintainer's decision.
- **Depends on**: `plans/001-connector-transform-runtime.md`
- **Category**: direction
- **Planned at**: Gateway `04571e8`, 2026-11-05

## Why this matters

The current file catalog is derived from `agent_uploads` and is user-scoped;
there is no durable workspace asset for a cleaned result. Workspace means the
active organization, and the maintainer has confirmed published datasets must
be visible to all its members. This plan establishes first-class metadata,
workspace `org` permissions, versions, lifecycle state, Gateway-owned
profile/preview/publish orchestration, and whole-resource or whole-version
purge. It does not yet make datasets a SLayer model source; that is Plan 003.

## Current state and conventions

- `src/api/knowledge.ts:20-31` says uploads are per-user and org sharing has
  not landed for uploads.
- `src/api/uploads-query.ts:124-129` scopes table discovery by `org_id` and
  `user_id`.
- `migrations-pg/0001_init.sql:998-1018` defines upload metadata and indexes.
- `src/permissions/types.ts:6-39` defines `personal | org | platform` and
  `ResourceType`; add `dataset` there and in its `RESOURCE_TYPES` list.
- `docs/chainlake-permission-model.md:13-19,29-35,53-57` establishes that
  `resource_permissions.scope` controls visibility; org-scoped content is
  available/editable by workspace members. The maintainer confirmed every
  workspace member may create/publish this new dataset resource at org scope.
  Use the existing `canView`, `canMutateResource`, and `upsertResourcePermission`
  paths; do not widen permissions for other resource types.
- `src/api/semantic-models.ts:610-657` maps Workspace to
  `ctx.organizationId ?? ctx.orgId` and checks that model scope does not exceed
  its source scope.
- Gateway migrations must keep `migrations/*.sql` and the production rollup
  `migrations-pg/0001_init.sql` synchronized (`AGENTS.md:17-19`).
- `src/api/tenant-isolation-matrix.test.ts` requires each new API route to be
  classified; tests use colocated `bun:test` files.
- `AGENTS.md:9-15` and `.github/workflows/quality-gates.yml:25-29` currently run
  all tests with shared Bun module mocks. `src/api/metrics.param-binding.e2e.test.ts:27-41`
  documents that `mock.module` is process-global and can leak across files.
  With this plan's Gateway code, `bun test` intermittently fails two cases in
  that suite; the same branch passes the whole suite with `bun test --isolate`
  (1057 passed, 0 failed). Make file isolation the canonical quality-gate
  command rather than changing test assertions or lowering coverage.
- `src/api/agent-files.ts:312-335` is the current Gateway→Connector JSON call
  pattern (`CONNECTOR_ORIGIN`, `headersFn`, `AbortSignal.timeout`). Reuse it for
  the private `/data-prep/*` Connector contract from Plan 001.
- Gateway owns MinIO credentials and uses AWS S3 commands in
  `src/api/agent-files.ts`; all dataset object keys and deletes remain
  Gateway-generated and Gateway-authorized.

## Data model contract

Add four Postgres-backed tables (and matching dev migrations):

1. `workspace_datasets`: `id`, `org_id`, `name`, optional description,
   `current_version_id`, `status` (`draft|ready|deleting|deleted`), creator and
   timestamps. Enforce unique active dataset name per org with an index.
2. `workspace_dataset_versions`: `id`, `dataset_id`, `org_id`, monotonically
   increasing `version_number`, immutable `storage_key`, `transform_sql`,
   `source_refs_json`, `schema_json`, `row_count`, `size_bytes`, `sha256`,
   status (`building|ready|failed|purging|purged`), creator/time. Make
   `(dataset_id, version_number)` unique.
3. `workspace_dataset_runs`: run ID, dataset/version IDs, operation, status,
   bounded error summary, start/end, actor, and an idempotency key unique per
   `(org_id, actor_id, idempotency_key)`. Never persist source row values,
   credentials, or raw SQL errors here.
4. `workspace_dataset_purge_requests`: request ID, org/dataset/optional version
   IDs, actor ID, expiry, consumed timestamp, and creation timestamp. This is a
   short-lived confirmation state, not a bearer secret; final deletion must
   match the authenticated actor and exact resource target.

Object keys must not embed raw `org_id`: personal namespaces can be
`user:<sub>`, while Connector's generated-key contract allows only
`[A-Za-z0-9_-]+` path segments. Define one injective
`workspaceObjectSegment(orgId)` using UTF-8 hex with a `w_` prefix and use it
for every dataset version key:
`derived/w_<utf8-hex-org>/datasets/<dataset-id>/versions/<version-id>/data.parquet`.
Keep original `org_id` in Postgres/permissions; the encoded path segment is
storage-only. Do not use lossy replacement that could collide across workspaces.

Every dataset gets a `resource_permissions` row with `resource_type='dataset'`
and `scope='org'` at creation. **Any authenticated workspace member may create
and publish this new dataset resource**; do not call an org-admin-only
`userCanCreateOrgLevelResource` gate for dataset creation. This exception is
only for `dataset`; preserve all current gates for data sources and semantic
models. A published version is visible only through a dataset whose permission
row passes `canView`. Raw source upload IDs are lineage references; they do not
grant other users access to the raw uploads.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Tests | `bun test --isolate` | Exit 0; all Gateway tests pass in per-file global isolation |
| Types | `bun run typecheck` | Same 13 pre-existing TS2591 errors documented in `AGENTS.md`; no new errors in changed files |

## Scope

**In scope**:
- `src/api/datasets.ts` (new), `src/index.ts`
- `src/api/tenant-isolation-matrix.test.ts`
- `src/types.ts` only if a bounded data-prep Connector timeout/config field is
  needed
- `src/permissions/types.ts`, permission helper registration/call sites
- `docs/chainlake-permission-model.md` to document the dataset-specific
  workspace-member publish rule
- `AGENTS.md` and `.github/workflows/quality-gates.yml` to use Bun's per-file
  test isolation, matching the confirmed full-suite invocation
- `migrations/*.sql`, `migrations-pg/0001_init.sql`
- `src/api/datasets.test.ts` (new)
- a shared Gateway MinIO helper extracted from `src/api/agent-files.ts` only if
  required for exact-key object deletion

**Out of scope**:
- Connector transformation implementation (Plan 001)
- SLayer/query adapter (Plan 003), Agent tools (Plan 004), Console UI (Plan 005)
- Changing upload ownership, visibility, retention, or delete behavior
- Row-level purge, partial data deletion, automatic source-upload deletion
- Cascading deletion of semantic models or dashboards

## API/lifecycle contract

### Gateway-to-Connector contract (Plan 001)

Plan 001 exposes authenticated internal JSON endpoints at
`${CONNECTOR_ORIGIN}/data-prep/profile`, `/preview`, and `/materialize`. Every
call must use the existing `headersFn(env)` internal-token headers and a
45-second `AbortSignal.timeout`. Connector expects:

```json
{
  "inputs": [
    { "source_id": "orders", "bucket": "<resolved>", "key": "<resolved>", "mime": "text/csv" }
  ],
  "sql": "SELECT ... FROM orders",
  "destination_key": "derived/w_<utf8-hex-org>/datasets/<dataset>/versions/<version>/data.parquet"
}
```

`sql` appears on preview/materialize only; `destination_key` appears on
materialize only. Each source ID is a Gateway-generated logical alias and is
passed to Connector as `source_id`.
Connector supports CSV (`text/csv`) and Parquet (`application/parquet` or
`application/vnd.apache.parquet`) only. It returns snake_case JSON:

- profile: `sources[]` with `source_id`, `schema[]`, `row_count`, `null_counts`,
  `preview_rows`, `truncated`, and `warnings`;
- preview: `schema[]`, `rows`, returned `row_count`, `truncated`, optional
  `row_count_estimate`, and `warnings`;
- materialize: `schema[]`, exact `row_count`, `byte_size`, `checksum_sha256`,
  and `schema_truncated`.

Gateway profile request body is `{ "sources": [...] }`; preview adds `sql`;
publish adds `name`, optional `description`, and an `Idempotency-Key` header.
Bodies use references rather than bucket/key fields:

```json
{
  "sources": [
    { "id": "orders", "kind": "upload", "fileId": "...", "sheet": "Orders" },
    { "id": "customers", "kind": "dataset_version", "datasetId": "...", "versionId": "..." }
  ],
  "sql": "SELECT ... FROM orders JOIN customers ..."
}
```

For an upload source, resolve the caller's own eligible table upload. CSV uses
its original object key/MIME; an Excel sheet uses the selected sheet's derived
Parquet key with `application/parquet`. For a dataset source, require `canView`
and a ready version, then pass its manifest key as Parquet. A successful
materialization writes to Gateway's generated version key in the configured
MinIO bucket; the browser/Agent never supplies that key.
Persist `source_refs_json` as logical upload/version IDs and selected sheet
names only, never resolved bucket/object keys.

Use authenticated `/api/datasets` routes with MFA enforcement matching the
other resource APIs:

- `GET /api/datasets` lists only datasets visible in the active organization.
- `GET /api/datasets/:id` returns metadata and ready versions; never returns
  storage credentials or raw object contents.
- `GET /api/datasets/:id/versions/:versionId` returns version metadata.
- `POST /api/datasets/profile` resolves caller-authorized raw upload IDs and
  visible dataset/version IDs, then calls Connector `/data-prep/profile`.
- `POST /api/datasets/preview` resolves the same authorized inputs and calls
  Connector `/data-prep/preview`; it creates no dataset/version/object.
- `POST /api/datasets` body `{name, description?, sources, sql}` plus required
  `Idempotency-Key` creates and publishes the first dataset version after
  Gateway validation and successful Connector materialization.
- `POST /api/datasets/:id/versions` builds and publishes the next immutable
  version for an existing dataset (same `sources`, `sql`, and
  `Idempotency-Key`). Only after Connector succeeds does Gateway switch
  `current_version_id`.
- `POST /api/datasets/:id/purge-request` creates a one-time, short-lived
  confirmation request bound to the caller and exact dataset/version target;
  return the request ID, never a bearer token to the Agent.
- `DELETE /api/datasets/:id/versions/:versionId` body `{ "confirmationId": "..." }`
  purges one whole version.
- `DELETE /api/datasets/:id` body `{ "confirmationId": "..." }` purges all
  versions and the dataset.

Plan 004 and Plan 005 consume the same prepare/confirm API for Agent and Console
flows. DELETE handlers require the request ID bound to `(org_id, actor,
dataset_id, optional_version_id, expiry)` and consume it once. The Console must show the
shared `ConfirmDeleteDialog` before final DELETE. A version referenced as the
dataset's current version cannot be purged until another version is published
or the whole dataset is being deleted.

Profile/preview/publish source IDs are logical IDs resolved by Gateway, never
bucket/key values supplied by the browser or Agent. Raw upload inputs must be
owned by the caller, `kind='table'`, non-ephemeral, and unexpired; workspace
dataset inputs must pass `canView` and reference a ready version. Gateway
constructs Connector input records from those rows. The Connector receives
only resolved bucket/key values after this authorization step.

Create/publish is a synchronous Gateway saga bounded by Plan 001's 30-second
Connector operation. Use a 45-second Connector HTTP timeout. Insert a
`building` dataset/version/run record, call Connector, then atomically mark the
version `ready` and advance `current_version_id`; on any error mark the run and
version failed, clean up the generated object with an exact-key S3 delete, and
never expose a ready partial version. Retry requests with the same idempotency
key return the existing run/result rather than creating another version.

Deletion is a saga: mark version/dataset `purging` in Postgres; delete only
manifested keys under that dataset/version's generated prefix; mark the
metadata tombstone `purged/deleted` on success. On S3 failure keep a retryable
purging state and return a stable failure; repeated requests must be idempotent.
Do not list-and-delete broad bucket prefixes. Check resource permission before
reading metadata that would disclose existence. A dataset purge must not remove
its source uploads or unrelated versions when only one version is targeted.

## Steps

### Step 1: Add migrations and permission type

Add the four tables and required indexes to both migration systems. Add the
`dataset` resource type. Preserve existing rows and avoid altering `agent_uploads`.

**Verify**: `bun test src/api/datasets.test.ts` → the test setup creates and
queries all four new tables and the dataset permission resource type.

### Step 2: Implement authorized source resolution and Connector orchestration

Add profile, preview, first-publish, and new-version APIs. Resolve all file and
dataset source IDs inside Gateway; do not accept storage keys from clients.
Call Connector with `headersFn(env)`, a 45-second abort timeout, and only the
Plan 001 Pydantic contract fields. Keep preview read-only. Insert a building
run/version before materialization; publish only after Connector returns valid
schema/count/size/checksum and Gateway validation succeeds. On any failure,
delete only the generated destination key and persist a bounded failure status.
Require an `Idempotency-Key` on publish; a retry returns the existing run and
does not create a second version.

**Verify**: `bun test src/api/datasets.test.ts` → authorized source IDs resolve
to Gateway-owned bucket/key values; preview writes no metadata; failed publish
creates no ready version and requests exact-key cleanup; replayed idempotency
key returns the original run.

### Step 3: Implement dataset visibility and metadata routes

Use the active org ID, `canView`, `canMutateResource`, and standard response
helpers. Any same-workspace member can create/publish a dataset, and new
datasets are always org-scoped; do not accept a client-supplied
personal/platform scope. Register all routes in the tenant-isolation matrix
and update `docs/chainlake-permission-model.md` with this resource-specific
exception. Do not change authorization rules for other resource types.

**Verify**: `bun test src/api/datasets.test.ts src/api/tenant-isolation-matrix.test.ts`
→ workspace member sees org dataset, foreign org cannot list/get it, and every
new route is classified.

### Step 4: Implement version references and purge confirmation

Implement one-time confirmation-request creation/consumption, current-version
checks, S3 deletion, idempotent retry state, and deletion audit/run records.
Use exact generated dataset/version keys; never accept a storage key in the
DELETE request.

**Verify**: `bun test src/api/datasets.test.ts` → dataset purge removes all
manifested versions only; version purge leaves siblings and dataset metadata;
failed delete is retryable; replayed/expired request ID is rejected.

### Step 5: Make the full test gate deterministic

Update the Gateway `AGENTS.md` command and `.github/workflows/quality-gates.yml`
Unit + isolation matrix step to run `bun test --isolate`. Do not modify test
assertions, test baselines, or the typecheck baseline. This flag gives each test
file a fresh global/module-mock environment; the focused `metrics.param-binding`
suite still runs normally when invoked alone.

**Verify**: `bun test --isolate` → all tests pass, including both
`metrics.param-binding.e2e.test.ts` cases and the new dataset tests.

### Step 6: Run whole Gateway gates

**Verify**: `bun test --isolate` exits 0; `bun run typecheck` emits exactly the
13 pre-existing `TS2591` errors documented in `AGENTS.md`, with no new errors
in changed files.

## Test plan

- Org member sees a published org dataset; same-org access by any member is
  independent of uploader identity.
- Another member's raw file ID cannot be used as a source; a visible published
  dataset/version can be used by any member.
- Workspace storage-key encoding accepts synthetic IDs such as `user:<sub>`,
  emits only Connector-allowed path characters, is deterministic/injective,
  and never maps two distinct workspace IDs to the same key.
- Connector calls carry only Gateway-resolved sources and internal headers;
  no browser/Agent bucket, object key, or credential is accepted.
- Publish idempotency, failed object cleanup, failed-version visibility, and
  atomic switch of `current_version_id`.
- Non-admin org member can create and publish a dataset; a non-admin still
  cannot create an org-scoped semantic model or data source through existing
  routes.
- Cross-org list, detail, version, and purge requests disclose no resource.
- Missing/foreign `resource_permissions` rows fail closed.
- Default scope is org and cannot be overridden to personal/platform.
- Current version, referenced version, unknown version, and deleted dataset
  behaviors are explicit.
- S3 failure/retry, idempotent purge, one-time request replay, and object-key
  prefix validation.
- Resource deletion does not delete source uploads, other datasets, or sibling
  versions.

Follow the Gateway's colocated bun:test and D1 adapter conventions; do not run
tests against production Postgres or MinIO.

## Done criteria

- [ ] Both migration paths define dataset/version/run/purge-request schemas and
  indexes.
- [ ] `dataset` is a recognized permission resource and every new route is in
  the tenant-isolation matrix.
- [ ] Profile, preview, first publish, new version, and purge confirmation run
  through Gateway; Connector is never called directly by clients.
- [ ] Published datasets default to `org` visibility; uploads remain user-scoped.
- [ ] Any workspace member can create/publish datasets; existing non-dataset
  org-scope creation rules are unchanged and documented.
- [ ] Whole-dataset and whole-version purge are idempotent, confirmed, and
  reference-aware.
- [ ] The Gateway AGENTS command and CI quality-gates test step both use
  `bun test --isolate`; that full command exits 0.
- [ ] `bun run typecheck` has no errors beyond the exact
  13 pre-existing TS2591 errors documented in Gateway `AGENTS.md`.
- [ ] No object key or row data is returned in an error response.
- [ ] No files outside Scope are modified.

## STOP conditions

- Workspace identity does not resolve consistently to `ctx.organizationId ?? ctx.orgId`.
- Existing migrations cannot be extended idempotently without modifying the
  production rollout model.
- A published version's key cannot be proven to belong to the dataset/version
  from Gateway metadata.
- Purging the current version would leave semantic models/dashboard references
  pointing at missing data and no safe rejection/rebind flow is available.
- The full suite still fails with `bun test --isolate`; do not skip or lower the
  failing checks.

## Maintenance notes

All consumers must query datasets through the visibility helper, not direct
`workspace_datasets` scans. Keep the metadata tombstone/audit after object
deletion so retries and support investigations remain possible.

## Execution review — 2026-11-05

Implemented in isolated worktree `/tmp/opencode/chainlake-gateway-002`, branch
`feature/workspace-data-prep-002`, with commits `477e903`, `31ad9c9`, and
`66a43ac`. Independent review verified the dataset API, migration, route
classification, source-count cap (8), failed-publish retry behavior, failed
version purge behavior, and injective safe workspace storage-key encoding.

Verification evidence:

- `bun test src/api/datasets.test.ts src/api/tenant-isolation-matrix.test.ts`
  → 18 passed; matrix classified 72/72 routes.
- `bun run typecheck` → exactly the 13 pre-existing `TS2591` errors in
  `src/api/org-admin.ts` and `src/lib/db-postgres-adapter.ts`, as documented in
  `AGENTS.md`; no errors point to changed files.
- Full `bun test` → 1055 passed, 2 failed in
  `src/api/metrics.param-binding.e2e.test.ts`. That file passes alone and when
  run with the dataset tests; the full suite also failed when rerun without the
  new dataset test file. A full run on the original clean Gateway `main` passed
  once. The canonical Gateway AGENTS command and CI gate now use
  `bun test --isolate`; independent rerun → 1057 passed, 0 failed.
- The test-gate change is commit `5e96818` on
  `feature/gateway-test-isolation`, based on Plan 002 commit `66a43ac` from
  `feature/workspace-data-prep-002`. Use `feature/gateway-test-isolation` as the
  combined branch for review/PR.
- `bun run typecheck` → exactly the 13 documented `TS2591` errors; no new
  errors in changed files.
- `git diff --check` → clean; both worktrees are clean. The original Gateway
  checkout remains unchanged and no commit was merged or pushed.
