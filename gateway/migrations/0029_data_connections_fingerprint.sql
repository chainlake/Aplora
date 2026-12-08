-- Duplicate-connection detection (connection string + account) within an
-- org. No UNIQUE constraint yet: production already has pre-existing
-- duplicates (see delivery notes), and adding UNIQUE now would make this
-- migration fail on existing data. This column is nullable and only used
-- for the application-level pre-check in data-connections.ts. Revisit
-- adding `UNIQUE(org_id, fingerprint)` once existing duplicates are
-- manually cleaned up (now possible via the new DELETE endpoint).
ALTER TABLE data_connections ADD COLUMN fingerprint TEXT;
CREATE INDEX IF NOT EXISTS data_connections_org_fingerprint_idx ON data_connections (org_id, fingerprint);
