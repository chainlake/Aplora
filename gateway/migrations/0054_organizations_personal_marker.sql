-- Workspace flattening, Batch 1 (R1): stable personal-workspace marker.
--
-- NOTE: the `organizations` table itself only ever lived in
-- migrations-pg/0001_init.sql (production Postgres), never in migrations/
-- (sqlite/dev) -- the orphan tests create it by hand for the same reason.
-- The CREATE TABLE below closes that gap so this marker migration has a
-- table to alter in sqlite/dev too; it is a no-op everywhere the pg
-- rollup already created the table (fresh installs get both columns via
-- the rollup's own ADD COLUMN IF NOT EXISTS lines).
CREATE TABLE IF NOT EXISTS organizations (
  id           TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  created_by   TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

-- The auto-provisioned personal workspace used to be identifiable only by
-- its display name (`{email}'s Org`), which the orphan-reconciliation
-- self-heal matched on. Renaming the default to "My workspace" breaks
-- that match (every user's personal workspace would share the name), so
-- identity moves to these two columns instead; the display name stays
-- freely renamable:
--   is_personal   = 1 for auto-provisioned personal workspaces, 0 otherwise
--   personal_email = normalized (lowercase) owner email at provision time,
--                    NULL when the email was unavailable
-- Pre-marker rows (display_name `{email}'s Org`, both columns unset) are
-- still recognized by the legacy display-name match in
-- reconcileOrphanPersonalOrg; no backfill UPDATE is needed up front
-- because ensurePersonalOrgForUser heals the marker on read.
ALTER TABLE organizations ADD COLUMN is_personal INTEGER NOT NULL DEFAULT 0;
ALTER TABLE organizations ADD COLUMN personal_email TEXT;
