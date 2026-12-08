-- Scheduled dashboard refresh (Phase 4).
--
-- A schedule is dashboard-scoped (chart_id NULL = all refreshable charts)
-- or pinned to one chart. `interval_seconds` is the only recurrence shape
-- for now (cron strings are a later addition): the runner fires every
-- interval and rewrites `next_run_at` on claim, so a slow/failed run never
-- piles up overlapping executions.
--
-- `slayer_*` columns are optional and orthogonal: when present, the runner
-- recompiles the query from the semantic definition on every run (SLayer
-- dry_run → governed execute) instead of re-running the frozen `sourceSql`
-- baked into the chart spec. Without them the runner reuses the existing
-- frozen-SQL refresh path verbatim. Either way a failed run keeps the old
-- snapshot — the spec row is only rewritten on success.
--
-- `dashboard_refresh_runs` is the audit trail (one row per execution) and
-- feeds the console "last refreshed" display; per-chart outcomes stay inside
-- the runner response, not in the DB.
-- Failure semantics live in the runner (`dashboard-refresh.ts`): failure
-- count accrues on the schedule, the snapshot is untouched, and a
-- notification fires (best-effort, never fails the run).

CREATE TABLE IF NOT EXISTS dashboard_refresh_schedules (
  id            TEXT PRIMARY KEY,
  org_id        TEXT NOT NULL,
  dashboard_id  TEXT NOT NULL,
  chart_id      TEXT,
  interval_seconds INTEGER NOT NULL CHECK (interval_seconds >= 300),
  enabled       INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  slayer_model_id TEXT,
  slayer_measures_json TEXT,
  slayer_dimensions_json TEXT,
  slayer_filters_json TEXT,
  next_run_at   TEXT NOT NULL,
  last_run_at   TEXT,
  last_status   TEXT CHECK (last_status IN ('success', 'failed', 'skipped') OR last_status IS NULL),
  failure_count INTEGER NOT NULL DEFAULT 0,
  created_by    TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  FOREIGN KEY (dashboard_id) REFERENCES dashboards(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS dashboard_refresh_due_idx
  ON dashboard_refresh_schedules (enabled, next_run_at);

CREATE TABLE IF NOT EXISTS dashboard_refresh_runs (
  id              TEXT PRIMARY KEY,
  schedule_id     TEXT NOT NULL,
  started_at      TEXT NOT NULL,
  finished_at     TEXT,
  status          TEXT NOT NULL CHECK (status IN ('running', 'success', 'failed')),
  refreshed_count INTEGER NOT NULL DEFAULT 0,
  skipped_count   INTEGER NOT NULL DEFAULT 0,
  error           TEXT,
  FOREIGN KEY (schedule_id) REFERENCES dashboard_refresh_schedules(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS dashboard_refresh_runs_schedule_idx
  ON dashboard_refresh_runs (schedule_id, started_at DESC);
