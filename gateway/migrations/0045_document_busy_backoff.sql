-- 0045_document_busy_backoff: docling-busy backoff without burning retries.
--
-- A busy connector (HTTP 503 Docling overloaded) is congestion, not
-- failure: retrying immediately just re-queues. `not_before_at` holds the
-- earliest time the sweeper may reclaim the row; `busy_strikes` counts
-- consecutive busy hits and caps the total wait (MAX_BUSY_STRIKES, ~hours)
-- before the row finally fails. Neither touches `attempts` /
-- `enhance_attempts`, which keep counting only real failures. Plain
-- ALTERs: valid SQLite AND Postgres. The pg rollup
-- (migrations-pg/0001_init.sql) carries the same columns plus
-- IF NOT EXISTS ALTERs.
ALTER TABLE documents ADD COLUMN not_before_at TEXT;
ALTER TABLE documents ADD COLUMN busy_strikes INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS documents_not_before_idx
  ON documents (org_id, not_before_at);
