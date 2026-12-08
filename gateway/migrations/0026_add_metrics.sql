-- Batch 2 (Metric layer): introduce the `metrics` table and extend the
-- `queries.source` CHECK to record metric-generated queries as 'metric_query'.
--
-- A `metric` is a *derived* resource: it belongs to exactly one `semantic_model`
-- (Batch 1) and declares an aggregation over that model's declared dimensions /
-- columns. Like `semantic_models`, it references its base model by `model_id`
-- and is validated at the API layer against org membership + visibility. We
-- deliberately do NOT add a `ON DELETE CASCADE` FK: D1 does not reliably enforce
-- FK constraints, and the user explicitly requires that deleting a model which
-- is still referenced by metrics is REFUSED (with a clear error), not cascaded.
-- That guard is wired in application code via the `registerSemanticModelDependentChecker`
-- extension point introduced in Batch 1 (the metric module registers a checker
-- that counts referencing metrics).
--
-- No backfill is needed: `metrics` is a brand-new table with no pre-existing rows.

-- ---------------------------------------------------------------------------
-- 1. metrics
-- ---------------------------------------------------------------------------

CREATE TABLE metrics (
  id           TEXT PRIMARY KEY,
  org_id       TEXT NOT NULL,
  project_id   TEXT,
  model_id     TEXT NOT NULL,
  name         TEXT NOT NULL,
  aggregation  TEXT NOT NULL CHECK (aggregation IN ('sum','count','avg','min','max','count_distinct')),
  expression   TEXT,          -- references a declared dimension/column of the model; never arbitrary SQL
  filters_json TEXT NOT NULL DEFAULT '[]', -- metric-level fixed filters, e.g. [{dimension:'status',op:'=',value:'completed'}]
  created_by   TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

CREATE INDEX metrics_org_idx ON metrics (org_id, updated_at DESC);
CREATE INDEX metrics_model_idx ON metrics (model_id);
CREATE INDEX metrics_project_idx ON metrics (org_id, project_id);

-- ---------------------------------------------------------------------------
-- 2. Extend the `queries.source` CHECK to add 'metric_query'.
--    SQLite / D1 cannot ALTER a CHECK constraint, so rebuild the table
--    (preserving every existing row) and recreate its indexes. This mirrors the
--    exact rebuild pattern used in migration 0025 for `resource_permissions`.
-- ---------------------------------------------------------------------------

CREATE TABLE queries_new (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  project_id TEXT,
  sql_text TEXT NOT NULL,
  params_json TEXT,
  source TEXT NOT NULL CHECK (source IN ('ai_agent', 'data_explorer', 'dashboard_refresh', 'scheduled', 'metric_query')),
  session_id TEXT,
  executed_by TEXT NOT NULL,
  database_name TEXT,
  table_refs_json TEXT,
  status TEXT NOT NULL CHECK (status IN ('running', 'success', 'failed', 'timeout', 'cancelled')),
  row_count INTEGER,
  duration_ms INTEGER,
  bytes_scanned INTEGER,
  error_message TEXT,
  result_schema_json TEXT,
  result_sample_json TEXT,
  created_at TEXT NOT NULL,
  finished_at TEXT,
  FOREIGN KEY (session_id) REFERENCES agent_threads(id) ON DELETE SET NULL
);

INSERT INTO queries_new (
  id, org_id, project_id, sql_text, params_json, source, session_id, executed_by,
  database_name, table_refs_json, status, row_count, duration_ms, bytes_scanned,
  error_message, result_schema_json, result_sample_json, created_at, finished_at
)
SELECT
  id, org_id, project_id, sql_text, params_json, source, session_id, executed_by,
  database_name, table_refs_json, status, row_count, duration_ms, bytes_scanned,
  error_message, result_schema_json, result_sample_json, created_at, finished_at
FROM queries;

DROP TABLE queries;

ALTER TABLE queries_new RENAME TO queries;

CREATE INDEX queries_owner_idx ON queries (org_id, executed_by, created_at DESC);
CREATE INDEX queries_session_idx ON queries (session_id, created_at);
