-- Data Apps MVP (Phase 0/1): standalone `dashboard`-type app definitions.
-- Lifecycle Phase 1: `draft -> published -> archived` on data_apps.status.
-- Version snapshots live in data_app_versions; publish/rollback create a NEW
-- published version (history is never rewritten). Visibility is owned by
-- resource_permissions (resource_type 'data_app'), same model as dashboards.

CREATE TABLE IF NOT EXISTS data_apps (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  type TEXT NOT NULL DEFAULT 'dashboard' CHECK (type IN ('dashboard')),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'archived')),
  definition_json TEXT NOT NULL DEFAULT '{}',
  schema_version INTEGER NOT NULL DEFAULT 1,
  dsl_rev INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS data_apps_org_updated_idx
  ON data_apps (org_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS data_apps_org_status_idx
  ON data_apps (org_id, status);

CREATE TABLE IF NOT EXISTS data_app_versions (
  id TEXT PRIMARY KEY,
  data_app_id TEXT NOT NULL REFERENCES data_apps(id) ON DELETE CASCADE,
  version_no INTEGER NOT NULL,
  spec_json TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'published' CHECK (state IN ('published', 'archived')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  note TEXT,
  UNIQUE (data_app_id, version_no)
);
CREATE INDEX IF NOT EXISTS data_app_versions_app_idx
  ON data_app_versions (data_app_id, version_no DESC);

-- ---------------------------------------------------------------------------
-- Widen the resource_type CHECK on `resource_permissions` to add 'data_app'.
-- SQLite cannot ALTER a CHECK constraint, so rebuild the table (preserving
-- every existing row) and recreate its indexes — same pattern as 0025/0061.
-- ---------------------------------------------------------------------------

CREATE TABLE resource_permissions_new (
  id TEXT PRIMARY KEY,
  resource_type TEXT NOT NULL CHECK (resource_type IN (
    'data_source', 'saved_query', 'dashboard', 'chart', 'agent_session',
    'knowledge_doc', 'skill', 'semantic_model', 'dataset', 'data_app'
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

-- ---------------------------------------------------------------------------
-- Widen the resource_type CHECK on `scope_promotion_requests` identically.
-- Unlike `dataset` (permanently org-scoped, excluded in 0061), data_apps
-- use the standard promotion flow: a non-admin's org intent files a request.
-- ---------------------------------------------------------------------------

CREATE TABLE scope_promotion_requests_new (
  id TEXT PRIMARY KEY,
  resource_type TEXT NOT NULL CHECK (resource_type IN (
    'data_source', 'saved_query', 'dashboard', 'chart', 'agent_session',
    'knowledge_doc', 'skill', 'semantic_model', 'data_app'
  )),
  resource_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  requested_scope TEXT NOT NULL CHECK (requested_scope IN ('org', 'platform')),
  current_scope TEXT NOT NULL CHECK (current_scope IN ('personal', 'org', 'platform')),
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  reviewed_by TEXT,
  reviewed_at TEXT,
  review_note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT INTO scope_promotion_requests_new (
  id, resource_type, resource_id, org_id, requested_by, requested_scope,
  current_scope, reason, status, reviewed_by, reviewed_at, review_note,
  created_at, updated_at
)
SELECT id, resource_type, resource_id, org_id, requested_by, requested_scope,
       current_scope, reason, status, reviewed_by, reviewed_at, review_note,
       created_at, updated_at
  FROM scope_promotion_requests;
DROP TABLE scope_promotion_requests;
ALTER TABLE scope_promotion_requests_new RENAME TO scope_promotion_requests;
CREATE INDEX scope_promotion_requests_org_status_idx
  ON scope_promotion_requests(org_id, status, created_at DESC);
CREATE INDEX scope_promotion_requests_resource_idx
  ON scope_promotion_requests(resource_type, resource_id, created_at DESC);
