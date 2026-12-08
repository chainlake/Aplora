# Plan 003: Make workspace datasets queryable and modelable through SLayer

> **Executor instructions**: This plan changes only `chainlake-gateway`.
> `slayer` already accepts DuckDB datasource stubs and `time_dimensions`; do not
> modify its source or Infra manifests.
>
> **Drift check**: `git -C ~/repos/chainlake-gateway diff --stat 5e96818..HEAD -- src/connectors src/api/semantic-models.ts src/api/slayer.ts src/api/workspace-dataset-query.ts src/api/explorer.ts src/api/query.ts src/api/tenant-isolation-matrix.test.ts`

## Status

- **Priority**: P1
- **Effort**: L
- **Risk**: HIGH — a virtual source must not bypass dataset permission checks or
  MinIO URI allowlisting.
- **Execution status**: DONE — reviewed in an isolated Gateway worktree; merge
  remains the maintainer's decision.
- **Depends on**: Plans 001 and 002
- **Category**: direction
- **Planned at**: Gateway `5e96818`, SLayer `7a154ff5`, 2026-11-05

## Why this matters

After Plan 002, the workspace owns durable, versioned Parquet datasets, but
models and metrics still require a registered data connection. The existing
`__uploads__` source is intentionally per-user and excluded from normal data
connection persistence. This plan adds a separate workspace-wide virtual
DuckDB source which resolves only published dataset versions visible to the
caller, so a dataset can become a governed semantic model and be queried by
SLayer.

## Current state

- `src/connectors/connector.ts:220-255` appends synthetic `__uploads__` only
  when the caller has their own uploads; comments explicitly say it is never a
  real `data_connections` row and must never become org-wide.
- `src/api/semantic-models.ts:602-657` requires a source ID, resolves it with
  `loadDataSource`, authorizes it, and checks model scope against source scope.
- `src/agents/slayer-convert.ts:66-86` already maps `duckdb` to SLayer's
  compiler datasource dialect.
- `src/api/uploads-query.ts:124-187,388-459` is the precedent for a synthetic
  DuckDB source, per-actor catalog, table-name rewrite, S3 URI allowlist, and
  `queryConnector` invocation.
- `src/api/slayer.ts:987-1105` compiles through SLayer and executes compiled SQL
  via the governed Gateway/Connector path; SLayer does not execute user queries.
- `src/connectors/connector.ts:330-398,454-531,535-569` owns default/specific
  connection resolution and the shared SQL/metadata Connector clients.
- All existing query call sites use `queryConnector(env, conn, sql, params)`;
  centralizing the virtual-source rewrite there covers Explorer, metric/chart
  queries, dashboard refresh, Agent SQL, and SLayer execution without creating
  per-feature raw-S3 paths.
- `src/api/semantic-models.ts:213-263` only resolves persisted `data_connections`
  and applies the source-scope ceiling; both helpers need a safe virtual-source
  branch for `__workspace_datasets__`.
- SLayer's REST request accepts `time_dimensions` (`slayer/slayer/api/server.py:59-79`);
  this plan does not modify that repository.

## Source contract

Expose a virtual connection ID `__workspace_datasets__`, `db_type: 'duckdb'`,
scope `org`, only when at least one ready dataset exists in the caller's org.
It is a virtual result from the shared connection-list helper, never a row in
`data_connections`, never selected over a real database connection, and never
editable/deletable through ordinary connection CRUD APIs. It may be selected
explicitly for a semantic model or query, and may be the no-real-connection
fallback described below.

`listVisibleDataConnections` returns only display metadata for this virtual
source. `getConnectionById` performs authorization and returns an internal-only
`Connection.workspaceDatasetCatalog` containing the caller-visible ready
dataset/version mappings. Add that optional internal field to the `Connection`
type; do not put this catalog, object keys, or credentials in `config_json` or
API responses. `queryConnector` recognizes only this exact virtual ID, rewrites
table references through `workspace-dataset-query.ts`, then calls the existing
Connector `/connectors/execute` path as DuckDB with S3 credentials loaded from
Gateway `Env`. Sanitize Connector errors for this virtual source before
rethrowing: raw exception detail can contain the rewritten S3 URI/object key
and must not reach a client, Agent, query history, or log.
`queryConnectorMetadata` handles the virtual source locally
(fixed `datasets` database, generated table names, manifest columns and capped
samples); never send catalog data in metadata query-string parameters.

Real database connections always outrank the synthetic source for default
selection. If there are no real connections and at least one published dataset,
`getDefaultConnection` may use `__workspace_datasets__` as the single-source
fallback; if both `__uploads__` and workspace datasets are present, Agent data
tools require an explicit `dataConnectionId`. Update the Agent source ambiguity
guard accordingly. Do not persist the virtual source in `data_connections` or
allow CRUD/credential mutation against it.

Semantic model `base_table` must be the generated identifier
`ds_<dataset-uuid-with-hyphens-removed>_v<version-number>` (not raw SQL) for
this source. This pins the immutable version without a schema migration. Model
creation/update must validate that the identifier resolves to a ready version
in a dataset visible to this caller. The query catalog includes ready versions
needed by saved models, while Explorer may display only each dataset's current
version. At query time rewrite only exact generated dataset identifiers to
their authorized manifest Parquet inputs. Do not silently move an existing
model when a dataset is republished. Reject unknown/purging/purged versions,
every unlisted table, and every raw storage URI. Keep `__uploads__` unchanged.

The virtual-source resolver returns only an internal `Connection` with
`db_type: 'duckdb'`, the opaque ID, and an authorized in-memory dataset catalog.
`queryConnector` constructs DuckDB S3 parameters from Gateway environment
variables (same as `uploads-query.ts:447-458`) at the final Connector call. Do
not persist MinIO credentials or object keys in `data_connections`, semantic
models, or Console state.

The catalog maps `ds_<dataset-uuid-with-hyphens-removed>_v<version-number>` to
the immutable `workspace_dataset_versions.storage_key`, schema, row count, and
display name. Build it only from `resource_permissions` rows that pass
`canView`, ready datasets, ready versions, and keys equal to the shared
`datasetVersionStorageKey` helper. Include every ready version needed by a saved
model; Explorer may present only current versions. The SQL rewriter accepts
only these generated table identifiers (optionally qualified by the fixed
`datasets` pseudo-database), and emits exact allowlisted `read_parquet` calls.
Reject raw S3/HTTP references, table functions, unknown tables, and any URI not
in the request catalog. Also reject side-effecting/external scalar functions by
function-call token name, even when a URL is composed from literals or supplied
through a bound parameter. At minimum cover the Connector transform denylist
(`http_get`, `http_post`, `glob`, `read_*`, `*_scan`, `pragma_*`,
`load_extension`, `query_table`, `nextval`, `setval`, `checkpoint`,
`force_checkpoint`). Do not rely on raw-URL string scanning alone. Keep bound
parameters intact.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Tests | `bun test --isolate` | Exit 0; all Gateway tests pass in per-file isolation |
| Types | `bun run typecheck` | Same 13 pre-existing TS2591 errors; no new errors in changed files |

## Scope

**In scope**:
- `src/connectors/connector.ts` and a focused `connector.test.ts` extension
- `src/api/workspace-dataset-query.ts` (new) and its tests
- `src/lib/workspace-dataset-keys.ts` (new), `src/api/datasets.ts`,
  `src/api/semantic-models.ts`, `src/api/slayer.ts`, `src/api/explorer.ts`
- `src/agents/slayer-convert.ts` only if source resolution needs a model bundle
- `src/agents/tools.ts` and `src/agents/tools.test.ts` for explicit source
  selection when Files and Workspace datasets are both visible
- `src/agents/system-prompt.ts` only if needed to clarify the source roster or
  sole Workspace-dataset fallback
- `src/api/tenant-isolation-matrix.test.ts`

**Out of scope**:
- Connector runtime changes (Plan 001), dataset metadata/purge (Plan 002)
- Agent data-preparation tools and Console UX (Plans 004/005); only existing
  query-source selection is in scope here
- Changes to regular database connections or the `__uploads__` source's
  ownership, catalog, or fallback semantics
- SLayer source, model formula syntax, Infra, or credentials/schema changes

## Steps

### Step 1: Add an org-scoped virtual source and internal catalog carrier

Append `__workspace_datasets__` to `listVisibleDataConnections` only when the
caller can see at least one ready dataset. It is synthetic display metadata
only, with `db_type: 'duckdb'`, `scope: 'org'`, and no persisted
`data_connections` row. It must never outrank a real connection or become
editable/deletable through connection CRUD. Add a special `getConnectionById`
branch that loads the caller-visible ready-version catalog into the
server-internal `Connection.workspaceDatasetCatalog` field. Do not place object
keys or credentials in `config_json` or data-connection API responses. Update
`getDefaultConnection` so real DBs win; when no real DB exists, the dataset
source can serve as fallback. If both `__uploads__` and workspace datasets are
visible, update Agent source resolution to require an explicit connection ID.

In `semantic-models.ts`, recognize `__workspace_datasets__` as a virtual source
only when the caller can view a ready dataset. Treat its base scope as `org`
for the model/source scope ceiling without creating a fake `data_source`
permission row. Update dataset purge checks to return 409 if the target version
or dataset is referenced by any semantic model (`data_connection_id` equals
`__workspace_datasets__` and `base_table` is a generated table identifier).
Do not cascade-delete models.

**Verify**: `bun test src/connectors/connector.test.ts` → synthetic source is
visible to every same-org member, denied cross-org, not stored in
`data_connections`, and never preferred over a real DB; dataset-backed model
scope validation and purge reference guards pass.

### Step 2: Add a published-dataset SQL catalog and rewrite

Create `workspace-dataset-query.ts` with a pure catalog builder and SQL rewrite
based on the allowlist model in `uploads-query.ts`. Unlike uploads, this catalog
is org-wide and contains only ready datasets/versions passing `canView`.
Centralize `datasetVersionStorageKey` in `src/lib/workspace-dataset-keys.ts` and
use it from both Plan 002's `datasets.ts` and this module to validate stored
keys. Use canonical table names
`ds_<dataset-uuid-with-hyphens-removed>_v<version-number>`; support the fixed
`datasets.<canonical-name>` form for Explorer SQL. Rewrite only exact table
references to allowlisted Parquet readers. Preserve literals/comments and
reject raw S3/HTTP URLs, external DuckDB readers, unknown names, purging/purged
versions, and every URI outside the authorized catalog. Keep positional bind
parameters unchanged.

**Verify**: `bun test src/api/workspace-dataset-query.test.ts` → allowlisted
single/multi-table queries rewrite; spoofed IDs, wrong org, invalid stored keys,
non-published versions, raw paths, unknown tables, and side-effecting/external
scalar function calls reject.

### Step 3: Integrate model CRUD and metadata/explorer paths

Allow the virtual source ID only in the dedicated source resolver. Require
`base_table` to be the canonical generated table name and resolve/pin its exact
ready dataset version. Return only the display name and standard connection
metadata to the Console. Add local metadata responses for the virtual source:
the fixed `datasets` database, current-version tables for Explorer, columns
from the stored schema, and a capped sample through the same governed dataset
query executor. Keep all other model validation unchanged. Add lineage edges
from dataset/version to model and block purge while any model references the
target version.

**Verify**: `bun test src/api/semantic-models.test.ts src/api/datasets.test.ts src/api/workspace-dataset-query.test.ts`
→ a workspace member can model a visible dataset/version; hidden/foreign or
purged versions reject; purge of a referenced model version returns 409;
ordinary connection behavior is unchanged.

### Step 4: Route executed SQL through the governed connector path

Implement the special branch in central `queryConnector` so existing callers
(Explorer SQL, metrics/charts, dashboard refresh, Agent SQL, SLayer-compiled
SQL) get the same authorization/rewrite behavior without one-off branches per
feature. Add a special `queryConnectorMetadata` branch for the virtual source;
never send the internal catalog as metadata URL parameters. Build Connector
`parameters` from Gateway's MinIO environment at the final call only. Preserve
row limits, parameter binding, query audit records, timeouts, and model
permissions. SLayer remains compile-only; never ask it to execute queries.

**Verify**: `bun test src/api/workspace-dataset-query.test.ts src/api/slayer.test.ts src/api/metrics.test.ts src/api/explorer.test.ts src/api/tenant-isolation-matrix.test.ts`
→ compiled SLayer SQL and metric/dashboard paths execute through Connector;
query assets are audited; unauthorized datasets never reach Connector; existing
`__uploads__` behavior remains unchanged.

### Step 5: Run whole Gateway gates

**Verify**: `bun test --isolate` exits 0; `bun run typecheck` emits exactly the
13 pre-existing `TS2591` errors documented in `AGENTS.md`, with no new errors
in changed files.

## Test plan

- Workspace member list/detail/query and cross-workspace denial.
- A datasets-only workspace can query its sole Workspace dataset as the
  no-real-connection fallback; with multiple visible sources, tools require an
  explicit `dataConnectionId`.
- Only ready published versions are addressable; incomplete/purging versions
  are rejected.
- Version pinning remains stable across republish; version deletion is rejected
  while any semantic model references it, even when the version is not current.
- Cross-file joins execute only if every source belongs to the caller's visible
  catalog.
- Virtual source never outranks a real database connection or leaks into CRUD
  mutation; no credentials/catalog/key appear in client responses.
- Existing `__uploads__` tests remain unchanged and pass.
- Connector query receives no arbitrary object key or credential from client input.
- Connector errors for this virtual source never expose rewritten S3 URIs, object
  keys, or raw SQL exception text.

## Done criteria

- [ ] A workspace member can select “Workspace datasets” when building a model.
- [ ] Virtual source is treated as org-scoped for model scope checks without
  creating a fake data-source permission row.
- [ ] SLayer compiled queries on a dataset execute through Gateway governance.
- [ ] Every table reference resolves to a ready version from the authorized
  workspace catalog; all others fail closed.
- [ ] `__uploads__` stays user-scoped and its behavior is unchanged.
- [ ] Purging a dataset/version referenced by a semantic model returns 409;
  no models are silently cascaded or repointed.
- [ ] `bun test --isolate` exits 0; typecheck has no errors beyond the 13
  documented TS2591 baseline.
- [ ] No files outside Scope are modified.

## STOP conditions

- Existing query execution paths cannot route the synthetic source without
  weakening regular data-source authorization.
- Dataset version pinning cannot be stored without changing a public response
  contract; design the migration before proceeding.
- A SLayer compiler request would need to contain MinIO credentials or execute
  SQL itself.

## Maintenance notes

Dataset table-name rewriting is a tenant boundary, not just SQL convenience.
Keep the catalog construction, table rewrite, and URI allowlist in one module;
do not add an alternate raw-S3 path in `query.ts`, `slayer.ts`, or dashboard code.

## Execution review — 2026-11-05

Implemented in isolated worktree `/tmp/opencode/chainlake-gateway-003`, branch
`feature/workspace-dataset-slayer-003`, with commits `3a7c894` and `00c54f4`.
The security follow-up adds a scalar-function denylist and sanitizes Connector
errors so rewritten S3 URIs/object keys do not reach clients or query history.

Independent verification:

- Targeted connector/catalog/model/route tests → 95 passed.
- `bun test --isolate` → 1098 passed, 0 failed.
- `bun run typecheck` → exactly the 13 documented `TS2591` baseline errors in
  unchanged files; no errors in changed files.
- `git diff --check 5e96818..HEAD` → clean; changed files are within Scope and
  the worktree is clean. The original Gateway checkout remains unchanged; no
  commit was merged or pushed.
