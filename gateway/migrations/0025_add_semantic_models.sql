-- Batch 1 (Model layer): introduce the `semantic_models` table and register a
-- new `semantic_model` resource type in the permission system.
--
-- A semantic_model is a *derived* resource: it wraps a base table / read-only
-- view of a `data_connections` row and declares its dimensions + keys for the
-- future Metric / Filter layers (Batches 2-4). Like `saved_queries`, it
-- references its base data source by `data_connection_id` and its visibility
-- scope must never exceed that data source's scope (permission-model §3.2 /
-- §6 invariant 1). That invariant is enforced in application code
-- (src/api/semantic-model-permission-guard.ts + src/api/semantic-models.ts),
-- not via a DB FK — mirroring how `saved_queries.data_connection_id` is
-- referenced today (no FK, validated at the API layer against org membership
-- and visibility). We deliberately do NOT add a `ON DELETE CASCADE` FK: D1
-- does not reliably enforce FK constraints, and the codebase already treats
-- `data_connection_id` as an application-validated reference.
--
-- No backfill is needed: `semantic_models` is a brand-new table, so there are
-- no pre-existing rows to migrate.

-- ---------------------------------------------------------------------------
-- 1. semantic_models
-- ---------------------------------------------------------------------------

CREATE TABLE semantic_models (
  id                  TEXT PRIMARY KEY,
  org_id              TEXT NOT NULL,
  project_id          TEXT,
  data_connection_id  TEXT NOT NULL,
  name                TEXT NOT NULL,
  base_table          TEXT NOT NULL,
  primary_key         TEXT,
  time_column         TEXT,
  dimensions_json     TEXT NOT NULL DEFAULT '[]', -- JSON array of {name, column, type, description}
  created_by          TEXT NOT NULL,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);

CREATE INDEX semantic_models_org_idx ON semantic_models (org_id, updated_at DESC);
CREATE INDEX semantic_models_connection_idx ON semantic_models (data_connection_id);
CREATE INDEX semantic_models_project_idx ON semantic_models (org_id, project_id);

-- `name` must be unique within a project. For org-level models (project_id IS
-- NULL) it must be unique within the org. A plain unique index on
-- (org_id, project_id, name) would NOT collide two NULL project_id rows
-- (SQLite treats NULLs as distinct in UNIQUE), so we fold NULL into a constant
-- bucket via COALESCE. This is the database-level uniqueness guard required by
-- the spec — the API also validates, but the DB is the source of truth.
CREATE UNIQUE INDEX semantic_models_name_uniq ON semantic_models (
  org_id, COALESCE(project_id, ''), name
);

-- ---------------------------------------------------------------------------
-- 2. Widen the resource_type CHECK on `resource_permissions` to add
--    'semantic_model'. SQLite cannot ALTER a CHECK constraint, so rebuild the
--    table (preserving every existing row) and recreate its indexes.
-- ---------------------------------------------------------------------------

CREATE TABLE resource_permissions_new (
  id TEXT PRIMARY KEY,
  resource_type TEXT NOT NULL CHECK (resource_type IN (
    'data_source', 'saved_query', 'dashboard', 'chart',
    'agent_session', 'knowledge_doc', 'skill', 'semantic_model'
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

INSERT INTO resource_permissions_new (
  id, resource_type, resource_id, org_id, owner_user_id, owner_project_id,
  scope, shared_with_projects, shared_with_users, promoted_by, promoted_at,
  created_at, updated_at
)
SELECT
  id, resource_type, resource_id, org_id, owner_user_id, owner_project_id,
  scope, shared_with_projects, shared_with_users, promoted_by, promoted_at,
  created_at, updated_at
FROM resource_permissions;

DROP TABLE resource_permissions;
ALTER TABLE resource_permissions_new RENAME TO resource_permissions;

CREATE UNIQUE INDEX resource_permissions_resource_idx
  ON resource_permissions(resource_type, resource_id);

CREATE INDEX resource_permissions_org_idx
  ON resource_permissions(org_id, resource_type, scope);

CREATE INDEX resource_permissions_project_idx
  ON resource_permissions(owner_project_id, resource_type);

-- ---------------------------------------------------------------------------
-- 3. Widen the resource_type CHECK on `scope_promotion_requests` identically.
-- ---------------------------------------------------------------------------

CREATE TABLE scope_promotion_requests_new (
  id TEXT PRIMARY KEY,
  resource_type TEXT NOT NULL CHECK (resource_type IN (
    'data_source', 'saved_query', 'dashboard', 'chart',
    'agent_session', 'knowledge_doc', 'skill', 'semantic_model'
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
