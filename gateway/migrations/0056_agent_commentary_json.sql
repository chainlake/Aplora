-- 0056_agent_commentary_json (Run activity: commentary vs final answer)
--
-- The assistant message keeps the FINAL answer in `content`; the model's
-- public commentary between tool steps used to be merged into it (official
-- stream) or dropped (legacy loop). Storing it separately lets the console
-- rebuild one Run activity disclosure per turn: commentary + tools folded,
-- the final answer always visible.
--
-- Shape: JSON array of { step: number, text: string }, step-sorted.
ALTER TABLE agent_messages ADD COLUMN commentary_json TEXT;
