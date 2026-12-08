-- 0057_agent_message_duration (Run activity: settled duration in history)
--
-- The console shows "Worked for 36s" while the run is live (client clock) and
-- fell back to a bare "Completed" after a reload, because nothing about the
-- run's length was persisted. Store the handler-measured turn duration here so
-- a refreshed thread renders the same label.
ALTER TABLE agent_messages ADD COLUMN duration_ms INTEGER;
