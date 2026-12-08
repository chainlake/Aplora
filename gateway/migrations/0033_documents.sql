-- 0033_documents: knowledge-base document registry + text chunks.
--
-- Documents are the RAG side of uploads: spreadsheets land as queryable
-- tables (existing chain), PDFs/Word/HTML land here. `documents` tracks one
-- row per uploaded file (parse artifacts in MinIO, status machine for the
-- async pipeline); `document_chunks` holds heading-aware text chunks.
-- `embedding` is filled by the embedding pass (P1, bge-m3 1024 dims) and
-- stays NULL for freshly chunked rows.
--
-- NOTE on `embedding VECTOR(1024)`: SQLite (test harness) accepts unknown
-- column types with NUMERIC affinity, so this file runs unchanged there;
-- the production pgvector index lives in migrations-pg/0001_init.sql (HNSW
-- syntax is not valid SQLite). `CREATE EXTENSION vector` is likewise
-- pg-only and lives only in migrations-pg (plus a manual one-time step on
-- existing databases — the migrate role is not a superuser).
CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  title TEXT NOT NULL,
  mime TEXT NOT NULL DEFAULT 'application/octet-stream',
  parsed_uri TEXT,
  parsed_md_uri TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  parser_version TEXT,
  chunk_count INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS documents_owner_idx
  ON documents (org_id, user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS documents_file_idx
  ON documents (org_id, file_id);
CREATE INDEX IF NOT EXISTS documents_status_idx
  ON documents (status, updated_at);

CREATE TABLE IF NOT EXISTS document_chunks (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  org_id TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  content TEXT NOT NULL,
  heading_path TEXT,
  page_start INTEGER,
  page_end INTEGER,
  embedding VECTOR(1024),
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS document_chunks_doc_idx
  ON document_chunks (document_id, chunk_index);
