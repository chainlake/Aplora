-- Notebook lineage on dataset versions (Plan: notebook lineage persistence).
--
-- A published dataset version records which notebook produced it
-- (`notebook_id`), the per-statement cell hashes compiled at publish time
-- (`notebook_cell_hashes_json`), and the metric bound at publish time
-- (`metric_id`). All three are nullable/empty-safe: versions published
-- before this migration (or from non-notebook flows) simply carry no
-- lineage. Reads never join — the console resolves the notebook separately.

ALTER TABLE workspace_dataset_versions ADD COLUMN notebook_id TEXT;
ALTER TABLE workspace_dataset_versions ADD COLUMN notebook_cell_hashes_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE workspace_dataset_versions ADD COLUMN metric_id TEXT;
CREATE INDEX IF NOT EXISTS workspace_dataset_versions_notebook_idx
  ON workspace_dataset_versions(dataset_id, notebook_id);
