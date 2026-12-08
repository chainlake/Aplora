-- 0042_document_doc_meta: built-in file properties on indexed documents.
--
-- `doc_meta` is a JSON object like {"author": "...", "modified_by": "..."}
-- from the connector's metadata-only read (pypdf / docx core properties),
-- kept separate from the platform uploader. NULL when the file carries no
-- properties. Mirrors the pg rollup (migrations-pg/0001_init.sql).
ALTER TABLE documents ADD COLUMN doc_meta TEXT;
