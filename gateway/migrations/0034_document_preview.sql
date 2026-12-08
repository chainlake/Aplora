-- 0034_document_preview: human preview artifact for the Documents page.
-- Converted Office docs store a preview.pdf; PDFs/HTML/text preview from
-- their original bytes (preview_uri then points at the original object).
ALTER TABLE documents ADD COLUMN preview_uri TEXT;
