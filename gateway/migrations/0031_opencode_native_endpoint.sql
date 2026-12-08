-- Native OpenCode catalog row + per-model endpoint override.
--
-- 1) ai_native_provider_catalog: 'opencode' lets org/personal providers pick
--    the OpenCode entry from the console preset instead of hand-rolling a
--    custom base URL (which previously produced doubled endpoint paths like
--    …/v1/responses/responses). Call-time routing for tenant-native-opencode
--    goes through Cloudflare AI Gateway (custom-opencode-go route) — see
--    createModel in src/agents/service.ts.
-- 2) org_provider_models.endpoint: 'responses' | 'chat-completions', NULL =
--    LangChain default (responses whenever tools are bound). Required because
--    OpenCode serves different models on different endpoints (mimo on
--    chat/completions, muse-spark on responses) and the wrong one 500s.
INSERT OR IGNORE INTO ai_native_provider_catalog (id, name, slug, is_active, sort_order, created_at, updated_at) VALUES
  ('native-opencode', 'OpenCode', 'opencode', 1, 145, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);

ALTER TABLE org_provider_models ADD COLUMN endpoint TEXT CHECK (endpoint IN ('responses', 'chat-completions'));
