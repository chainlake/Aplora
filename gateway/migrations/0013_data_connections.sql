CREATE TABLE IF NOT EXISTS data_connections (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  name TEXT NOT NULL,
  db_type TEXT NOT NULL DEFAULT 'clickhouse',
  config_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS data_connections_org_idx ON data_connections (org_id, updated_at DESC);
