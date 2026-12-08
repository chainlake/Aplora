-- 0047_file_digest: per-file digest cache (P2) + assistant tool digest (P2).
--
-- agent_uploads.digest_json: compact JSON summary generated async after
-- upload (never blocks the 201): tables reuse schema_json sheets/rows;
-- documents carry pages/chars/outline/scanned flags (+ text.json in S3);
-- images carry caption text; audio carries transcript head. digest_status
-- pending|ready|failed, digest_updated_at ISO timestamp. Failures never
-- affect file availability (readers treat missing digest as absent).
-- agent_messages.tool_digest: compressed summary of the round's tool calls
-- (names, arg sketch, result sketch <= cap, entity ids), written at
-- persist time so history rebuilds can cite results without re-querying.
-- The CREATE below mirrors the canonical agent_uploads shape (the sqlite
-- chain never created it — production reads it from the pg rollup); on
-- databases that already have the table it is a no-op and only the
-- ALTERs apply. Plain DDL: valid SQLite AND Postgres. The pg rollup
-- (migrations-pg/0001_init.sql) carries the same table + columns.
CREATE TABLE IF NOT EXISTS agent_uploads (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  mime TEXT NOT NULL DEFAULT 'application/octet-stream',
  size_bytes INTEGER NOT NULL DEFAULT 0,
  storage_key TEXT NOT NULL,
  table_slug TEXT,
  kind TEXT NOT NULL DEFAULT 'other',
  status TEXT NOT NULL DEFAULT 'ready',
  schema_json TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'api',
  is_ephemeral INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT,
  tags TEXT NOT NULL DEFAULT '[]',
  visibility TEXT NOT NULL DEFAULT 'project',
  UNIQUE (org_id, storage_key)
);
ALTER TABLE agent_uploads ADD COLUMN digest_json TEXT;
ALTER TABLE agent_uploads ADD COLUMN digest_status TEXT DEFAULT 'pending';
ALTER TABLE agent_uploads ADD COLUMN digest_updated_at TEXT;
ALTER TABLE agent_messages ADD COLUMN tool_digest TEXT;
