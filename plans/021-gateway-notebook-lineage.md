# Plan 021: Gateway notebook run route + version lineage persistence

> **Executor instructions**: This plan changes only `chainlake-gateway`.
> It depends on Plan 020 (connector `POST /data-prep/notebook/run` merged
> and deployed). Step 0 gates on that. Follow steps in order; run every
> verification. STOP conditions are hard. When done, update the status row
> in `chainlake-console/plans/README.md`.
>
> **Drift check (run first)**: `git -C ~/repos/chainlake-gateway diff --stat 62e6660..HEAD -- src/api/datasets.ts src/index.ts src/api/tenant-isolation-matrix.test.ts migrations/0061_workspace_datasets.sql migrations-pg/0001_init.sql src/connectors/connector.ts`
> On mismatch with "Current state" excerpts, treat as STOP.

## Status

- **Priority**: P2
- **Effort**: M
- **Risk**: MED — migration + new route; publish path touched (additive only)
- **Depends on**: Plan 020 merged to connector `main` **and deployed**
  (Gateway calls the live connector origin)
- **Category**: direction
- **Planned at**: Gateway `62e6660`, 2026-11-12
- **Repository root**: `~/repos/chainlake-gateway`

## Why this matters

The Console records notebook provenance (cell hashes + metric) only in
browser localStorage (`chainlake-console/.../notebook-lineage.ts`, labeled
browser-local) because versions have nowhere to store it. Persisting
lineage server-side makes it visible to the whole workspace and lets gold
tables bind metrics accountably.

## Current state

- Routes (`src/api/datasets.ts:629-652`, registered `src/index.ts:511-513`):
  `GET/POST /api/datasets`, `POST /profile|/preview`, `GET
  /datasets/:id/versions/:vid` (`getVersion :477-485`), `POST
  /datasets/:id/versions` + `POST /api/datasets` (`publish :290-445`),
  purge-request + DELETEs. Matrix bucket `/^\/api\/datasets(\/|$)/`
  already covers new sub-routes (no matrix change needed here).
- `publish` (`:290-445`): `Idempotency-Key` required + `existingRun`
  dedupe (`:279-288`); `parseSources` (`:99-120`, ≤8, alias regex,
  `upload|dataset_version`); `parseSql` (`:122-124`, ≤100k);
  `resolveSources` (`:147-191`, caller-owned ready uploads, visible ready
  dataset versions, canonical storage keys); version numbering
  `MAX(version_number)+1` (`:370-372`); storage key
  `derived/<w_hex>/datasets/<id>/versions/<vid>/data.parquet`
  (`src/lib/workspace-dataset-keys.ts`); run row `building` (`:382-385`,
  409 on race); version row `transform_sql, source_refs_json,
  schema_json='[]', row_count=0, size_bytes=0, sha256='',
  status='building'` (`:393-397`); `callConnector(env,'materialize',{inputs,
  sql,destination_key},key)` (`:406`); 3-way `env.DB.batch` commit
  (`:424`); returns `{runId,datasetId,versionId,versionNumber,
  status:'ready',replayed:false}` (`:426`). Failure: exact-key S3 delete,
  failed statuses, `safeErrorSummary` fixed string (`:126-130`).
- `callConnector` (`:193-214`): origin
  `CONNECTOR_ORIGIN||https://connector.example.com`
  (`src/connectors/connector.ts:13`), headers from `headersFn` (`:477-491`,
  `X-Internal-Token` + CF-Access), `POST {origin}/data-prep/{...}` with
  `Idempotency-Key`, `AbortSignal.timeout(45_000)` (`:203`), throw/non-ok →
  `null` (`:205-208`).
- Versions table has **no metadata column**:
  `migrations/0061_workspace_datasets.sql:21-39`
  `(id,dataset_id,org_id,version_number,storage_key,transform_sql,
  source_refs_json,schema_json,row_count,size_bytes,sha256,status,
  created_by,created_at)`; pg rollup `migrations-pg/0001_init.sql:1377-1395`
  (keep both in sync per AGENTS.md). Tables:
  `workspace_datasets`, `workspace_dataset_versions`,
  `workspace_dataset_runs` (`0061:5-70`).
- Version read: `getVersion` (`:477-485`) → `publicVersion` (`:226-242`)
  `{id,datasetId,versionNumber,schema,schemaTruncated,rowCount,sizeBytes,
  sha256,status,createdBy,createdAt}`; `getDataset` (`:447-458`) embeds
  `versions[]`.
- Metrics: `GET /api/metrics` (`index.ts:462` → `handleMetrics :908-920`),
  `listMetrics` (`metrics.ts:1151-1172`), item `toClient` (`:853-868`).
- Tests: `src/api/datasets.test.ts:1-107` (`bun:sqlite` + `applyMigrations`,
  `actor`, `request`, `__setDatasetFetchForTests` `:120-125`,
  `__setDatasetS3ClientForTests` `:94-100`).

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Types | `bun run typecheck` | exactly the 13 pre-existing TS2591 errors; zero new |
| Tests (touched) | `bun test src/api/datasets.test.ts src/api/tenant-isolation-matrix.test.ts` | all pass |
| Full suite | `bun test --isolate` | exit 0 (environmental flakes ledgered, never weakened) |

## Scope

**In scope**:
- `migrations/0062_version_lineage.sql` (new) + `migrations-pg/0001_init.sql`
  (sync the new columns)
- `src/api/datasets.ts` (publish lineage accept/persist, version read
  surfacing, notebook-run route)
- `src/api/datasets.test.ts` (extend: lineage round-trip, notebook-run
  proxy incl. connector-stub per-cell payloads, isolation)
- Connector-stub helpers only if the existing `__setDatasetFetchForTests`
  cannot express the new endpoint (prefer reuse)

**Out of scope**:
- New tables, permission-model changes, metric-creation flows
- Changing materialize semantics, caps, or cleanup behavior
- Console changes (it will adopt the server fields when present)
- Connector code (Plan 020)

## Git workflow

- Branch from `main` tip: `feature/gateway-021-notebook-lineage`
- One commit per step; do NOT push/merge without explicit order.

## Steps

### Step 0: Gate on Plan 020 deployed

Verify connector `main` contains the 020 endpoint and the deployed
connector origin serves `POST /data-prep/notebook/run` (firmware check
against staging, or the 020 merge commit + deploy record). Record the
connector SHA. If absent, STOP.

**Verify**: recorded connector SHA; staging probe (or deploy record).

### Step 1: Migration for version lineage

Add nullable `lineage_json TEXT` to `workspace_dataset_versions` (stores
`{cell_hashes: string[], metric_id: string|null}`), new file
`migrations/0062_version_lineage.sql` (`ALTER TABLE ... ADD COLUMN`),
and mirror the column in `migrations-pg/0001_init.sql` (same table block
`:1377-1395`, AGENTS.md sync rule). No backfill (existing versions read
as `null` lineage).

**Verify**: migration applies on sqlite harness + pg rollup parses;
existing dataset tests green.

### Step 2: Publish accepts + persists lineage (additive, fail-closed)

Extend publish body parsing with optional `cell_hashes?: string[]`
(≤20, each 1..64 chars `[a-f0-9]`) and `metric_id?: string`. Validate:
unknown metric id (not visible to the org via the `listMetrics` path) →
400 (fail-closed, mirroring saved-query stale-connection handling);
malformed hashes → 400. Persist `lineage_json` on the version INSERT
(`:393-397`); idempotent replay returns the stored lineage. Do NOT change
materialize args, caps, or commit guards.

**Verify**: `bun run typecheck` parity; new tests: lineage round-trips
publish→get; bad metric → 400; replay preserves lineage.

### Step 3: Surface lineage on version reads + notebook-run route

`publicVersion` gains `cellHashes: string[] | null, metricId: string |
null` (metric *name* resolved via the metrics read path for display;
name lookup failure → id only, never 500). Add `POST
/api/datasets/notebook/run` (rides the existing matrix bucket): validate
`{inputs-ref, cells}` with the same `parseSources`/per-cell SQL limits as
publish, forward to connector `POST /data-prep/notebook/run` with a
**longer timeout than 45s** (ordered cells; use 300s) + `Idempotency-Key`
passthrough, return the connector per-cell payload verbatim on success,
502 with `safeErrorSummary` on failure. No persistence (dry-run unless a
destination is supplied — and this route never supplies one).

**Verify**: version read includes lineage; notebook-run proxies per-cell
payloads; unknown metric/connection fails closed; full suite green.

## Test plan

- Migration up/down on the sqlite harness; pg rollup syntax check.
- Publish with/without lineage; invalid metric → 400; replay idempotent.
- Version read: lineage present for new versions, `null` for old ones.
- Notebook-run: connector stub returns per-cell payload → proxied
  verbatim; connector null → 502 fixed-string; cross-org inputs rejected
  by existing `resolveSources` (no new holes).
- Matrix suite green (no new bucket needed).

## Done criteria

- [ ] Versions persist `{cell_hashes, metric_id}`; reads surface them;
  old versions read `null`.
- [ ] `POST /api/datasets/notebook/run` proxies ordered cells with
  per-cell results; dry-run writes nothing.
- [ ] Console can drop its localStorage lineage for server fields (follow-up,
  not this plan).
- [ ] All gates pass; scope respected.

## STOP conditions

- Plan 020 not deployed — stop (no stubbed "fake run" implementation).
- Persistence needs anything beyond a nullable JSON column — stop and
  re-scope (no new tables in this plan).
- Any touched-suite failure not provably environmental — stop.

## Maintenance notes

- Console follow-up: prefer server `cellHashes/metricId` over localStorage
  when present (keep localStorage as offline fallback, clearly labeled).
- If per-cell caps need tuning, the connector owns them (Plan 020); the
  Gateway only validates shape limits.
