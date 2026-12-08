-- 0041_document_attempts: retry budget for transient indexing failures.
--
-- Large PDFs can exceed the 10-min docling parse budget and Workers AI can
-- 429/503 mid-embedding; those rows go back to `parsing` for a capped
-- sweeper retry instead of stranding in `failed`. `attempts` counts
-- consecutive transient failures (reset on every manual re-index /
-- re-upload); the worker gives up at MAX_INDEX_ATTEMPTS (3). Plain ALTER:
-- valid SQLite AND Postgres. The pg rollup file (migrations-pg/0001_init.sql)
-- carries the same column plus an IF NOT EXISTS ALTER for existing databases.
ALTER TABLE documents ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
