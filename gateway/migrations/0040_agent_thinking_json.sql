-- 0040_agent_thinking_json (Claude-style trace titles): persist per-step
-- thinking summaries ({step, summary}) on the assistant message row so
-- thread history can render the full trace timeline, not just tool calls.
-- Deliberately summary-only: full thinking text is tens of KB per step
-- and history never needs it (follow-ups use plain text; the console shows
-- its first-sentence heuristic live and titles from these rows on reload).
-- Summaries are model-generated (async summarizer in the AI SDK loop).
ALTER TABLE agent_messages ADD COLUMN thinking_json TEXT;
