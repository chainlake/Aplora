-- Permission system foundation (Batch 1 of docs/chainlake-permission-model.md §8).
-- This migration:
--   1. Promotes `project_members.display_name`-only rows to first-class roles
--      (admin / member / viewer) so the new Project Admin / Member / Viewer
--      tier is real, not display-only.
--   2. Adds the generic `resource_permissions` table that every shareable
--      resource (data_source / saved_query / dashboard / chart /
--      agent_session / knowledge_doc / skill) will eventually read from.
--   3. Adds `scope_promotion_requests` for non-Org-Admin creators to request
--      an org/platform scope bump.
--   4. Adds `permission_audit_log` so scope / shared_with / promotion-request
--      changes leave a trail (parallel to the existing tool_calls audit).
--
-- IMPORTANT: existing `project_members` rows default to role = 'member' to
-- avoid silently granting admin to everyone. The "should the project creator
-- auto-become a project admin" product decision is left to a follow-up; the
-- migration is safe either way.

-- ---------------------------------------------------------------------------
-- 1. project_members.role
-- ---------------------------------------------------------------------------

-- Step A: add the column with NOT NULL + a constant default so SQLite is
-- happy. Existing rows are backfilled to 'member' by the default clause.
ALTER TABLE project_members ADD COLUMN role TEXT NOT NULL DEFAULT 'member';

-- Step B: SQLite can't add a CHECK constraint to an existing column, and
-- the spec mandates it. Rebuild the table to install the constraint and
-- lock the column down. The data is copied verbatim (role already correct).
CREATE TABLE project_members_new (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  joined_at TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member', 'viewer')),
  PRIMARY KEY (project_id, user_id)
);

INSERT INTO project_members_new (project_id, user_id, display_name, joined_at, role)
SELECT project_id, user_id, display_name, joined_at, role FROM project_members;

DROP TABLE project_members;

ALTER TABLE project_members_new RENAME TO project_members;

CREATE INDEX project_members_project_idx ON project_members(project_id);
CREATE INDEX project_members_user_idx ON project_members(user_id);

-- ---------------------------------------------------------------------------
-- 2. resource_permissions
-- ---------------------------------------------------------------------------

CREATE TABLE resource_permissions (
  id TEXT PRIMARY KEY,
  resource_type TEXT NOT NULL CHECK (resource_type IN (
    'data_source', 'saved_query', 'dashboard', 'chart',
    'agent_session', 'knowledge_doc', 'skill'
  )),
  resource_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  owner_project_id TEXT,
  scope TEXT NOT NULL DEFAULT 'personal' CHECK (scope IN ('personal', 'project', 'org', 'platform')),
  shared_with_projects TEXT NOT NULL DEFAULT '[]',  -- JSON array of project ids
  shared_with_users TEXT NOT NULL DEFAULT '[]',     -- JSON array of user ids
  promoted_by TEXT,
  promoted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX resource_permissions_resource_idx
  ON resource_permissions(resource_type, resource_id);

CREATE INDEX resource_permissions_org_idx
  ON resource_permissions(org_id, resource_type, scope);

CREATE INDEX resource_permissions_project_idx
  ON resource_permissions(owner_project_id, resource_type);

-- ---------------------------------------------------------------------------
-- 3. scope_promotion_requests
-- ---------------------------------------------------------------------------

CREATE TABLE scope_promotion_requests (
  id TEXT PRIMARY KEY,
  resource_type TEXT NOT NULL CHECK (resource_type IN (
    'data_source', 'saved_query', 'dashboard', 'chart',
    'agent_session', 'knowledge_doc', 'skill'
  )),
  resource_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  requested_scope TEXT NOT NULL CHECK (requested_scope IN ('project', 'org', 'platform')),
  current_scope TEXT NOT NULL CHECK (current_scope IN ('personal', 'project', 'org', 'platform')),
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  reviewed_by TEXT,
  reviewed_at TEXT,
  review_note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX scope_promotion_requests_org_status_idx
  ON scope_promotion_requests(org_id, status, created_at DESC);

CREATE INDEX scope_promotion_requests_resource_idx
  ON scope_promotion_requests(resource_type, resource_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- 4. permission_audit_log
-- ---------------------------------------------------------------------------

CREATE TABLE permission_audit_log (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN (
    'scope_changed', 'shared_with_changed',
    'promotion_requested', 'promotion_approved', 'promotion_rejected'
  )),
  actor_user_id TEXT NOT NULL,
  before_json TEXT,
  after_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX permission_audit_log_org_idx
  ON permission_audit_log(org_id, created_at DESC);

CREATE INDEX permission_audit_log_resource_idx
  ON permission_audit_log(resource_type, resource_id, created_at DESC);
