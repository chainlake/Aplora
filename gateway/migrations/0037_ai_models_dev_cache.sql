-- P0 model-picker metadata (opencode parity): single-row cache for a slim
-- projection of https://models.opencode.ai/api.json (cost, modalities,
-- reasoning + effort options, context limit, family, release date).
-- Refreshed lazily by gatewayAgentModels with a 24h TTL; display metadata
-- is best-effort, so a stale row is served when the upstream fetch fails.
-- Idempotent like the rest of this directory.
CREATE TABLE IF NOT EXISTS ai_models_dev_cache (
  id TEXT PRIMARY KEY,
  payload_json TEXT NOT NULL,
  fetched_at TEXT NOT NULL
);
