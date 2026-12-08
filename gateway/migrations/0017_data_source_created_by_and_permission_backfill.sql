-- Data Source resource-permission backfill (Batch 2 / Part 2.1).
--
-- This migration does two things:
--   1. Add `data_connections.created_by` so `resource_permissions.owner_user_id`
--      has a real source for new connections. The column is nullable because
--      pre-existing rows have no recorded creator.
--   2. Backfill `resource_permissions` rows for every pre-existing
--      `data_connections` row. The backfill is idempotent: a re-run of this
--      migration is a no-op for rows that already have a matching
--      `resource_permissions` entry (NOT EXISTS guard).
--
-- Owner-placeholder decision: existing rows have NULL `created_by` and there
-- is no audit trail to recover the original creator. The spec asked us to
-- pick a sentinel value for `resource_permissions.owner_user_id` (which is
-- NOT NULL). We use the literal string `'unknown'` for backfilled rows:
--   - It is grep-able, so a future data-correction script can find them.
--   - It will never collide with a real Clerk subject id (which is
--     `user_xxx` or `user:xxx` shaped — see
--     src/auth/browser-identity.ts and console-identity.ts).
--   - Display code should treat `owner_user_id === 'unknown'` as "no
--     recorded creator" and hide / label the row accordingly.
-- If product wants a different placeholder (e.g. an org-level "system"
-- user), the change is a one-line edit here plus a display guard.

ALTER TABLE data_connections ADD COLUMN created_by TEXT;

INSERT INTO resource_permissions (
  id, resource_type, resource_id, org_id, owner_user_id, owner_project_id,
  scope, shared_with_projects, shared_with_users,
  promoted_by, promoted_at, created_at, updated_at
)
SELECT
  -- 32-char hex id; resource_permissions.id is TEXT and accepts any
  -- unique string. Format does not need to match `crypto.randomUUID()`
  -- since the column is not parsed back to a UUID elsewhere.
  lower(hex(randomblob(16)) || hex(randomblob(16))) AS id,
  'data_source' AS resource_type,
  dc.id AS resource_id,
  dc.org_id,
  'unknown' AS owner_user_id,
  dc.project_id AS owner_project_id,
  CASE WHEN dc.project_id IS NULL THEN 'org' ELSE 'project' END AS scope,
  '[]' AS shared_with_projects,
  '[]' AS shared_with_users,
  NULL AS promoted_by,
  NULL AS promoted_at,
  COALESCE(dc.created_at, datetime('now')) AS created_at,
  COALESCE(dc.updated_at, datetime('now')) AS updated_at
FROM data_connections dc
WHERE NOT EXISTS (
  SELECT 1 FROM resource_permissions rp
  WHERE rp.resource_type = 'data_source' AND rp.resource_id = dc.id
);
