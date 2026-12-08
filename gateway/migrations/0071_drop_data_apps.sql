-- 0071_drop_data_apps: retire the Data Apps feature (console dropped the
-- Data Apps nav + pages; gateway drops the API, agent tools, and tables).
--
-- Order matters: orphan permission/promotion rows must go BEFORE the
-- shared-table rebuilds narrow their CHECKs back (otherwise the
-- INSERT ... SELECT copy would violate the narrowed constraint and the
-- migration would fail). Table drops come after the orphan cleanup.
-- Rebuilds follow the exact 0067/0068 pattern (copy, drop, rename,
-- re-index) minus 'data_app' / 'action_executed'.
-- `version_published` / `version_rolled_back` stay: dashboards still
-- write those audit actions. `notifications` / `notification_recipients`
-- stay: they are shared Notification Center tables, not data-app tables.

DELETE FROM resource_permissions WHERE resource_type = 'data_app';
DELETE FROM scope_promotion_requests WHERE resource_type = 'data_app';
-- Audit history is append-only: only the now-illegal action value must go.
-- Rows referencing data_app resources with still-legal actions
-- (e.g. version_published) are kept as history — resource_type on the
-- audit log is free text with no CHECK.
DELETE FROM permission_audit_log WHERE action = 'action_executed';

DROP TABLE IF EXISTS data_app_versions;
DROP TABLE IF EXISTS data_apps;

-- ---------------------------------------------------------------------------
-- Narrow the resource_type CHECK on `resource_permissions` back (drop
-- 'data_app'). SQLite cannot ALTER a CHECK constraint, so rebuild the
-- table preserving every remaining row — same pattern as 0067.
-- ---------------------------------------------------------------------------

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

-- ---------------------------------------------------------------------------
-- Narrow the resource_type CHECK on `scope_promotion_requests` back.
-- ---------------------------------------------------------------------------

CREATE TABLE scope_promotion_requests_new (
  id TEXT PRIMARY KEY,
  resource_type TEXT NOT NULL CHECK (resource_type IN (
    'data_source', 'saved_query', 'dashboard', 'chart', 'agent_session',
    'knowledge_doc', 'skill', 'semantic_model'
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

-- ---------------------------------------------------------------------------
-- Narrow permission_audit_log.action back (drop 'action_executed').
-- `version_published` / `version_rolled_back` stay: dashboards write them.
-- ---------------------------------------------------------------------------

CREATE TABLE permission_audit_log_new (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN (
    'scope_changed', 'shared_with_changed',
    'promotion_requested', 'promotion_approved', 'promotion_rejected',
    'share_link_created', 'share_link_revoked',
    'version_published', 'version_rolled_back'
  )),
  actor_user_id TEXT NOT NULL,
  before_json TEXT,
  after_json TEXT,
  created_at TEXT NOT NULL
);

INSERT INTO permission_audit_log_new (
  id, org_id, resource_type, resource_id, action, actor_user_id,
  before_json, after_json, created_at
)
SELECT
  id, org_id, resource_type, resource_id, action, actor_user_id,
  before_json, after_json, created_at
FROM permission_audit_log;

DROP TABLE permission_audit_log;

ALTER TABLE permission_audit_log_new RENAME TO permission_audit_log;

CREATE INDEX permission_audit_log_org_idx
  ON permission_audit_log(org_id, created_at DESC);

CREATE INDEX permission_audit_log_resource_idx
  ON permission_audit_log(resource_type, resource_id, created_at DESC);
