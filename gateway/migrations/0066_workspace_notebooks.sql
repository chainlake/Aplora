-- Notebook workspace: persisted multi-cell notebook documents.
--
-- A notebook is the editable development surface for a data preparation
-- pipeline (cells: markdown / sql / validation / output). Publishing a
-- notebook still flows exclusively through the existing workspace_datasets
-- handlers; dataset_id records the last published output so the pipeline
-- list can show Draft/Published state — it is metadata only, never an
-- execution input. Cells are stored as a JSON array (validated by the
-- Gateway before write).

CREATE TABLE IF NOT EXISTS workspace_notebooks (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  cells_json TEXT NOT NULL DEFAULT '[]',
  sources_json TEXT NOT NULL DEFAULT '[]',
  dataset_id TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS workspace_notebooks_org_updated_idx
  ON workspace_notebooks(org_id, updated_at DESC);
