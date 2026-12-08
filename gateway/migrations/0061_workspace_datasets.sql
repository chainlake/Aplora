-- Workspace dataset catalog, immutable versions, orchestration runs, and
-- actor-bound purge confirmations. Source uploads and their ownership are
-- deliberately unchanged.

CREATE TABLE IF NOT EXISTS workspace_datasets (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  current_version_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('draft', 'ready', 'deleting', 'deleted')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS workspace_datasets_active_name_idx
  ON workspace_datasets(org_id, name) WHERE status <> 'deleted';
CREATE INDEX IF NOT EXISTS workspace_datasets_org_status_idx
  ON workspace_datasets(org_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS workspace_dataset_versions (
  id TEXT PRIMARY KEY,
  dataset_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  version_number INTEGER NOT NULL,
  storage_key TEXT NOT NULL,
  transform_sql TEXT NOT NULL,
  source_refs_json TEXT NOT NULL,
  schema_json TEXT NOT NULL,
  row_count INTEGER NOT NULL,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('building', 'ready', 'failed', 'purging', 'purged')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(dataset_id, version_number)
);
CREATE INDEX IF NOT EXISTS workspace_dataset_versions_dataset_status_idx
  ON workspace_dataset_versions(dataset_id, status, version_number DESC);

CREATE TABLE IF NOT EXISTS workspace_dataset_runs (
  id TEXT PRIMARY KEY,
  dataset_id TEXT,
  version_id TEXT,
  org_id TEXT NOT NULL,
  operation TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('building', 'ready', 'failed', 'purging', 'purged')),
  error_summary TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  actor_id TEXT NOT NULL,
  idempotency_key TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS workspace_dataset_runs_idempotency_idx
  ON workspace_dataset_runs(org_id, actor_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS workspace_dataset_runs_resource_idx
  ON workspace_dataset_runs(org_id, dataset_id, started_at DESC);

CREATE TABLE IF NOT EXISTS workspace_dataset_purge_requests (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  dataset_id TEXT NOT NULL,
  version_id TEXT,
  actor_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS workspace_dataset_purge_requests_target_idx
  ON workspace_dataset_purge_requests(org_id, dataset_id, version_id, actor_id, expires_at);

-- SQLite cannot alter a CHECK expression. Rebuild while preserving all
-- existing permission records and indexes; dataset cannot enter the generic
-- scope-promotion request table because its scope is permanently org.
CREATE TABLE resource_permissions_new (
  id TEXT PRIMARY KEY,
  resource_type TEXT NOT NULL CHECK (resource_type IN (
    'data_source', 'saved_query', 'dashboard', 'chart', 'agent_session',
    'knowledge_doc', 'skill', 'semantic_model', 'dataset'
  )),
  resource_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'personal' CHECK (scope IN ('personal', 'org', 'platform')),
  shared_with_users TEXT NOT NULL DEFAULT '[]',
  promoted_by TEXT,
  promoted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT INTO resource_permissions_new (
  id, resource_type, resource_id, org_id, owner_user_id, scope,
  shared_with_users, promoted_by, promoted_at, created_at, updated_at
)
SELECT id, resource_type, resource_id, org_id, owner_user_id, scope,
       shared_with_users, promoted_by, promoted_at, created_at, updated_at
  FROM resource_permissions;
DROP TABLE resource_permissions;
ALTER TABLE resource_permissions_new RENAME TO resource_permissions;
CREATE UNIQUE INDEX resource_permissions_resource_idx
  ON resource_permissions(resource_type, resource_id);
CREATE INDEX resource_permissions_org_idx
  ON resource_permissions(org_id, resource_type, scope);
