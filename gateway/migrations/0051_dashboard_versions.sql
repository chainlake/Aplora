-- Batch 4: dashboard draft / publish / versions.
--
-- Editing model: `dashboards.dsl_json` is the DRAFT (editors with canMutate
-- see and change it). Published snapshots live in `dashboard_versions`;
-- `dashboards.published_version_id` points at the snapshot viewers
-- (canView without canMutate) read. Creation seeds a v1 published version
-- so viewers never go blank; legacy v1-chart boards (no dsl_json) are
-- untouched and keep their existing read behavior.
CREATE TABLE IF NOT EXISTS dashboard_versions (
  id TEXT PRIMARY KEY,
  dashboard_id TEXT NOT NULL,
  version_no INTEGER NOT NULL,
  spec_json TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'published' CHECK (state IN ('draft', 'published')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  note TEXT,
  UNIQUE (dashboard_id, version_no)
);

CREATE INDEX IF NOT EXISTS dashboard_versions_board_idx
  ON dashboard_versions (dashboard_id, version_no DESC);

ALTER TABLE dashboards ADD COLUMN published_version_id TEXT;

-- Backfill: every existing v2 board gets a v1 published version equal to
-- its current draft, so the read-path split changes nothing for viewers.
INSERT INTO dashboard_versions (id, dashboard_id, version_no, spec_json, state, created_by, created_at, note)
SELECT lower(hex(randomblob(16))), id, 1, dsl_json, 'published', user_id, created_at, 'Initial version (backfill)'
  FROM dashboards WHERE dsl_json IS NOT NULL;

UPDATE dashboards
  SET published_version_id = (
    SELECT id FROM dashboard_versions
    WHERE dashboard_versions.dashboard_id = dashboards.id AND version_no = 1
  )
  WHERE dsl_json IS NOT NULL;
