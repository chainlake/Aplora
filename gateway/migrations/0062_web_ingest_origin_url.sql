-- 0062_web_ingest_origin_url: attribution for web-ingested uploads (Plan 009).
--
-- agent_uploads.origin_url: the source page URL a row was scraped from
-- (source='web_ingest' rows only; NULL everywhere else). Attribution
-- metadata, never an authority: every refresh re-fetches this URL but
-- re-checks ownership (org_id + user_id) before reading or minting rows.
-- Fetched-at is the row's created_at (a fresh row IS the fetch); no new
-- timestamp column. No new index: the /api/web/sources query filters on
-- (org_id, user_id, source) and rides idx_agent_uploads_org_user.
ALTER TABLE agent_uploads ADD COLUMN origin_url TEXT;
