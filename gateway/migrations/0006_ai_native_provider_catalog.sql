CREATE TABLE IF NOT EXISTS ai_native_provider_catalog (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  is_active INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT OR IGNORE INTO ai_native_provider_catalog (id, name, slug, is_active, sort_order, created_at, updated_at) VALUES
  ('native-amazon-bedrock', 'Amazon Bedrock', 'amazon-bedrock', 1, 10, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('native-anthropic', 'Anthropic', 'anthropic', 1, 20, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('native-azure-openai', 'Azure OpenAI', 'azure-openai', 1, 30, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('native-cerebras', 'Cerebras', 'cerebras', 1, 40, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('native-cohere', 'Cohere', 'cohere', 1, 50, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('native-deepseek', 'DeepSeek', 'deepseek', 1, 60, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('native-google-ai-studio', 'Google AI Studio', 'google-ai-studio', 1, 70, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('native-google-vertex-ai', 'Google Vertex AI', 'google-vertex-ai', 1, 80, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('native-groq', 'Groq', 'groq', 1, 90, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('native-mistral', 'Mistral AI', 'mistral', 1, 100, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('native-openai', 'OpenAI', 'openai', 1, 110, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('native-openrouter', 'OpenRouter', 'openrouter', 1, 120, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('native-perplexity', 'Perplexity', 'perplexity', 1, 130, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('native-xai', 'xAI', 'xai', 1, 140, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
