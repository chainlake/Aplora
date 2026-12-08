-- 0049_document_ocr_request: per-document OCR request flag (P3).
--
-- documents.ocr_requested marks scans that must parse with docling OCR on
-- (saved Knowledge scans; the legacy fast path is skipped for them and the
-- docling resultKey gains an -ocr suffix so OCR results never mix with
-- non-OCR caches). Ephemeral session OCR does NOT use this column — it
-- lives in agent_uploads.digest_json.ocr (no chunk/embed) and publishes a
-- workspace_item_updated event on completion. Plain DDL: valid SQLite AND
-- Postgres. The pg rollup (migrations-pg/0001_init.sql) carries the column.
ALTER TABLE documents ADD COLUMN ocr_requested INTEGER NOT NULL DEFAULT 0;
