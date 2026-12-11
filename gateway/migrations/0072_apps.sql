-- 0072_apps: unified App artifact (chat -> App).
-- Replaces the retired Data Apps family (dropped in 0071) with a single
-- output artifact: every visual result of a chat turn — chart, dashboard,
-- or freeform custom app — is persisted as an `apps` row whose full spec
-- snapshot lives in `app_versions`. History is never rewritten:
-- publish/rollback create a NEW version row (same semantics as
-- dashboard_versions). Visibility is owned by `resource_permissions`
-- (resource_type 'app') with the standard personal/org/platform scopes.
--
-- SQLite cannot ALTER a CHECK constraint, so both CHECK widenings rebuild
-- their table (copy, drop, rename, re-index) — same pattern as
-- 0067/0071.

CREATE TABLE IF NOT EXISTS apps (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  thread_id TEXT,
  title TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'custom' CHECK (kind IN ('chart', 'dashboard', 'custom')),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'archived')),
  spec_json TEXT NOT NULL DEFAULT '{}',
  published_version_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS apps_org_updated_idx
  ON apps (org_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS apps_org_status_idx
  ON apps (org_id, status);
CREATE INDEX IF NOT EXISTS apps_thread_idx
  ON apps (thread_id);

CREATE TABLE IF NOT EXISTS app_versions (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  version_no INTEGER NOT NULL,
  spec_json TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'draft' CHECK (state IN ('draft', 'published')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  note TEXT,
  UNIQUE (app_id, version_no)
);
CREATE INDEX IF NOT EXISTS app_versions_app_idx
  ON app_versions (app_id, version_no DESC);

-- ---------------------------------------------------------------------------
-- Widen the resource_type CHECK on `resource_permissions` to add 'app'.
-- ---------------------------------------------------------------------------

CREATE TABLE resource_permissions_new (
  id TEXT PRIMARY KEY,
  resource_type TEXT NOT NULL CHECK (resource_type IN (
    'data_source', 'saved_query', 'dashboard', 'chart', 'agent_session',
    'knowledge_doc', 'skill', 'semantic_model', 'dataset', 'app'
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
-- Like the old data_apps, apps use the standard promotion flow.
-- ---------------------------------------------------------------------------

CREATE TABLE scope_promotion_requests_new (
  id TEXT PRIMARY KEY,
  resource_type TEXT NOT NULL CHECK (resource_type IN (
    'data_source', 'saved_query', 'dashboard', 'chart', 'agent_session',
    'knowledge_doc', 'skill', 'semantic_model', 'dataset', 'app'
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
