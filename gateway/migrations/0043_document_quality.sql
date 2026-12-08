-- 0043_document_quality: two-stage indexing support on documents.
--
-- `quality` marks which index pass produced the searchable chunks:
-- `basic` (fast legacy extract, seconds) or `enhanced` (docling, minutes).
-- Every `ready` row written before this migration is a docling product,
-- so history backfills as `enhanced`.
-- `enhance_status` tracks the background docling upgrade independently of
-- the main status machine (`none` for non-PDF/image rows that never
-- enhance, `pending`/`running`/`done`/`failed` otherwise); `enhance_error`
-- keeps the last enhance failure while the row stays `ready` + `basic`.
-- `enhance_attempts` is the enhance retry budget (independent of the main
-- `attempts` counter). Plain ALTERs: valid SQLite AND Postgres. The pg
-- rollup (migrations-pg/0001_init.sql) carries the same columns plus
-- IF NOT EXISTS ALTERs for existing databases.
ALTER TABLE documents ADD COLUMN quality TEXT NOT NULL DEFAULT 'enhanced';
ALTER TABLE documents ADD COLUMN enhance_status TEXT NOT NULL DEFAULT 'none';
ALTER TABLE documents ADD COLUMN enhance_error TEXT;
ALTER TABLE documents ADD COLUMN enhance_attempts INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS documents_enhance_idx
  ON documents (org_id, enhance_status, updated_at);
