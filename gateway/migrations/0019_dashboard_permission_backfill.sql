-- Dashboard resource-permission integration (Batch 4 of
-- docs/chainlake-permission-model.md §5.1).
--
-- Backfills `resource_permissions` for every pre-existing `dashboards` row.
-- Idempotent via the NOT EXISTS guard: a re-run is a no-op for rows that
-- already have a matching resource_permissions entry.
--
-- Scope decision (explicitly NOT the Data Source backfill rule):
--   - `is_public = 1` → scope 'org' (that is the one and only existing
--     org-wide visibility switch on dashboards today).
--   - `is_public = 0` → scope 'personal' (dashboards are otherwise hard-coded
--     owner-only via `AND user_id = ?` in the API).
-- `project_id` is recorded as `owner_project_id` (metadata about where the
-- dashboard was authored) but does NOT drive the scope inference, exactly as
-- in the Saved Query backfill (Batch 3) — presence of a project does not mean
-- the dashboard was ever shared.
--
-- `is_public` is NOT dropped here. It remains a real column that the
-- scope-change hook (dashboard) keeps in sync with `resource_permissions.scope`
-- so existing code paths that read `is_public` (e.g. the frontend "Shared"
-- badge) keep returning consistent values.

INSERT INTO resource_permissions (
  id, resource_type, resource_id, org_id, owner_user_id, owner_project_id,
  scope, shared_with_projects, shared_with_users,
  promoted_by, promoted_at, created_at, updated_at
)
SELECT
  lower(hex(randomblob(16)) || hex(randomblob(16))) AS id,
  'dashboard' AS resource_type,
  d.id AS resource_id,
  d.org_id,
  d.user_id AS owner_user_id,
  d.project_id AS owner_project_id,
  CASE WHEN d.is_public = 1 THEN 'org' ELSE 'personal' END AS scope,
  '[]' AS shared_with_projects,
  '[]' AS shared_with_users,
  CASE WHEN d.is_public = 1 THEN d.user_id ELSE NULL END AS promoted_by,
  CASE WHEN d.is_public = 1 THEN COALESCE(d.updated_at, datetime('now')) ELSE NULL END AS promoted_at,
  COALESCE(d.created_at, datetime('now')) AS created_at,
  COALESCE(d.updated_at, datetime('now')) AS updated_at
FROM dashboards d
WHERE NOT EXISTS (
  SELECT 1 FROM resource_permissions rp
  WHERE rp.resource_type = 'dashboard' AND rp.resource_id = d.id
);
