-- Batch 4 (Console Logs page, opencode-style): per-invocation status for
-- the org inference log. Previously only successful calls were persisted
-- (and only with token counts), so a failed call was indistinguishable
-- from "no call". Idempotent like the rest of this directory.
ALTER TABLE agent_model_invocations ADD COLUMN status TEXT NOT NULL DEFAULT 'ok';
ALTER TABLE agent_model_invocations ADD COLUMN status_code INTEGER;
ALTER TABLE agent_model_invocations ADD COLUMN error_message TEXT;
ALTER TABLE agent_model_invocations ADD COLUMN duration_ms INTEGER;

-- Logs page reads newest-first per org; the existing index only covers
-- (session_id, created_at).
CREATE INDEX IF NOT EXISTS agent_model_invocations_org_time_idx
  ON agent_model_invocations (org_id, created_at DESC);
