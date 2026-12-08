-- 0046_thread_items: session workspace items (upload/dashboard/chart/...).
--
-- One row per (thread, item): user uploads (added_via user_upload),
-- agent-generated dashboards/charts (added_via agent_generated), and
-- future P3 kinds (knowledge_doc, db_table — enum only, no writers yet).
-- removed_at implements soft-remove (DELETE sets it; rows stay for
-- audit/backfill idempotency). The partial unique index keeps a single
-- live row per (thread, type, ref); history (removed) rows may repeat it.
-- in_context = 0 excludes the item from turn attachments/history images.
-- Plain DDL: valid SQLite AND Postgres. The pg rollup
-- (migrations-pg/0001_init.sql) carries the same table plus IF NOT EXISTS.
CREATE TABLE IF NOT EXISTS thread_items (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  item_type TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  added_via TEXT NOT NULL,
  in_context INTEGER NOT NULL DEFAULT 1,
  added_in_message_id TEXT,
  added_at TEXT NOT NULL,
  removed_at TEXT
);

CREATE INDEX IF NOT EXISTS thread_items_thread_idx
  ON thread_items (thread_id, removed_at);

CREATE INDEX IF NOT EXISTS thread_items_owner_ref_idx
  ON thread_items (org_id, user_id, ref_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_thread_items_active
  ON thread_items (thread_id, item_type, ref_id) WHERE removed_at IS NULL;
