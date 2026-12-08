-- Phase 0 shared data assets. Existing agent_threads remains the durable
-- agent_sessions equivalent; no conversation data is replaced by this migration.
CREATE TABLE IF NOT EXISTS queries (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  project_id TEXT,
  sql_text TEXT NOT NULL,
  params_json TEXT,
  source TEXT NOT NULL CHECK (source IN ('ai_agent', 'data_explorer', 'dashboard_refresh', 'scheduled')),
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
CREATE INDEX IF NOT EXISTS queries_owner_idx ON queries (org_id, executed_by, created_at DESC);
CREATE INDEX IF NOT EXISTS queries_session_idx ON queries (session_id, created_at);

CREATE TABLE IF NOT EXISTS charts (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  project_id TEXT,
  query_id TEXT,
  chart_type TEXT NOT NULL,
  config_json TEXT NOT NULL,
  title TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('ai_agent_session', 'dashboard_manual')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (query_id) REFERENCES queries(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS charts_query_idx ON charts (query_id, created_at DESC);

CREATE TABLE IF NOT EXISTS tool_calls (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  project_id TEXT,
  session_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  input_params_json TEXT,
  output_summary TEXT,
  linked_query_id TEXT,
  linked_chart_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'success', 'failed')),
  duration_ms INTEGER,
  token_cost INTEGER,
  created_at TEXT NOT NULL,
  FOREIGN KEY (session_id) REFERENCES agent_threads(id) ON DELETE CASCADE,
  FOREIGN KEY (linked_query_id) REFERENCES queries(id) ON DELETE SET NULL,
  FOREIGN KEY (linked_chart_id) REFERENCES charts(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS tool_calls_session_idx ON tool_calls (session_id, created_at);

-- A chart can be saved to many dashboards. Legacy dashboard_charts snapshots
-- stay readable; new records point at the shared chart asset.
ALTER TABLE dashboard_charts ADD COLUMN chart_id TEXT;
CREATE TABLE IF NOT EXISTS dashboard_chart_assets (
  dashboard_id TEXT NOT NULL,
  chart_id TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  PRIMARY KEY (dashboard_id, chart_id),
  FOREIGN KEY (dashboard_id) REFERENCES dashboards(id) ON DELETE CASCADE,
  FOREIGN KEY (chart_id) REFERENCES charts(id) ON DELETE CASCADE
);
