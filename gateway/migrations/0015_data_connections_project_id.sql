ALTER TABLE data_connections ADD COLUMN project_id TEXT;

CREATE INDEX IF NOT EXISTS data_connections_org_project_idx ON data_connections (org_id, project_id, created_at DESC);
