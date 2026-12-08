-- 0063_web_ingest_dedup: durable idempotency identity for web-ingested uploads.
--
-- agent_uploads.dedup_key: content-addressed identity for source='web_ingest'
-- rows only — sha256 over (org_id, user_id, source, kind,
-- normalized origin_url, content sha256), computed by the gateway
-- (see web-ingestion.ts dedupKeyFor). The partial unique index makes the
-- identity race-safe: two concurrent ingests of the same bytes collide on
-- insert and the loser reuses the winner instead of minting a duplicate row.
--
-- agent_uploads.superseded_by: file id of the canonical row that replaces
-- this one (lazy reconciliation of pre-dedup duplicates). Normal listings
-- hide superseded rows; direct id lookups still serve them for audit.
ALTER TABLE agent_uploads ADD COLUMN dedup_key TEXT;
ALTER TABLE agent_uploads ADD COLUMN superseded_by TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uq_agent_uploads_dedup ON agent_uploads (dedup_key) WHERE dedup_key IS NOT NULL;
