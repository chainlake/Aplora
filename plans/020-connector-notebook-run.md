# Plan 020: Connector single-connection multi-cell notebook runner

> **Executor instructions**: This plan changes only `chainlake-connector`.
> Read `AGENTS.md` first (guard rails + quality gates). Never weaken
> `tests/test_execute_whitelist.py` or the `/connectors/execute` read-only
> contract. If any STOP condition occurs, stop and report. When done, update
> the status row in `chainlake-console/plans/README.md`.
>
> **Drift check (run first)**: `git -C ~/repos/chainlake-connector diff --stat e0df33d..HEAD -- src/chainlake_connector/main.py src/chainlake_connector/files/transform.py src/chainlake_connector/files/s3.py tests/test_files_transform.py tests/test_execute_whitelist.py`
> On mismatch with "Current state" excerpts, treat as STOP.

## Status

- **Priority**: P1
- **Effort**: M
- **Risk**: MED — new endpoint reusing audited guards; no existing path changed
- **Depends on**: none (Gateway Plan 021 consumes this)
- **Category**: direction
- **Planned at**: Connector `e0df33d`, 2026-11-12
- **Repository root**: `~/repos/chainlake-connector` (Python 3.11+/FastAPI, `.venv/bin/python -m pytest`)

## Why this matters

Notebook "Run all" needs ordered cells sharing one DuckDB session (later
cells see earlier cells' TEMP objects) with per-cell timing/rows/error and
abort. Today both paths are single-statement, single-request, no cross-call
session: `/connectors/execute` examines only the first statement
(`rdbms.py:177`) and the transform path rejects `len(statements) != 1`
(`transform.py:227-228`, locked by `tests/test_files_transform.py:75-77`).
Without this endpoint the Gateway cannot offer notebook runs.

## Current state

- `POST /connectors/execute` (`main.py:452-526`): prefix gate
  SELECT/WITH/DESCRIBE/SHOW (`:459-466`) + DuckDB-S3 blocklist
  (`COPY..TO / INSTALL / LOAD / CREATE SECRET / SET / ATTACH / DETACH /
  CALL / PRAGMA`, `main.py:266-294`), `sqlparse(...)[0].get_type()`
  (`rdbms.py:177`), `session=` param only to share S3 preamble
  (`rdbms.py:154-164`), stateless `from_config → run → close` per request
  (`main.py:494-519`), `NullPool` = fresh `:memory:` (`rdbms.py:100`).
  **Do not touch**: `tests/test_execute_whitelist.py` + AGENTS.md "do not
  weaken".
- `POST /data-prep/profile|preview|materialize` (`main.py:388-414` →
  `files/transform.py`): `validate_transform_sql` (`:209-275`) — sqlglot
  parse, exactly 1 statement, must be `Select|SetOperation`,
  `_FORBIDDEN_NODES` incl. `Create/Copy/Attach/Transaction`
  (`:53-58`), table allowlist → private `__cl_src_N` CTEs (`:254-275`).
  `_run_bounded` (`:457-497`): fresh `duckdb.connect()`
  (`files/parse.py:158-161`), `configure_s3`, `threading.Timer
  (MAX_OPERATION_SECONDS=30)` + `conn.interrupt()`, `conn.close()` in
  `finally`. Guards (`:35-46`): `MAX_INPUT_BYTES 25MB`, `MAX_PREVIEW_ROWS
  200`, `MAX_OUTPUT_ROWS 1M`, `MAX_OPERATION_SECONDS 30`,
  `MAX_MATERIALIZED_BYTES 256MB`, `MAX_SOURCE_COUNT 8`.
- Writes live only in `materialize`: `CREATE TEMP TABLE __cl_output ...
  LIMIT MAX+1` then `COPY __cl_output TO '<s3 url>' (FORMAT PARQUET)` on
  the same connection (`:659-680`); destination strictly
  `derived/.../datasets/.../versions/.../data.parquet`
  (`:49-51,278-288`); exact-key cleanup on failure (`:709-715`).
- S3: `files/s3.py` (`ensure_http_loads`, secrets, `configure_s3`
  `:117-135`); `files/objects.py:1-6` MinIO only for stat/sha/remove.
- No session handle escapes any path; no per-cell timing/rows/error/abort
  contract; `row_count_estimate` stub `None` (`:618`).

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Focused tests | `.venv/bin/python -m pytest tests/test_files_notebook_run.py tests/test_files_transform.py tests/test_execute_whitelist.py -q` | All pass |
| Full suite | `.venv/bin/python -m pytest tests/ -q` | Exit 0 |
| Frozen sync (if deps change — avoid) | `uv sync --frozen --python 3.12 --extra duckdb --extra files --extra web --extra pinot` | Exit 0 |

## Scope

**In scope**:
- New `POST /data-prep/notebook/run` handler in `main.py` (next to
  `:388-414`) + new module `files/notebook.py` (or `transform.py`
  extension) + `tests/test_files_notebook_run.py` (new)
- Reuse only: `validate_inputs`, per-cell `validate_transform_sql`,
  `validate_destination_key`, `configure_s3`, `_run_bounded` pattern,
  exact-key cleanup, `Idempotency-Key` passthrough

**Out of scope**:
- Any change to `/connectors/execute`, the whitelist, or
  `test_execute_whitelist.py` (fail the plan before touching these)
- Persistent sessions across HTTP requests, scheduling, multi-tenancy
- New connector dependencies (`uv.lock` untouched)

## Git workflow

- Branch from `main` tip: `feature/connector-020-notebook-run`
- One commit per step; do NOT push/merge without explicit order.

## Steps

### Step 1: Contract + validation first (no execution yet)

Define request: `{inputs: [{source_id,bucket,key,mime}] (≤8, same
allowlist as transform), cells: [{cell_id, sql}] (1..20, each ≤100k chars),
destination_key? (same allowlist as materialize; absent = dry-run, no
`COPY`), idempotency_key?, per_cell_row_cap? (≤200, default 200),
abort_on_error? (default true)}.
Response: `{cells: [{cell_id, schema, rows (≤cap), row_count, truncated,
elapsed_ms, error?}], run: {cell_count, failed_cell?, byte_size?,
checksum?, status}}`.
Validate: inputs via `validate_inputs`; **each cell** via
`validate_transform_sql` (same single-Select rule, same CTE rewrite, same
forbidden nodes — a cell may read prior cells' TEMP objects: allowlist
check must accept `__cl_cell_N` refs the runner creates); destination via
`validate_destination_key`; reject on first invalid input with 400.

**Verify**: new tests for shape validation only (no DuckDB yet) pass;
`test_execute_whitelist.py` untouched and green.

### Step 2: Single-connection sequential executor

On one `_duckdb_connect()` connection: `configure_s3`; for each cell in
order, run the CTE-rewritten SQL with a per-cell row cap, record
`elapsed_ms/schema/rows/row_count/truncated`; on cell error record
`error` and stop if `abort_on_error` (default); single overall deadline
(`MAX_OPERATION_SECONDS`, extendable per route, via `conn.interrupt()`);
`conn.close()` in `finally`. TEMP namespace: materialize each successful
cell as `TEMP VIEW __cl_cell_N AS (<cell sql>)` so later cells can
`FROM __cl_cell_N`. If `destination_key` present, final cell result goes
through the exact `materialize` TEMP+COPY path (same output caps, same
exact-key cleanup). Dry-run (no destination) writes nothing.

**Verify**: `tests/test_files_notebook_run.py` — 3-cell chain
(filter → aggregate → join-back) returns ordered results; failing cell 2
aborts with `failed_cell` and no partial COPY; timeout interrupts;
`test_files_transform.py` + whitelist suites still green.

### Step 3: Limits + idempotency + full suite

Enforce input/output caps from transform guards (no post-fetch
truncation); pass through `Idempotency-Key` (Gateway owns dedupe; log it).
Run the full suite.

**Verify**: `.venv/bin/python -m pytest tests/ -q` exit 0.

## Test plan

- Validation matrix: bad inputs, forbidden node in any cell, oversized
  cell, >20 cells, bad destination → 400; whitelist suite untouched.
- Chain test: TEMP visibility across cells, per-cell timing/rows present.
- Abort test: error mid-chain stops, no COPY, error surfaced per-cell.
- Timeout test: long cell interrupted, connection closed.
- Idempotent dry-run: same payload twice, same result, no writes.

## Done criteria

- [ ] `POST /data-prep/notebook/run` executes ordered cells on one
  connection with per-cell results; dry-run writes nothing.
- [ ] All transform guards (allowlist, caps, timeout, exact-key cleanup)
  hold for the new path.
- [ ] `test_execute_whitelist.py` and full suite green; no lockfile change.
- [ ] No files outside Scope modified.

## STOP conditions

- Any requirement forces touching `/connectors/execute` or the whitelist
  — stop, report, do not weaken the read-only contract.
- DuckDB single-writer contention appears in tests — record as known gap
  (Gateway serializes per dataset), do not build a lock manager here.

## Maintenance notes

- Gateway Plan 021 maps `POST /api/datasets/notebook/run` → this endpoint
  (45s+ timeout). If per-cell caps need tuning, change the cap constants
  in one place (`transform.py:35-46` + new module import them).
