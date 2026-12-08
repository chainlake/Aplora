-- Batch 3 (Chart <-> Metric wiring): let a chart reference a Metric instead of
-- only a fixed SQL query.
--
-- A chart that is *metric-backed* stores `metric_refs_json`
-- ({ metricId, groupBy, filters }) and is rendered by re-executing the metric
-- via Batch 2's `generateMetricQuery`. Its `source` is 'metric' (distinct from
-- the legacy 'ai_agent_session' / 'dashboard_manual' paths, which carry a plain
-- `query_id` snapshot and cannot be re-run against a live metric).
--
-- D1 / SQLite cannot ALTER a CHECK constraint, so the `charts` table is rebuilt
-- (every existing row preserved) to (a) add the nullable `metric_refs_json`
-- column and (b) extend the `source` CHECK to include 'metric'. This mirrors the
-- exact rebuild pattern used in migrations 0025 (resource_permissions) and 0026
-- (queries.source).
--
-- No backfill is needed: `metric_refs_json` is nullable and every pre-existing
-- row keeps `source` in the original two-value set, so the rebuilt CHECK still
-- accepts them.

CREATE TABLE charts_new (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  project_id TEXT,
  query_id TEXT,
  chart_type TEXT NOT NULL,
  config_json TEXT NOT NULL,
  title TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('ai_agent_session', 'dashboard_manual', 'metric')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  metric_refs_json TEXT,
  FOREIGN KEY (query_id) REFERENCES queries(id) ON DELETE SET NULL
);

INSERT INTO charts_new (
  id, org_id, project_id, query_id, chart_type, config_json, title, source,
  created_by, created_at, metric_refs_json
)
SELECT
  id, org_id, project_id, query_id, chart_type, config_json, title, source,
  created_by, created_at, NULL
FROM charts;

DROP TABLE charts;

ALTER TABLE charts_new RENAME TO charts;

CREATE INDEX charts_query_idx ON charts (query_id, created_at DESC);
