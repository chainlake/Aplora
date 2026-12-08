# Plan 006: Validate formulas on write and support time-grained SLayer metrics

> **Executor instructions**: This plan changes Gateway and Console only. SLayer
> REST already accepts `time_dimensions`; do not modify the SLayer source or
> attempt to emulate DAX.
>
> **Drift check**: `git -C ~/repos/chainlake-gateway diff --stat b990a65..HEAD -- src/api/metrics.ts src/api/slayer.ts src/api/metrics.test.ts src/api/slayer.test.ts` and `git -C ~/repos/chainlake-console diff --stat e4eadc26..HEAD -- src/features/models src/features/dashboards src/locales`

## Status

- **Priority**: P2
- **Effort**: M
- **Risk**: MED — query request/response shapes are consumed by saved charts and Agent tools.
- **Execution status**: DONE — reviewed in isolated Gateway and Console
  worktrees; merge remains the maintainer's decision.
  Gateway: `/tmp/opencode/chainlake-gateway-006`, branch
  `feature/slayer-formula-timegrain-006`, commit `928ddd5`, based on Gateway
  `main` `b990a65`. Console: `/tmp/opencode/chainlake-console-006`, branch
  `feature/console-formula-timegrain-006`, commit `faf363a0`, based on Console
  `main` `e4eadc26`.
- **Depends on**: none
- **Category**: correctness
- **Planned at**: Gateway `b990a65`, Console `e4eadc26`, SLayer `7a154ff5`, 2026-11-05 (re-based after Plans 001–005 merged to `main`)

## Why this matters

The formula engine is already present, but Gateway persists a formula after
only checking length, so invalid measures fail later when used. Formula-backed
or joined-field metric queries also reject `timeGrain`, preventing common
monthly/quarterly chart queries. Validate formula syntax at creation/update and
pass explicit SLayer `time_dimensions` through the Gateway contracts. This is
an integration improvement, not a DAX-engine project.

## Current state

- `chainlake-gateway/src/api/metrics.ts:1080-1150` saves formula text after a
  length check; it is only validated at compile time.
- `src/api/metrics.ts:515-529,569-573` routes formula/joined metrics through
  SLayer but rejects `timeGrain` on that path.
- `src/api/slayer.ts:155-177,191-235` defines `SlayerCompileInput` and sends
  `dimensions`, measures, filters, limit, and order to SLayer; add
  `time_dimensions`.
- `src/api/slayer.ts:977-985,1033-1049` parses and compiles `/api/slayer/query`
  but the body has no time dimensions.
- `slayer/slayer/api/server.py:59-79` accepts `time_dimensions` in the REST
  request. `slayer/slayer/core/query.py:787-823` defines its dimension and
  granularity shape.
- `chainlake-console/src/features/models/components/semantic-tab.tsx:102-149`
  previews/trial-runs measures, dimensions and limit but no time dimensions.
- `chainlake-console/src/features/models/components/metric-form-dialog.tsx:120-160`
  validates formula length locally and surfaces Gateway errors.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Gateway tests/types | `bun test --isolate` and `bun run typecheck` | Tests exit 0; typecheck shows only the 13 pre-existing TS2591 baseline errors |
| Console gates | `npm run build && npm run lint && npm run test:unit && npm run lint:tokens` | All exit 0; token count does not grow (`typecheck` is parity-with-`main`: 15 pre-existing errors, zero new) |

## Scope

**In scope**:
- Gateway: `src/api/metrics.ts`, `src/api/slayer.ts`, colocated metrics/SLayer tests
- Gateway Agent `slayer_query` tool schema + tests (`src/agents/tools.ts`,
  `src/agents/tools.test.ts`) only for the optional time-dimension shape
- Console: model semantic query types/services/components/tests, model/chart
  time-grain controls where the existing chart contract uses `timeGrain`, and
  `src/locales/en.json` / `zh.json`

**Out of scope**:
- `slayer/` source changes; new formulas or custom aggregation implementation
- DAX compatibility, row context, implicit filter-context behavior
- Formula editor redesign beyond discoverability/help needed for time grain
- Database migration or formula field size changes

## Steps

### Step 1: Validate formula measures before persistence

Add a pure/helper path for a candidate metric that converts the existing model
and candidate measure into a stateless SLayer model document, then calls the
sidecar with `dry_run: true` and a one-row limit. Run it on create and whenever
PATCH changes a non-empty formula. Do not execute warehouse SQL. Preserve
legacy simple metrics without requiring SLayer availability. If SLayer is
unavailable for a formula write, return a clear 503 and do not persist.

**Verify**: `bun test src/api/metrics.test.ts` → valid compound formula saves;
malformed/unknown-column formula rejects and creates/updates no row; simple
metric path remains operational when SLayer is unavailable.

### Step 2: Extend the SLayer compile contract with time dimensions

Add an optional typed `timeDimensions` field to `SlayerCompileInput` and send it
as `time_dimensions` in `/query`. Parse/validate the equivalent request field
in `handleSlayerQuery`. Accept only a model-declared time column and supported
granularity; do not accept arbitrary SQL expressions as dimension names.
Keep response columns and generated SQL handling unchanged.

**Verify**: `bun test src/api/slayer.test.ts` → mocked request body contains
the expected `time_dimensions`; missing/undeclared time column and invalid
granularity fail before query execution.

### Step 3: Route formula metric `timeGrain` into SLayer

Replace the current `timeGrain` rejection in `buildSlayerQuerySpec` with a
`time_dimensions` entry using the model's declared `timeColumn`. Preserve the
simple SQL builder path. Define deterministic behavior if callers already
provide an explicit time dimension: reject conflicting duplicate definitions
rather than silently selecting one. Ensure dashboard/query response keys still
match chart axis fields.

**Verify**: `bun test src/api/metrics.test.ts src/api/dashboard-refresh.test.ts`
→ formula metric monthly query compiles and refreshes; simple metrics retain
their prior SQL and output keys.

### Step 4: Surface time dimensions in semantic preview and Agent query

Extend Console service/types and the Semantic tab with a time dimension/grain
selection only when the model declares a time column. Extend Agent tool schema
and description to accept the same constrained shape. Add English/Chinese
translations. Preserve all old requests by making fields optional.

**Verify**: Console unit tests assert request shape and options; Gateway tests
assert Agent input is validated. Run the full Gates table.

## Test plan

- Formula create/update validation uses mocked SLayer contract and never
  executes source SQL.
- Formula syntax failure and sidecar outage leave stored rows unchanged.
- Simple metrics continue to work with SLayer unavailable.
- Time-dimension request contract, allowed granularity, unknown column,
  conflicting dimensions, and date-range serialization.
- Formula metric time-grain compile, execute, chart key mapping, and saved
  dashboard refresh.
- `slayer_query` tool supports the same optional time dimension without
  accepting arbitrary identifiers.
- en/zh locale key parity and token lint.

## Done criteria

- [x] Invalid formulas cannot be persisted through create or update.
- [x] Formula-backed metrics can use the model's declared time column and
  supported granularity.
- [x] Simple metric SQL and existing response shapes remain backward compatible.
- [x] No SLayer source or DAX semantics are added.
- [x] All Gateway and Console commands in the table pass.
- [x] No files outside Scope are modified.

## Execution review — 2026-11-05

Gateway (commit `928ddd5`, independently re-verified):
`bun test --isolate` → 1138 passed, 0 failed; `bun run typecheck` → exactly
the 13 documented TS2591 baseline errors, none in changed files; `git diff
--check` clean; changed files are `src/api/metrics.ts`, `src/api/slayer.ts`,
`src/agents/tools.ts` plus colocated tests.

Console (commit `faf363a0`, worktree `/tmp/opencode/chainlake-console-006`):
`npm run build` → exit 0; `npm run lint` → no findings in changed files;
`npm run test:unit` → 150 passed (147 baseline + 3 new `slayer-time`
tests); `npm run lint:tokens` → baseline unchanged; `tsc` error set
identical to `main` (15 pre-existing, zero new); `e2e/slayer-time-grain.spec.ts`
(new, asserts the wired `timeDimensions` request shape) passes on
chromium-1280/768/390; `e2e/slayer-phase34.spec.ts` + `e2e/batch3-model-delete.spec.ts`
pass on 1280 (one transient click-timeout on a re-run, green on retry).
Visual self-check at 1280 light via the e2e failure/success screenshots;
dark + full matrix recorded as manual follow-up per DESIGN §7.

STOP-condition disposition: the SLayer source contract at pinned `7a154ff5`
accepts `time_dimensions` (functional `gran(col)` or `{dimension,
granularity}`; grains second…year), and the Gateway only sends the
day|week|month|quarter|year subset — no deployed-image concern found.
No warehouse execution was added to validation (dry_run compile only), and
chart result keys (`metric_value[_N]`) are untouched.

## STOP conditions

- Installed/pinned SLayer image does not accept `time_dimensions` despite the
  source contract in the checked-out SLayer repo; verify deployed image contract
  before changing callers.
- Formula validation needs to execute a warehouse query rather than dry-run
  compilation.
- Existing saved chart result keys cannot be preserved; design a compatibility
  migration before proceeding.

## Maintenance notes

New formula functions belong to SLayer, while Gateway owns request validation,
tenant/model resolution, SQL governance, and execution. Keep these boundaries
separate and retain contract tests whenever the pinned sidecar version changes.
