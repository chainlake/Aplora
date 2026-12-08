CREATE TABLE saved_queries (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  project_id TEXT,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  database_name TEXT,
  sql_text TEXT NOT NULL,
  params_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_saved_queries_org_user ON saved_queries (org_id, user_id, project_id, updated_at DESC);
