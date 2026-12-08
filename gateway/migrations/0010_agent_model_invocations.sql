-- Provider-independent LLM usage ledger. A session can involve multiple model
-- calls (planning, tool selection, final synthesis), so this is deliberately
-- separate from tool_calls.
CREATE TABLE IF NOT EXISTS agent_model_invocations (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  project_id TEXT,
  session_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  model_id TEXT NOT NULL,
  input_tokens INTEGER,
  output_tokens INTEGER,
  total_tokens INTEGER,
  cost_usd REAL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (session_id) REFERENCES agent_threads(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS agent_model_invocations_session_idx
  ON agent_model_invocations (session_id, created_at);
