CREATE TABLE IF NOT EXISTS ai_shared_models (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(provider, model)
);

CREATE INDEX IF NOT EXISTS ai_shared_models_enabled_idx
  ON ai_shared_models (enabled, is_default DESC, name);

CREATE TABLE IF NOT EXISTS ai_organization_model_settings (
  organization_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  is_default INTEGER NOT NULL DEFAULT 0,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (organization_id, model_id),
  FOREIGN KEY (model_id) REFERENCES ai_shared_models(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS ai_organization_model_settings_lookup_idx
  ON ai_organization_model_settings (organization_id, enabled, is_default DESC);
