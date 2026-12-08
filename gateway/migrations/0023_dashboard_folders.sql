-- ChainLake — Dashboard Folders (Batch 1, backend-only).
--
-- Design principles (do not violate):
--   1. Folders are an organization scaffold, NOT a permission unit. A folder
--      never appears in `resource_permissions`. Dashboard visibility continues
--      to flow entirely through `resource_permissions` (`scope`,
--      `shared_with_projects`, `shared_with_users`). The folder only chooses
--      which Dashboard rows a sidebar entry groups together.
--   2. "Shared with me" is a virtual view computed at query time from the
--      existing `resource_permissions` rules. It is NOT a folder — there is
--      no `dashboard_folders` row representing it.
--   3. A folder is either `personal` (visible only to its owner) or `project`
--      (visible to every member of the owning project, but the Dashboard rows
--      inside are still filtered by `canView` for that member). No org-level
--      folder, no folder-level `shared_with_*`.
--
-- Lifecycle:
--   - Deleting a folder cascades to its child folders (`parent_folder_id`
--     ON DELETE CASCADE).
--   - Deleting a folder un-files the dashboards inside it — their rows stay
--     intact, `folder_id` is set NULL (`ON DELETE SET NULL`). Dashboard
--     `resource_permissions` is the only place where deletion is enforced; it
--     is NEVER touched by folder deletion.
--
-- Foreign keys: D1 (production) enables foreign keys by default. The bun:sqlite
-- test stand-in (src/api/*.test.ts) opts in via `PRAGMA foreign_keys = ON` in
-- beforeEach. Both paths honor the CASCADE / SET NULL behavior below.

CREATE TABLE IF NOT EXISTS dashboard_folders (
  id                TEXT PRIMARY KEY,
  org_id            TEXT NOT NULL,
  -- Folders always live under a project, even personal ones. The project
  -- context is needed for routing, sidebar scoping, and the visibility
  -- semantics described above (personal folders are only visible to the
  -- owner *within* the project's tree; project-scope folders are visible to
  -- every project member).
  project_id        TEXT NOT NULL,
  -- Even for project-scope folders we record the creating user. Personal
  -- folders are filtered to `owner_user_id = ctx.sub` in the list endpoint.
  owner_user_id     TEXT NOT NULL,
  scope             TEXT NOT NULL CHECK (scope IN ('personal', 'project')),
  name              TEXT NOT NULL,
  parent_folder_id  TEXT REFERENCES dashboard_folders(id) ON DELETE CASCADE,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

-- Primary list query: "folders for a project the user can see, optionally
-- filtered by owner / scope". Composite index covers the index.ts sidebar
-- load path.
CREATE INDEX IF NOT EXISTS dashboard_folders_project_idx
  ON dashboard_folders (org_id, project_id, scope, owner_user_id);

-- Recursive child lookup (`WHERE parent_folder_id IN (...)` for cascade / tree
-- walks).
CREATE INDEX IF NOT EXISTS dashboard_folders_parent_idx
  ON dashboard_folders (parent_folder_id);

-- Dashboards gain a nullable filing slot. SET NULL (un-file), not CASCADE:
-- deleting a folder MUST NEVER delete a dashboard. The dashboard's
-- `resource_permissions` row is the only thing that controls who can see or
-- mutate it; folder deletion explicitly leaves it alone.
ALTER TABLE dashboards ADD COLUMN folder_id TEXT REFERENCES dashboard_folders(id) ON DELETE SET NULL;

-- Supports the `folderId` filter on `GET /api/dashboards`. Co-located with
-- `org_id` because the list endpoint always filters by org first.
CREATE INDEX IF NOT EXISTS dashboards_folder_id_idx
  ON dashboards (org_id, folder_id);
