# Plan 004: Give the Agent governed data-preparation tools

> **Executor instructions**: This plan changes only `chainlake-gateway` Agent
> code/tests. Tools call Gateway handlers/services, never Connector or MinIO
> directly.
>
> **Drift check**: `git -C ~/repos/chainlake-gateway diff --stat 00c54f4..HEAD -- src/agents/tools.ts src/agents/profiles.ts src/agents/tools.test.ts src/agents/profiles.test.ts`

## Status

- **Priority**: P1
- **Effort**: M
- **Risk**: HIGH — agent-authored transforms can publish workspace-wide data.
- **Execution status**: DONE — reviewed in an isolated Gateway worktree; merge
  remains the maintainer's decision.
- **Depends on**: Plans 001, 002, and 003
- **Category**: direction
- **Planned at**: Gateway `00c54f4`, 2026-11-05

## Why this matters

The existing Agent can query uploaded files through DuckDB and define semantic
models/metrics, but it has no safe workflow to profile a file, draft a cleaning
or join query, preview the result, and publish it as a workspace dataset. These
tools make that workflow possible without granting the model direct storage or
write access. Dataset publication is workspace-wide, so the Agent must clearly
distinguish a preview/draft from a published asset.

## Current state and conventions

- `src/agents/tools.ts` invokes API handlers directly with the authenticated
  identity. Plan 002 accepts `sources: [{id, kind:'upload', fileId, sheet?} |`
  `{id, kind:'dataset_version', datasetId, versionId}]`; do not use the obsolete
  `sourceIds` contract.
- Saved, non-ephemeral table uploads are discoverable through
  `handleKnowledge` → `GET /api/knowledge/files?kind=table&limit=...`. The
  handler scopes rows to `(org_id, user_id)` and excludes ephemeral uploads by
  default; return only `fileId`, name, sheet names, and bounded metadata.
- `handleDatasets` implements `GET /api/datasets`, `POST
  /api/datasets/profile`, `POST /api/datasets/preview`, `POST /api/datasets`,
  and `POST /api/datasets/:id/purge-request`. Dataset list results contain
  visible ready datasets and ready version metadata but never object keys.
- `src/agents/tools.ts:820-941` shows semantic writer tools using existing
  handlers and returning explicit announcements.
- `src/agents/tools.ts:2172-2175` registers tool descriptions and categories.
- `src/agents/profiles.ts:22-38` defines semantic-layer instructions and
  source-specific guidance.
- `src/agents/service.ts` enforces navigation/substantive budgets and wraps
  tool calls for audit.
- `src/agents/tools.test.ts` and `src/agents/profiles.test.ts` are the colocated
  test patterns. Tests use mock Connector/LLM responses, not real LLM calls.

## Proposed tool contract

Add tools through existing `createTool`/audit wrappers:

- `list_workspace_datasets({q?, limit?})`
- `list_data_prep_sources({q?, limit?})` — list the caller's saved table uploads
  (ephemeral uploads excluded) and visible workspace datasets/versions.
- `profile_data_source({sources})` — calls profile for structured references
  returned by discovery; upload refs include `fileId` and optional sheet name,
  dataset refs include `datasetId` and `versionId`.
- `preview_data_transform({sources, sql})` — dry-run only, capped rows.
- `publish_data_transform({name, sources, sql, description?})` — revalidates
  the exact query, creates a version/run, materializes through Gateway, and
  returns the new dataset ID/version/schema/row count.
- `request_dataset_purge({datasetId, versionId?})` — creates a time-limited
  confirmation request only; it never deletes data.

Call the Plan 002 public Gateway handlers in-process through `handleDatasets`
and `handleKnowledge` under the current user identity, preserving their
authorization/validation and Connector orchestration. Tool arguments may
identify sources only with structured references returned from discovery;
never accept a bucket, key, source URI, destination key, or S3 credential from
the model. Publish must use the same `sources` and exact SQL supplied to
preview, and a fresh unique `Idempotency-Key` for that publish invocation.

`publish_data_transform` is substantive and shares the current budget. Profile,
list, and preview should be classified according to existing tool governance;
do not add unlimited tool loops. The model-facing prompt must say: inspect first,
preview before publishing, disclose excluded/dropped rows and type assumptions,
publish only on explicit user intent, and never claim that a preview is saved.
The maintainer confirmed that a clear user request to publish/save is the
authorization for `publish_data_transform`; no second publish-confirmation UI is
required. The separate tool and prompt must still prevent publication on a
draft-only or preview-only request.

For purge, show a pending confirmation request in the tool result. The UI will
render the shared `ConfirmDeleteDialog` (Plan 005); only the user's confirmed
UI action calls the one-time confirmation endpoint from Plan 002. Do not add a
tool that directly invokes the final DELETE.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Agent tests | `bun test src/agents/tools.test.ts src/agents/profiles.test.ts src/agents/tool-scoping.test.ts` | All targeted tests pass |
| Full tests | `bun test --isolate` | Exit 0 |
| Types | `bun run typecheck` | Exactly the 13 pre-existing TS2591 errors; no new errors |

## Scope

**In scope**:
- `src/agents/tools.ts`, `src/agents/profiles.ts`
- `src/agents/tools.test.ts`, `src/agents/profiles.test.ts`
- `src/agents/service.ts` and `src/agents/tool-scoping.test.ts` only to ensure
  action-shaped data-preparation requests are not narrowed to navigation tools
- `src/api/tenant-isolation-matrix.test.ts` only if a new endpoint is added

**Out of scope**:
- Direct Connector calls from Agent code
- MinIO client access in `src/agents/`
- Auto-purge, row-level delete, or silent publication
- Console tool-call rendering (Plan 005)
- Changes to model/metric permissions or substantive-call budget defaults

## Steps

### Step 1: Add read-only dataset discovery and profiling tools

Call the Plan 002/003 Gateway service functions under the current user identity.
Return only metadata and bounded samples. Ensure profiling another user's raw
upload is rejected; a published org dataset may be profiled by any workspace
member.

**Verify**: targeted tests → file ownership and workspace dataset visibility are
asserted for both owner and non-owner same-org users.

### Step 2: Add preview and publish tools

Preview must have no persistence side effect. Publish must call the same
validator/preview path with exact arguments before materialization, persist an
audit trail, and return the created dataset announcement. On any validation or
materialization failure, do not create a ready dataset or publish a partial
version.

**Verify**: targeted tests → successful publish returns one ready version;
invalid SQL, failed Connector, or unauthorized input creates no ready dataset.

### Step 3: Add staged purge request and prompt rules

Create the confirmation request through the Gateway API; no delete occurs in
the Agent tool handler. Add English-only model-facing descriptions following
`chainlake-gateway/AGENTS.md:21-35`. Explain that the Console confirmation is
required and include the dataset/version name in the result.

**Verify**: targeted tests → purge tool creates a pending confirmation and does
not call S3 deletion; prompt tests assert preview-before-publish and no direct
purge claims.

### Step 4: Integrate auditing/category tests and run all gates

Ensure every invocation goes through `createTool`, records input/output
summaries without row contents/secrets, and respects the existing budget.

**Verify**: `bun test --isolate` exits 0; `bun run typecheck` has only the 13
documented TS2591 baseline errors.

## Test plan

- List/profile caller's own uploads and any visible workspace dataset.
- Reject another member's raw upload even though the output dataset will be org-wide.
- Preview returns capped metadata/rows and writes nothing.
- Publish uses validated inputs and fails atomically on Connector errors.
- Prompt instructs the Agent not to publish based only on a preview.
- Purge tool creates confirmation only; expired/replayed confirmation is denied
  by the Gateway API.
- Audit logs omit raw rows, credentials, and object keys.

## Done criteria

- [x] Agent can list/profile, preview, publish, and request purge using Gateway
  APIs only.
- [x] Published dataset result explicitly says workspace members can access it.
- [x] Purge tool cannot delete without a separate confirmed UI request.
- [x] Existing substantive-call budget and deterministic test strategy remain.
- [x] `bun test --isolate` exits 0; typecheck has no errors beyond the 13
  documented TS2591 baseline.
- [x] No files outside Scope are modified.

## STOP conditions

- If product policy changes to require a separate publish-confirmation UI, stop
  before enabling publication until that confirmation flow is available. Current
  maintainer policy accepts an explicit user publish/save request.
- Tool result needs to expose a raw object key or connector credential.

## Maintenance notes

Any new source operation must preserve the distinction between per-user raw
uploads and org-scoped published datasets. Review Agent tool categories and
output summaries whenever a new mutating data-prep operation is added.

## Execution review — 2026-11-05

Implemented in `/tmp/opencode/chainlake-gateway-004`, branch
`feature/agent-data-prep-004`, commit `b990a65`, based on Plan 003 commit
`00c54f4`. The maintainer
confirmed explicit user intent to publish is sufficient; a second publish UI
confirmation is not required. Purge remains staged behind Console confirmation.

Independent verification:

- Agent tool, prompt, and tool-scoping tests → 93 passed.
- `bun test --isolate` → 1112 passed, 0 failed.
- `bun run typecheck` → exactly the 13 documented TS2591 baseline errors in
  unchanged files; no errors in changed files.
- `git diff --check` → clean; six changed files are within the updated scope,
  and the worktree is clean after commit. Original Gateway `main` is unchanged;
  no merge or push was performed.
