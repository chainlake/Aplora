-- 0044_document_caption_status: image caption health on documents rows.
--
-- `caption_status` is `ok` normally and `failed` when captioning could not
-- produce text (missing model license/permission, or transient failures
-- after the retry budget was spent). Failed-caption images degrade to
-- `ready` with zero chunks instead of `failed`, so the upload stays usable
-- (previewable, listed) while `search_knowledge` correctly skips them.
-- `caption_error` keeps the human-readable reason. History defaults to
-- `ok` (previously only successful captions reached `ready`; rows that
-- failed for other reasons keep their real status/error). Plain ALTERs:
-- valid SQLite AND Postgres. The pg rollup (migrations-pg/0001_init.sql)
-- carries the same columns plus IF NOT EXISTS ALTERs.
ALTER TABLE documents ADD COLUMN caption_status TEXT NOT NULL DEFAULT 'ok';
ALTER TABLE documents ADD COLUMN caption_error TEXT;

CREATE INDEX IF NOT EXISTS documents_caption_idx
  ON documents (org_id, caption_status);
