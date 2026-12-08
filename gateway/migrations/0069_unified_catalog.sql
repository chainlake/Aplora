-- Unified catalog: knowledge bindings + volume folders.
--
-- knowledge_bindings is the INDEPENDENT relation between a stored file and
-- the knowledge index (see docs/design/catalog-redesign.md). One row per
-- file (UNIQUE): the file stays in agent_uploads + MinIO either way;
-- binding only records the intent "this file is knowledge-enabled".
-- Processing state itself always derives from the documents row (backend
-- truth); unbinding deletes derived index data, never the original file.
-- Files uploaded with auto-indexing (knowledge page legacy, save, reindex,
-- web ingest) get an active binding at intent time; Volume uploads pass
-- autoIndex=0 and stay unbound until the user binds explicitly.
CREATE TABLE IF NOT EXISTS knowledge_bindings (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'removed')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(org_id, file_id)
);
CREATE INDEX IF NOT EXISTS knowledge_bindings_org_idx
  ON knowledge_bindings(org_id, status, updated_at DESC);

-- volume_folders: logical organization of Volume files. Physical storage is
-- untouched (MinIO keys stay flat); folders only group agent_uploads rows
-- via folder_id (NULL = Volume root). Rename cascades the materialized path
-- in code; delete requires the folder to be empty (409 otherwise).
CREATE TABLE IF NOT EXISTS volume_folders (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  parent_id TEXT,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(org_id, path)
);
CREATE INDEX IF NOT EXISTS volume_folders_org_parent_idx
  ON volume_folders(org_id, parent_id);

ALTER TABLE agent_uploads ADD COLUMN folder_id TEXT;
ALTER TABLE agent_uploads ADD COLUMN description TEXT;
