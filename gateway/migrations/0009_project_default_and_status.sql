-- Project selection state
ALTER TABLE projects ADD COLUMN is_default INTEGER NOT NULL DEFAULT 0;
ALTER TABLE projects ADD COLUMN is_disabled INTEGER NOT NULL DEFAULT 0;

-- Existing organizations receive one deterministic default project.
UPDATE projects AS project
SET is_default = 1
WHERE project.id = (
  SELECT candidate.id
  FROM projects AS candidate
  WHERE candidate.org_id = project.org_id
  ORDER BY candidate.updated_at DESC, candidate.id ASC
  LIMIT 1
);

CREATE UNIQUE INDEX projects_one_default_per_org_idx
  ON projects(org_id)
  WHERE is_default = 1;

CREATE INDEX projects_org_selection_idx
  ON projects(org_id, is_disabled, is_default DESC, updated_at DESC);
