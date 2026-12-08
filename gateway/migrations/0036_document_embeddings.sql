-- 0036_document_embeddings: fast lookup of chunks still awaiting vectors.
-- The embedding pass (and its sweeper retries) scans for NULL embeddings;
-- without this it table-scans document_chunks every run. Plain partial
-- index: valid SQLite AND Postgres (unlike the HNSW index, which lives only
-- in migrations-pg).
CREATE INDEX IF NOT EXISTS document_chunks_unembedded_idx
  ON document_chunks (document_id) WHERE embedding IS NULL;
