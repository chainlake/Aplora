-- 0035_agent_thread_pinned: pin flag for AI chat threads (assistant-ui spike).
-- Pinned threads sort before unpinned ones in the thread list.
ALTER TABLE agent_threads ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
