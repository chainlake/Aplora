-- Saved Query resource-permission integration (Batch 3 of
-- docs/chainlake-permission-model.md §8).
--
-- This migration does two things:
--   1. Add `saved_queries.data_connection_id` so a Saved Query can be
--      authoritatively associated with the `data_connections` row it runs
--      against. This is the link the `canPromoteScope` derived-resource
--      invariant (§3.2 / §6 invariant 1: "a Saved Query's scope can never
--      exceed its base Data Source's scope") needs at save / promotion time.
--      The column is nullable because pre-existing Saved Queries have no
--      recorded connection, and queries authored outside a project context
--      may resolve only to the org-level fallback.
--   2. Backfill `resource_permissions` rows for every pre-existing
--      `saved_queries` row. The backfill is idempotent: a re-run is a no-op
--      for rows that already have a matching `resource_permissions` entry
--      (NOT EXISTS guard).
--
-- Backfill scope decision: today Saved Queries are hard-coded Personal
-- (the API filters `AND user_id = ?` on every route). So every existing row
-- is backfilled to `scope = 'personal'` with the real owner
-- (`saved_queries.user_id`, which is NOT NULL — no placeholder needed, unlike
-- the Data Source backfill where `created_by` was missing). `project_id` is
-- metadata about which project the query was authored in, NOT evidence that
-- the query was ever shared — so we record it as `owner_project_id` but do
-- NOT infer scope from it.

ALTER TABLE saved_queries ADD COLUMN data_connection_id TEXT;

INSERT INTO resource_permissions (
  id, resource_type, resource_id, org_id, owner_user_id, owner_project_id,
  scope, shared_with_projects, shared_with_users,
  promoted_by, promoted_at, created_at, updated_at
)
SELECT
  lower(hex(randomblob(16)) || hex(randomblob(16))) AS id,
  'saved_query' AS resource_type,
  sq.id AS resource_id,
  sq.org_id,
  sq.user_id AS owner_user_id,
  sq.project_id AS owner_project_id,
  'personal' AS scope,
  '[]' AS shared_with_projects,
  '[]' AS shared_with_users,
  NULL AS promoted_by,
  NULL AS promoted_at,
  COALESCE(sq.created_at, datetime('now')) AS created_at,
  COALESCE(sq.updated_at, datetime('now')) AS updated_at
FROM saved_queries sq
WHERE NOT EXISTS (
  SELECT 1 FROM resource_permissions rp
  WHERE rp.resource_type = 'saved_query' AND rp.resource_id = sq.id
);
