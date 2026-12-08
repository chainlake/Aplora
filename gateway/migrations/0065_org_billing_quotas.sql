-- Usage-based billing MVP: per-org quota overrides (NULL = plan default
-- in code) and manual plan-change requests (pending until an admin
-- fulfils them out of band; no checkout yet).
CREATE TABLE IF NOT EXISTS org_quotas (
  org_id TEXT PRIMARY KEY,
  monthly_tokens INTEGER,
  monthly_queries INTEGER,
  storage_bytes INTEGER,
  seats INTEGER,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS org_plan_requests (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  target_plan TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE INDEX IF NOT EXISTS org_plan_requests_org_status_idx
  ON org_plan_requests(org_id, status);
