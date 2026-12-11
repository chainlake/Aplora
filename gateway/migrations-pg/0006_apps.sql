-- 0006_apps: unified App artifact (chat -> App).
-- Mirrors gateway/migrations/0072_apps.sql (SQLite/dev). Every visual result
-- of a chat turn — chart, dashboard, or freeform custom app — is persisted
-- as an `apps` row; full spec snapshots live in `app_versions`. History is
-- never rewritten: publish/rollback create a NEW version row (same semantics
-- as dashboard_versions). Visibility is owned by `resource_permissions`
-- (resource_type 'app').
-- Idempotent (IF NOT EXISTS / DROP CONSTRAINT IF EXISTS), re-runnable like
-- the rest of this directory.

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

-- Widen the resource_type CHECKs to admit 'app' (idempotent DROP + re-ADD,
-- same pattern as the retired data_app blocks in 0001_init.sql).
ALTER TABLE resource_permissions DROP CONSTRAINT IF EXISTS resource_permissions_resource_type_check;
ALTER TABLE resource_permissions ADD CONSTRAINT resource_permissions_resource_type_check
  CHECK (resource_type IN (
    'data_source', 'saved_query', 'dashboard', 'chart', 'agent_session',
    'knowledge_doc', 'skill', 'semantic_model', 'dataset', 'app'
  ));

ALTER TABLE scope_promotion_requests DROP CONSTRAINT IF EXISTS scope_promotion_requests_resource_type_check;
ALTER TABLE scope_promotion_requests ADD CONSTRAINT scope_promotion_requests_resource_type_check
  CHECK (resource_type IN (
    'data_source', 'saved_query', 'dashboard', 'chart', 'agent_session',
    'knowledge_doc', 'skill', 'semantic_model', 'app'
  ));
