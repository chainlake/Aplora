-- Workspace flattening (Batch 5): remove the project layer (sqlite/dev).
--
-- Mirrors the Batch 5 block at the end of migrations-pg/0001_init.sql.
-- Runs once in version order; plain DROP COLUMN / DROP INDEX / DROP TABLE
-- (no IF EXISTS guards needed here, unlike the re-run pg rollup).
--
-- dashboard_folders needs a table rebuild: SQLite cannot ALTER a CHECK
-- constraint, and the scope vocabulary moves ('personal','project') ->
-- ('personal','org') alongside dropping project_id. The legacy CHECK only
-- allows ('personal','project'), so the merge happens inside the
-- INSERT..SELECT (an UPDATE to 'org' before the rebuild would be rejected
-- by the old CHECK). agent_uploads keeps
-- its column DEFAULT (SQLite cannot ALTER a default, and gateway code
-- always writes visibility explicitly) -- only legacy 'project' rows are
-- backfilled.

CREATE TABLE dashboard_folders_new (
  id                TEXT PRIMARY KEY,
  org_id            TEXT NOT NULL,
  owner_user_id     TEXT NOT NULL,
  scope             TEXT NOT NULL CHECK (scope IN ('personal', 'org')),
  name              TEXT NOT NULL,
  parent_folder_id  TEXT REFERENCES dashboard_folders_new(id) ON DELETE CASCADE,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

INSERT INTO dashboard_folders_new
  (id, org_id, owner_user_id, scope, name, parent_folder_id, created_at, updated_at)
SELECT id, org_id, owner_user_id,
       CASE WHEN scope = 'project' THEN 'org' ELSE scope END,
       name, parent_folder_id, created_at, updated_at
  FROM dashboard_folders;

DROP TABLE dashboard_folders;
ALTER TABLE dashboard_folders_new RENAME TO dashboard_folders;

CREATE INDEX IF NOT EXISTS dashboard_folders_org_idx
  ON dashboard_folders (org_id, scope, owner_user_id);
CREATE INDEX IF NOT EXISTS dashboard_folders_parent_idx
  ON dashboard_folders (parent_folder_id);

DROP INDEX IF EXISTS agent_threads_project_idx;
CREATE INDEX IF NOT EXISTS agent_threads_org_idx
  ON agent_threads (org_id, updated_at DESC);
ALTER TABLE agent_threads DROP COLUMN project_id;

DROP INDEX IF EXISTS dashboards_project_idx;
CREATE INDEX IF NOT EXISTS dashboards_org_idx
  ON dashboards (org_id, updated_at DESC);
ALTER TABLE dashboards DROP COLUMN project_id;

ALTER TABLE queries DROP COLUMN project_id;
ALTER TABLE charts DROP COLUMN project_id;
ALTER TABLE tool_calls DROP COLUMN project_id;
ALTER TABLE agent_model_invocations DROP COLUMN project_id;

DROP INDEX IF EXISTS data_connections_org_project_idx;
ALTER TABLE data_connections DROP COLUMN project_id;

DROP INDEX IF EXISTS idx_saved_queries_org_user;
CREATE INDEX IF NOT EXISTS idx_saved_queries_org_user
  ON saved_queries (org_id, user_id, updated_at DESC);
ALTER TABLE saved_queries DROP COLUMN project_id;

DROP INDEX IF EXISTS semantic_models_project_idx;
DROP INDEX IF EXISTS semantic_models_name_uniq;
CREATE UNIQUE INDEX semantic_models_name_uniq ON semantic_models (org_id, name);
ALTER TABLE semantic_models DROP COLUMN project_id;

DROP INDEX IF EXISTS metrics_project_idx;
ALTER TABLE metrics DROP COLUMN project_id;

DROP INDEX IF EXISTS resource_permissions_project_idx;

-- resource_permissions: migrate 'project' rows, then rebuild to drop the
-- project columns AND narrow the scope CHECK (SQLite cannot ALTER a CHECK).
UPDATE resource_permissions SET scope = 'org' WHERE scope = 'project';

CREATE TABLE resource_permissions_new (
  id TEXT PRIMARY KEY,
  resource_type TEXT NOT NULL CHECK (resource_type IN (
    'data_source', 'saved_query', 'dashboard', 'chart',
    'agent_session', 'knowledge_doc', 'skill', 'semantic_model'
  )),
  resource_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'personal' CHECK (scope IN ('personal', 'org', 'platform')),
  shared_with_users TEXT NOT NULL DEFAULT '[]',     -- JSON array of user ids
  promoted_by TEXT,
  promoted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT INTO resource_permissions_new (
  id, resource_type, resource_id, org_id, owner_user_id,
  scope, shared_with_users, promoted_by, promoted_at,
  created_at, updated_at
)
SELECT
  id, resource_type, resource_id, org_id, owner_user_id,
  scope, shared_with_users, promoted_by, promoted_at,
  created_at, updated_at
FROM resource_permissions;

DROP TABLE resource_permissions;
ALTER TABLE resource_permissions_new RENAME TO resource_permissions;

CREATE UNIQUE INDEX resource_permissions_resource_idx
  ON resource_permissions(resource_type, resource_id);

CREATE INDEX resource_permissions_org_idx
  ON resource_permissions(org_id, resource_type, scope);

-- scope_promotion_requests: a *pending* request for `project` scope is an
-- open, unreviewed ask -- silently reinterpreting it as the broader `org`
-- scope would grant more than asked, so cancel those explicitly. Decided
-- rows are historical record; rewrite to `org` for constraint compliance.
UPDATE scope_promotion_requests
   SET status = 'cancelled',
       review_note = COALESCE(review_note, '') ||
         CASE WHEN review_note IS NULL OR review_note = '' THEN '' ELSE ' ' END ||
         '[Auto-cancelled: project scope was retired before this request was reviewed.]',
       updated_at = datetime('now')
 WHERE status = 'pending' AND requested_scope = 'project';

UPDATE scope_promotion_requests SET requested_scope = 'org' WHERE requested_scope = 'project';
UPDATE scope_promotion_requests SET current_scope = 'org' WHERE current_scope = 'project';

CREATE TABLE scope_promotion_requests_new (
  id TEXT PRIMARY KEY,
  resource_type TEXT NOT NULL CHECK (resource_type IN (
    'data_source', 'saved_query', 'dashboard', 'chart',
    'agent_session', 'knowledge_doc', 'skill', 'semantic_model'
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
SELECT
  id, resource_type, resource_id, org_id, requested_by, requested_scope,
  current_scope, reason, status, reviewed_by, reviewed_at, review_note,
  created_at, updated_at
FROM scope_promotion_requests;

DROP TABLE scope_promotion_requests;
ALTER TABLE scope_promotion_requests_new RENAME TO scope_promotion_requests;

CREATE INDEX scope_promotion_requests_org_status_idx
  ON scope_promotion_requests(org_id, status, created_at DESC);

CREATE INDEX scope_promotion_requests_resource_idx
  ON scope_promotion_requests(resource_type, resource_id, created_at DESC);

UPDATE agent_uploads SET visibility = 'organization' WHERE visibility = 'project';

DROP TABLE IF EXISTS project_members;
DROP TABLE IF EXISTS projects;
