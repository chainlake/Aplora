-- 0050_digest_retry: failure count + next-retry gate for file digests (F4).
--
-- digest_attempts counts consecutive ensureFileDigest failures; the digest
-- is retried automatically with backoff until digest_next_retry_at, up to a
-- max after which it stays `failed` until a manual retry (or force).
-- Success resets both. Plain DDL: valid SQLite AND Postgres. The pg rollup
-- (migrations-pg/0001_init.sql) carries the same columns.
ALTER TABLE agent_uploads ADD COLUMN digest_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE agent_uploads ADD COLUMN digest_next_retry_at TEXT;
