-- =============================================================================
-- ChainLake Gateway — PostgreSQL bootstrap schema
--
-- This is the hand-merged FINAL schema of the 30 D1 migrations
-- (migrations/0001_gateway_core.sql … 0030_add_semantic_layer_source.sql),
-- flattened into one idempotent init script for Aiven Managed PostgreSQL.
--
-- Deliberate choices made while merging (do not "fix" these without reading):
--   * All TEXT/INTEGER/REAL column types are kept as-is — Postgres accepts them
--     and the application layer already treats booleans as INTEGER 0/1, JSON as
--     TEXT, and timestamps as TEXT (ISO-8601 strings).
--   * CHECK constraints, partial UNIQUE indexes (WHERE …), ON DELETE CASCADE /
--     SET NULL, and expression indexes (COALESCE(project_id, '')) are all valid
--     PostgreSQL syntax and are preserved verbatim.
--   * SQLite-only DML (backfills, INSERT OR IGNORE, datetime('now')) is dropped
--     because the database starts empty — no data migration is needed.
--   * Tables are ordered so every FOREIGN KEY target exists before the
--     referencing table. dashboards.folder_id (added by migration 0023) is
--     folded into the dashboards CREATE TABLE, so dashboard_folders is created
--     first.
--   * agent_thread_shares.token_idx is NOT recreated: the UNIQUE constraint on
--     token already produces an equivalent index in Postgres.
--
-- Idempotency: CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS, so a
-- re-run is a no-op. The native-provider catalog seed uses ON CONFLICT DO
-- NOTHING.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- 0001_gateway_core — agent_threads / agent_messages / dashboards /
--                     dashboard_charts (+ 0002 layout_json, 0007
--                     tool_calls_json, 0009 chart_id, 0028
--                     bound_variables_json)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS agent_threads (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS agent_threads_owner_idx
  ON agent_threads (org_id, user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS agent_threads_org_idx
  ON agent_threads (org_id, updated_at DESC);

-- assistant-ui thread pinning (spike): pinned threads sort first in the
-- thread list. Purely additive, so a plain IF NOT EXISTS is a genuine
-- no-op on every re-run (this file runs in full on every deploy).
ALTER TABLE agent_threads ADD COLUMN IF NOT EXISTS pinned INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS agent_messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content TEXT NOT NULL,
  chart_specs_json TEXT,
  tool_calls_json TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (thread_id) REFERENCES agent_threads(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS agent_messages_thread_idx
  ON agent_messages (thread_id, created_at);

-- ---------------------------------------------------------------------------
-- 0023_dashboard_folders — created before dashboards because
--                          dashboards.folder_id references it
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS dashboard_folders (
  id                TEXT PRIMARY KEY,
  org_id            TEXT NOT NULL,
  owner_user_id     TEXT NOT NULL,
  scope             TEXT NOT NULL CHECK (scope IN ('personal', 'org')),
  name              TEXT NOT NULL,
  parent_folder_id  TEXT REFERENCES dashboard_folders(id) ON DELETE CASCADE,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS dashboard_folders_org_idx
  ON dashboard_folders (org_id, scope, owner_user_id);
CREATE INDEX IF NOT EXISTS dashboard_folders_parent_idx
  ON dashboard_folders (parent_folder_id);

CREATE TABLE IF NOT EXISTS dashboards (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL,
  is_public INTEGER NOT NULL DEFAULT 0,
  folder_id TEXT REFERENCES dashboard_folders(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS dashboards_visibility_idx
  ON dashboards (org_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS dashboards_org_idx
  ON dashboards (org_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS dashboards_folder_id_idx
  ON dashboards (org_id, folder_id);

CREATE TABLE IF NOT EXISTS dashboard_charts (
  id TEXT PRIMARY KEY,
  dashboard_id TEXT NOT NULL,
  title TEXT NOT NULL,
  chart_spec_json TEXT NOT NULL,
  position INTEGER NOT NULL,
  layout_json TEXT,
  chart_id TEXT,
  bound_variables_json TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (dashboard_id) REFERENCES dashboards(id) ON DELETE CASCADE
);

-- ---------------------------------------------------------------------------
-- 0059_dashboard_refresh_schedules: scheduled refresh (interval-only for now)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS dashboard_refresh_schedules (
  id            TEXT PRIMARY KEY,
  org_id        TEXT NOT NULL,
  dashboard_id  TEXT NOT NULL,
  chart_id      TEXT,
  interval_seconds INTEGER NOT NULL CHECK (interval_seconds >= 300),
  enabled       INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  slayer_model_id TEXT,
  slayer_measures_json TEXT,
  slayer_dimensions_json TEXT,
  slayer_filters_json TEXT,
  next_run_at   TEXT NOT NULL,
  last_run_at   TEXT,
  last_status   TEXT CHECK (last_status IN ('success', 'failed', 'skipped') OR last_status IS NULL),
  failure_count INTEGER NOT NULL DEFAULT 0,
  created_by    TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  FOREIGN KEY (dashboard_id) REFERENCES dashboards(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS dashboard_refresh_due_idx
  ON dashboard_refresh_schedules (enabled, next_run_at);

CREATE TABLE IF NOT EXISTS dashboard_refresh_runs (
  id              TEXT PRIMARY KEY,
  schedule_id     TEXT NOT NULL,
  started_at      TEXT NOT NULL,
  finished_at     TEXT,
  status          TEXT NOT NULL CHECK (status IN ('running', 'success', 'failed')),
  refreshed_count INTEGER NOT NULL DEFAULT 0,
  skipped_count   INTEGER NOT NULL DEFAULT 0,
  error           TEXT,
  FOREIGN KEY (schedule_id) REFERENCES dashboard_refresh_schedules(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS dashboard_refresh_runs_schedule_idx
  ON dashboard_refresh_runs (schedule_id, started_at DESC);

-- 0032_dashboard_reports: analysis-report Markdown attached to a dashboard
-- (agent `compose_dashboard` / console canvas-save). One row per dashboard.
CREATE TABLE IF NOT EXISTS dashboard_reports (
  dashboard_id TEXT PRIMARY KEY REFERENCES dashboards(id) ON DELETE CASCADE,
  markdown TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

-- ---------------------------------------------------------------------------
-- 0033_documents: knowledge-base document registry + text chunks (RAG).
-- `CREATE EXTENSION` needs a superuser (the migrate role is not one), so on
-- existing databases it is a manual one-time step; fresh installs created
-- from a superuser-owned migrate run pick it up here. `embedding` is
-- bge-m3 1024 dims, filled by the embedding pass (NULL until then).
-- ---------------------------------------------------------------------------
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  title TEXT NOT NULL,
  mime TEXT NOT NULL DEFAULT 'application/octet-stream',
  parsed_uri TEXT,
  parsed_md_uri TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  parser_version TEXT,
  chunk_count INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  doc_meta TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS documents_owner_idx
  ON documents (org_id, user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS documents_file_idx
  ON documents (org_id, file_id);
CREATE INDEX IF NOT EXISTS documents_status_idx
  ON documents (status, updated_at);

CREATE TABLE IF NOT EXISTS document_chunks (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  org_id TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  content TEXT NOT NULL,
  heading_path TEXT,
  page_start INTEGER,
  page_end INTEGER,
  embedding VECTOR(1024),
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS document_chunks_doc_idx
  ON document_chunks (document_id, chunk_index);
CREATE INDEX IF NOT EXISTS document_chunks_embedding_hnsw_idx
  ON document_chunks USING hnsw (embedding vector_cosine_ops);
CREATE INDEX IF NOT EXISTS document_chunks_unembedded_idx
  ON document_chunks (document_id) WHERE embedding IS NULL;

-- 0034_document_preview: human preview artifact (converted preview.pdf, or
-- the original object for browser-native PDF/HTML/text). IF NOT EXISTS keeps
-- the every-deploy re-run safe.
ALTER TABLE documents ADD COLUMN IF NOT EXISTS preview_uri TEXT;

-- 0041_document_attempts: retry budget for transient indexing failures
-- (large-PDF parse timeouts, Workers AI 429/5xx). Mirrors
-- migrations/0041_document_attempts.sql.
ALTER TABLE documents ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0;

-- Knowledge (Phase 2): built-in file properties, kept separate from the
-- platform uploader. `doc_meta` is a JSON object like
-- {"author": "...", "modified_by": "..."} from the connector's metadata-only
-- read (pypdf / docx core properties); absent when the file carries none.
ALTER TABLE documents ADD COLUMN IF NOT EXISTS doc_meta TEXT;

-- 0044_document_caption_status: image caption health. Mirrors
-- migrations/0044_document_caption_status.sql. History defaults to `ok`
-- (only successful captions reached `ready` under the old machine).
ALTER TABLE documents ADD COLUMN IF NOT EXISTS caption_status TEXT NOT NULL DEFAULT 'ok';
ALTER TABLE documents ADD COLUMN IF NOT EXISTS caption_error TEXT;

CREATE INDEX IF NOT EXISTS documents_caption_idx
  ON documents (org_id, caption_status);

-- 0045_document_busy_backoff: docling-busy backoff. Mirrors
-- migrations/0045_document_busy_backoff.sql. History defaults to no
-- backoff and zero strikes.
ALTER TABLE documents ADD COLUMN IF NOT EXISTS not_before_at TEXT;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS busy_strikes INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS documents_not_before_idx
  ON documents (org_id, not_before_at);

-- 0043_document_quality: two-stage indexing. Mirrors
-- migrations/0043_document_quality.sql. Existing `ready` rows are docling
-- products, hence the `enhanced` default; new basic rows set `basic`
-- explicitly at insert time.
ALTER TABLE documents ADD COLUMN IF NOT EXISTS quality TEXT NOT NULL DEFAULT 'enhanced';
ALTER TABLE documents ADD COLUMN IF NOT EXISTS enhance_status TEXT NOT NULL DEFAULT 'none';
ALTER TABLE documents ADD COLUMN IF NOT EXISTS enhance_error TEXT;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS enhance_attempts INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS documents_enhance_idx
  ON documents (org_id, enhance_status, updated_at);

-- ---------------------------------------------------------------------------
-- 0003_ai_settings (+ 0004 provider_alias, 0005 provider_model_id,
--                   0010 one-default-per-org index)
-- ---------------------------------------------------------------------------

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
  provider_alias TEXT,
  provider_model_id TEXT,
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
CREATE UNIQUE INDEX IF NOT EXISTS ai_organization_model_one_default_idx
  ON ai_organization_model_settings(organization_id)
  WHERE is_default = 1;

-- ---------------------------------------------------------------------------
-- 0005_ai_provider_catalog
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS ai_providers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  provider_type TEXT NOT NULL CHECK (provider_type IN ('native', 'openai-compatible')),
  base_url TEXT,
  credential_alias TEXT,
  cloudflare_provider_id TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_provider_models (
  id TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL,
  name TEXT NOT NULL,
  model TEXT NOT NULL,
  parameters_json TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(provider_id, model),
  FOREIGN KEY (provider_id) REFERENCES ai_providers(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS ai_provider_models_provider_idx
  ON ai_provider_models (provider_id, is_active);

-- ---------------------------------------------------------------------------
-- 0006_ai_native_provider_catalog (+ reference seed data)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS ai_native_provider_catalog (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  is_active INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT INTO ai_native_provider_catalog (id, name, slug, is_active, sort_order, created_at, updated_at)
VALUES
  ('native-amazon-bedrock', 'Amazon Bedrock', 'amazon-bedrock', 1, 10,  to_char(CURRENT_TIMESTAMP, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(CURRENT_TIMESTAMP, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('native-anthropic', 'Anthropic', 'anthropic', 1, 20,  to_char(CURRENT_TIMESTAMP, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(CURRENT_TIMESTAMP, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('native-azure-openai', 'Azure OpenAI', 'azure-openai', 1, 30,  to_char(CURRENT_TIMESTAMP, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(CURRENT_TIMESTAMP, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('native-cerebras', 'Cerebras', 'cerebras', 1, 40,  to_char(CURRENT_TIMESTAMP, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(CURRENT_TIMESTAMP, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('native-cohere', 'Cohere', 'cohere', 1, 50,  to_char(CURRENT_TIMESTAMP, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(CURRENT_TIMESTAMP, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('native-deepseek', 'DeepSeek', 'deepseek', 1, 60,  to_char(CURRENT_TIMESTAMP, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(CURRENT_TIMESTAMP, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('native-google-ai-studio', 'Google AI Studio', 'google-ai-studio', 1, 70,  to_char(CURRENT_TIMESTAMP, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(CURRENT_TIMESTAMP, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('native-google-vertex-ai', 'Google Vertex AI', 'google-vertex-ai', 1, 80,  to_char(CURRENT_TIMESTAMP, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(CURRENT_TIMESTAMP, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('native-groq', 'Groq', 'groq', 1, 90,  to_char(CURRENT_TIMESTAMP, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(CURRENT_TIMESTAMP, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('native-mistral', 'Mistral AI', 'mistral', 1, 100, to_char(CURRENT_TIMESTAMP, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(CURRENT_TIMESTAMP, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('native-openai', 'OpenAI', 'openai', 1, 110, to_char(CURRENT_TIMESTAMP, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(CURRENT_TIMESTAMP, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('native-openrouter', 'OpenRouter', 'openrouter', 1, 120, to_char(CURRENT_TIMESTAMP, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(CURRENT_TIMESTAMP, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('native-perplexity', 'Perplexity', 'perplexity', 1, 130, to_char(CURRENT_TIMESTAMP, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(CURRENT_TIMESTAMP, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('native-xai', 'xAI', 'xai', 1, 140, to_char(CURRENT_TIMESTAMP, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(CURRENT_TIMESTAMP, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
ON CONFLICT DO NOTHING;

-- ---------------------------------------------------------------------------
-- 0008_add_projects (+ 0009 is_default / is_disabled + selection indexes)
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- Workspace flattening (Batch 5): the project layer is gone. The
-- `projects` / `project_members` tables (and their indexes) are NOT
-- created on fresh installs. Existing databases are cleaned by the
-- "drop project objects" block near the end of this file
-- (DROP TABLE IF EXISTS ... -- re-runnable on every deploy).
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- 0009_query_chart_assets (queries / charts / tool_calls /
--                          dashboard_chart_assets) with the final CHECK
--                          values from rebuilds 0026 (queries.source +
--                          'metric_query') and 0027 (charts.source + 'metric')
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS queries (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  sql_text TEXT NOT NULL,
  params_json TEXT,
  source TEXT NOT NULL CHECK (source IN ('ai_agent', 'data_explorer', 'dashboard_refresh', 'scheduled', 'metric_query')),
  session_id TEXT,
  executed_by TEXT NOT NULL,
  database_name TEXT,
  table_refs_json TEXT,
  status TEXT NOT NULL CHECK (status IN ('running', 'success', 'failed', 'timeout', 'cancelled')),
  row_count INTEGER,
  duration_ms INTEGER,
  bytes_scanned INTEGER,
  error_message TEXT,
  result_schema_json TEXT,
  result_sample_json TEXT,
  created_at TEXT NOT NULL,
  finished_at TEXT,
  FOREIGN KEY (session_id) REFERENCES agent_threads(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS queries_owner_idx ON queries (org_id, executed_by, created_at DESC);
CREATE INDEX IF NOT EXISTS queries_session_idx ON queries (session_id, created_at);

CREATE TABLE IF NOT EXISTS charts (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  query_id TEXT,
  chart_type TEXT NOT NULL,
  config_json TEXT NOT NULL,
  title TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('ai_agent_session', 'dashboard_manual', 'metric')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  metric_refs_json TEXT,
  FOREIGN KEY (query_id) REFERENCES queries(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS charts_query_idx ON charts (query_id, created_at DESC);

CREATE TABLE IF NOT EXISTS tool_calls (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  input_params_json TEXT,
  output_summary TEXT,
  linked_query_id TEXT,
  linked_chart_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'success', 'failed')),
  duration_ms INTEGER,
  token_cost INTEGER,
  created_at TEXT NOT NULL,
  FOREIGN KEY (session_id) REFERENCES agent_threads(id) ON DELETE CASCADE,
  FOREIGN KEY (linked_query_id) REFERENCES queries(id) ON DELETE SET NULL,
  FOREIGN KEY (linked_chart_id) REFERENCES charts(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS tool_calls_session_idx ON tool_calls (session_id, created_at);

CREATE TABLE IF NOT EXISTS dashboard_chart_assets (
  dashboard_id TEXT NOT NULL,
  chart_id TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  PRIMARY KEY (dashboard_id, chart_id),
  FOREIGN KEY (dashboard_id) REFERENCES dashboards(id) ON DELETE CASCADE,
  FOREIGN KEY (chart_id) REFERENCES charts(id) ON DELETE CASCADE
);

-- ---------------------------------------------------------------------------
-- 0010_agent_model_invocations
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS agent_model_invocations (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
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

-- ---------------------------------------------------------------------------
-- 0013_data_connections (+ 0015 project_id, 0017 created_by,
--                        0029 fingerprint)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS data_connections (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  name TEXT NOT NULL,
  db_type TEXT NOT NULL DEFAULT 'clickhouse',
  config_json TEXT NOT NULL,
  created_by TEXT,
  fingerprint TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS data_connections_org_idx ON data_connections (org_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS data_connections_org_fingerprint_idx ON data_connections (org_id, fingerprint);

-- ---------------------------------------------------------------------------
-- 0014_saved_queries (+ 0018 data_connection_id)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS saved_queries (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  database_name TEXT,
  sql_text TEXT NOT NULL,
  params_json TEXT,
  data_connection_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_saved_queries_org_user ON saved_queries (org_id, user_id, updated_at DESC);

-- ---------------------------------------------------------------------------
-- 0016_permissions_foundation with the widened resource_type CHECK from
-- rebuild 0025 (adds 'semantic_model') and workspace datasets, plus the widened
-- action CHECK from rebuild 0020 (adds share_link_created / share_link_revoked)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS resource_permissions (
  id TEXT PRIMARY KEY,
  resource_type TEXT NOT NULL CHECK (resource_type IN (
    'data_source', 'saved_query', 'dashboard', 'chart',
    'agent_session', 'knowledge_doc', 'skill', 'semantic_model', 'dataset'
  )),
  resource_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  -- `project` was a valid scope value until
  -- docs/chainlake-permission-model.md Batch 5 (§3.1/§7) retired it
  -- entirely -- a project is organizational furniture (a folder), not a
  -- permission tier, going forward. This inline CHECK only affects a
  -- brand-new database; see the ALTER TABLE further down for how the
  -- constraint is actually updated on an existing one, and the UPDATE
  -- right before it for how existing 'project'-scoped rows are migrated.
  scope TEXT NOT NULL DEFAULT 'personal' CHECK (scope IN ('personal', 'org', 'platform')),
  shared_with_users TEXT NOT NULL DEFAULT '[]',     -- JSON array of user ids
  promoted_by TEXT,
  promoted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Retire Data Apps (removed 2026-11-20: console dropped the nav + pages,
-- gateway dropped the API, agent tools, and tables). Convergence for
-- existing databases (the initContainer replays this whole file on every
-- deploy): delete orphan permission/promotion rows FIRST, then drop the
-- tables — the narrowed CHECKs below validate existing rows, so orphans
-- must be gone before those ADD CONSTRAINTs run. Fresh databases may not
-- have these tables yet (created later in this file), so guard both
-- DELETEs with an existence check -- same effect on legacy databases,
-- no-op on fresh ones.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'resource_permissions') THEN
    DELETE FROM resource_permissions WHERE resource_type = 'data_app';
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'scope_promotion_requests') THEN
    DELETE FROM scope_promotion_requests WHERE resource_type = 'data_app';
  END IF;
END $$;
DROP TABLE IF EXISTS data_app_versions;
DROP TABLE IF EXISTS data_apps;

-- Idempotently widen existing production installations too. The inline CHECK
-- above covers fresh databases; PostgreSQL's generated constraint name is
-- stable for this table/column. NOTE: this list must stay identical to the
-- second DROP + re-ADD block in the retired-0067 section below — the
-- initContainer replays the whole file on every pod start, and the two
-- lists must narrow in lockstep.
ALTER TABLE resource_permissions DROP CONSTRAINT IF EXISTS resource_permissions_resource_type_check;
ALTER TABLE resource_permissions ADD CONSTRAINT resource_permissions_resource_type_check
  CHECK (resource_type IN (
    'data_source', 'saved_query', 'dashboard', 'chart', 'agent_session',
    'knowledge_doc', 'skill', 'semantic_model', 'dataset', 'app'
  ));

CREATE UNIQUE INDEX IF NOT EXISTS resource_permissions_resource_idx
  ON resource_permissions(resource_type, resource_id);
CREATE INDEX IF NOT EXISTS resource_permissions_org_idx
  ON resource_permissions(org_id, resource_type, scope);

-- Batch 5 data migration (docs/chainlake-permission-model.md §3.1/§7):
-- `project` scope is retired. Every existing row that still has it becomes
-- `org` -- the closest equivalent under the new model (any org member can
-- already see/edit it going forward, matching §3.4's "team-shared means
-- team-editable"; `owner_project_id` is untouched, so which folder the
-- resource is filed under is unaffected). This UPDATE must run BEFORE the
-- ALTER TABLE below tightens the CHECK constraint, or the constraint
-- change would fail against any row still holding 'project'. Naturally
-- idempotent: after the first real run there are no more 'project' rows
-- left, so every subsequent deploy's re-run of this file is a no-op here.
UPDATE resource_permissions SET scope = 'org' WHERE scope = 'project';

-- Tighten the CHECK constraint on an EXISTING table -- CREATE TABLE IF NOT
-- EXISTS above only affects a table that doesn't exist yet, so on every
-- environment that already has this table, the constraint change has to
-- happen here explicitly. DROP + re-ADD (rather than an in-place ALTER,
-- which Postgres doesn't support for CHECK constraints) is idempotent:
-- safe to re-run on every deploy, whether or not the constraint has
-- already been narrowed. Relies on Postgres's default auto-generated name
-- for an unnamed single-column CHECK (`{table}_{column}_check`) -- true
-- for this constraint since it was never given an explicit name above.
ALTER TABLE resource_permissions DROP CONSTRAINT IF EXISTS resource_permissions_scope_check;
ALTER TABLE resource_permissions ADD CONSTRAINT resource_permissions_scope_check
  CHECK (scope IN ('personal', 'org', 'platform'));

CREATE TABLE IF NOT EXISTS scope_promotion_requests (
  id TEXT PRIMARY KEY,
  resource_type TEXT NOT NULL CHECK (resource_type IN (
    'data_source', 'saved_query', 'dashboard', 'chart',
    'agent_session', 'knowledge_doc', 'skill', 'semantic_model'
  )),
  resource_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  -- `project` retired from both columns below -- see the Batch 5 migration
  -- block further down for how existing rows and the constraints
  -- themselves are handled on an existing database.
  requested_scope TEXT NOT NULL CHECK (requested_scope IN ('org', 'platform')),
  current_scope TEXT NOT NULL CHECK (current_scope IN ('personal', 'org', 'platform')),
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  reviewed_by TEXT,
  reviewed_at TEXT,
  review_note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS scope_promotion_requests_org_status_idx
  ON scope_promotion_requests(org_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS scope_promotion_requests_resource_idx
  ON scope_promotion_requests(resource_type, resource_id, created_at DESC);

-- Batch 5 data migration, continued (see the resource_permissions block
-- above for the main explanation). Two columns here instead of one, and
-- `requested_scope` gets an extra step first: a *pending* request for
-- `project` scope represents someone's still-open, not-yet-reviewed ask --
-- silently reinterpreting that as a request for the broader `org` scope
-- would grant more than they asked for (or than a reviewer would expect
-- when they read it), so those are explicitly cancelled instead of
-- rewritten. Already-approved/rejected/cancelled rows are just historical
-- record at that point (not actionable), so their `requested_scope`/
-- `current_scope` values are safely rewritten to `org` for
-- constraint-compliance without changing anyone's access.
UPDATE scope_promotion_requests
   SET status = 'cancelled',
       review_note = COALESCE(review_note, '') ||
         CASE WHEN review_note IS NULL OR review_note = '' THEN '' ELSE ' ' END ||
         '[Auto-cancelled: project scope was retired before this request was reviewed.]',
       updated_at = to_char(CURRENT_TIMESTAMP, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
 WHERE status = 'pending' AND requested_scope = 'project';

UPDATE scope_promotion_requests SET requested_scope = 'org' WHERE requested_scope = 'project';
UPDATE scope_promotion_requests SET current_scope = 'org' WHERE current_scope = 'project';

ALTER TABLE scope_promotion_requests DROP CONSTRAINT IF EXISTS scope_promotion_requests_requested_scope_check;
ALTER TABLE scope_promotion_requests ADD CONSTRAINT scope_promotion_requests_requested_scope_check
  CHECK (requested_scope IN ('org', 'platform'));
ALTER TABLE scope_promotion_requests DROP CONSTRAINT IF EXISTS scope_promotion_requests_current_scope_check;
ALTER TABLE scope_promotion_requests ADD CONSTRAINT scope_promotion_requests_current_scope_check
  CHECK (current_scope IN ('personal', 'org', 'platform'));

CREATE TABLE IF NOT EXISTS permission_audit_log (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN (
    'scope_changed', 'shared_with_changed',
    'promotion_requested', 'promotion_approved', 'promotion_rejected',
    'share_link_created', 'share_link_revoked'
  )),
  actor_user_id TEXT NOT NULL,
  before_json TEXT,
  after_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS permission_audit_log_org_idx
  ON permission_audit_log(org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS permission_audit_log_resource_idx
  ON permission_audit_log(resource_type, resource_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- 0020_agent_thread_shares
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS agent_thread_shares (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES agent_threads(id) ON DELETE CASCADE,
  org_id TEXT NOT NULL,
  created_by TEXT NOT NULL,
  token TEXT NOT NULL UNIQUE,
  expires_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL,
  shared_by_name TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS agent_thread_shares_thread_idx
  ON agent_thread_shares (thread_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- 0021_org_providers (+ 0022 native_provider_slug)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS org_providers (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('org', 'personal')),
  owner_user_id TEXT,
  name TEXT NOT NULL,
  provider_type TEXT NOT NULL CHECK (provider_type IN ('native', 'openai-compatible')),
  base_url TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL,
  native_provider_slug TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS org_providers_org_idx ON org_providers (org_id, scope);
CREATE INDEX IF NOT EXISTS org_providers_owner_idx ON org_providers (owner_user_id) WHERE owner_user_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS org_provider_models (
  id TEXT PRIMARY KEY,
  org_provider_id TEXT NOT NULL REFERENCES org_providers(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  model TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(org_provider_id, model)
);

CREATE INDEX IF NOT EXISTS org_provider_models_provider_idx ON org_provider_models (org_provider_id, is_active);

CREATE TABLE IF NOT EXISTS tenant_provider_credentials (
  id TEXT PRIMARY KEY,
  org_provider_id TEXT NOT NULL REFERENCES org_providers(id) ON DELETE CASCADE,
  ciphertext TEXT NOT NULL,
  iv TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(org_provider_id)
);

-- ---------------------------------------------------------------------------
-- 0025_add_semantic_models (+ 0030 source)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS semantic_models (
  id                  TEXT PRIMARY KEY,
  org_id              TEXT NOT NULL,
  data_connection_id  TEXT NOT NULL,
  name                TEXT NOT NULL,
  base_table          TEXT NOT NULL,
  primary_key         TEXT,
  time_column         TEXT,
  dimensions_json     TEXT NOT NULL DEFAULT '[]',
  created_by          TEXT NOT NULL,
  source              TEXT NOT NULL DEFAULT 'ai_agent' CHECK (source IN ('ai_agent', 'manual')),
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS semantic_models_org_idx ON semantic_models (org_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS semantic_models_connection_idx ON semantic_models (data_connection_id);
CREATE UNIQUE INDEX IF NOT EXISTS semantic_models_name_uniq ON semantic_models (org_id, name);

-- ---------------------------------------------------------------------------
-- 0026_add_metrics (+ 0030 source, + 0058 formula)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS metrics (
  id           TEXT PRIMARY KEY,
  org_id       TEXT NOT NULL,
  model_id     TEXT NOT NULL,
  name         TEXT NOT NULL,
  aggregation  TEXT NOT NULL CHECK (aggregation IN ('sum','count','avg','min','max','count_distinct')),
  expression   TEXT,
  formula      TEXT,
  filters_json TEXT NOT NULL DEFAULT '[]',
  created_by   TEXT NOT NULL,
  source       TEXT NOT NULL DEFAULT 'ai_agent' CHECK (source IN ('ai_agent', 'manual')),
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS metrics_org_idx ON metrics (org_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS metrics_model_idx ON metrics (model_id);

-- ---------------------------------------------------------------------------
-- 0060_add_semantic_model_relationships (Model view Phase 1)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS semantic_model_relationships (
  id                     TEXT PRIMARY KEY,
  org_id                 TEXT NOT NULL,
  source_model_id        TEXT NOT NULL,
  target_model_id        TEXT NOT NULL,
  source_columns_json    TEXT NOT NULL DEFAULT '[]',
  target_columns_json    TEXT NOT NULL DEFAULT '[]',
  cardinality            TEXT NOT NULL CHECK (cardinality IN (
                           'one_to_one', 'one_to_many', 'many_to_one', 'many_to_many')),
  cross_filter_direction TEXT NOT NULL DEFAULT 'single'
                           CHECK (cross_filter_direction IN ('single', 'both')),
  join_type              TEXT NOT NULL DEFAULT 'left'
                           CHECK (join_type IN ('left', 'inner')),
  is_active              INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  name                   TEXT NOT NULL,
  description            TEXT,
  source                 TEXT NOT NULL DEFAULT 'ai_agent'
                           CHECK (source IN ('ai_agent', 'manual')),
  created_by             TEXT NOT NULL,
  created_at             TEXT NOT NULL,
  updated_at             TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS semantic_model_relationships_org_idx
  ON semantic_model_relationships (org_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS semantic_model_relationships_source_idx
  ON semantic_model_relationships (org_id, source_model_id);
CREATE INDEX IF NOT EXISTS semantic_model_relationships_target_idx
  ON semantic_model_relationships (org_id, target_model_id);
CREATE UNIQUE INDEX IF NOT EXISTS semantic_model_relationships_name_uniq
  ON semantic_model_relationships (org_id, source_model_id, name);

-- ---------------------------------------------------------------------------
-- 0028_add_dashboard_variables
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS dashboard_variables (
  id TEXT PRIMARY KEY,
  dashboard_id TEXT NOT NULL,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('date_range', 'dimension_filter', 'text')),
  config_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(dashboard_id, name),
  FOREIGN KEY (dashboard_id) REFERENCES dashboards(id) ON DELETE CASCADE
);

-- ---------------------------------------------------------------------------
-- 0031_add_account_deletion_requests (Phase 2 Part A, Batch 3)
-- ---------------------------------------------------------------------------
-- 30-day soft-delete buffer for self-service account deletion. Zitadel's own
-- deletion (User v2 DeleteUser, used by RemoveMyUser-style self-service too)
-- is immediate and irreversible with no native grace period -- this table is
-- how Chainlake adds one on top, per the "similar to Supabase" decision.
--
-- Deliberately does NOT touch the Zitadel account at request time: the
-- account stays fully usable during the 30-day window (matches Supabase's
-- own behavior -- the resource stays usable during its grace period, not
-- immediately locked), so cancelling is a pure local-row update with no
-- Zitadel call needed. Only the scheduled sweep
-- (runScheduledAccountDeletions in src/api/account-deletion.ts) performs the
-- actual, irreversible Zitadel DeleteUser call, and only once scheduled_for
-- has passed.
CREATE TABLE IF NOT EXISTS account_deletion_requests (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL,   -- Zitadel `sub`, same identifier used as ctx.sub everywhere else in this codebase
  requested_at  TEXT NOT NULL,
  scheduled_for TEXT NOT NULL,   -- requested_at + 30 days; the sweep's cutoff
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'cancelled', 'executed')),
  cancelled_at  TEXT,
  executed_at   TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

-- A user can only have one ACTIVE pending deletion request at a time -- a
-- partial unique index (not a plain UNIQUE on user_id) so a cancelled or
-- already-executed historical row doesn't block a later new request.
CREATE UNIQUE INDEX IF NOT EXISTS account_deletion_requests_pending_uniq
  ON account_deletion_requests (user_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS account_deletion_requests_sweep_idx
  ON account_deletion_requests (scheduled_for) WHERE status = 'pending';


-- ---------------------------------------------------------------------------
-- Batch 0 (org name/URL migration) -- decouple the org DISPLAY name users see
-- from Zitadel's own `name` attribute on the organization object.
--
-- Why this table exists at all: Zitadel's AddOrganization/UpdateOrganization
-- enforce `name` uniqueness INSTANCE-WIDE (confirmed from zitadel.com/docs:
-- "Name is the unique name of the organization to be created. This must be
-- unique across the instance") -- found the hard way via real testing, when
-- one customer's "9RR" collided with an unrelated customer's identically-named
-- org on the same shared instance. That's an implementation detail of
-- Zitadel's own org model, not something Chainlake customers should ever be
-- able to see or be blocked by. From this batch forward, Zitadel's own `name`
-- field is set to an opaque, never-displayed placeholder at creation time and
-- never read for display again anywhere in this codebase -- the string a
-- customer actually sees and can rename freely (including to something another
-- customer is also using) lives ONLY here.
CREATE TABLE IF NOT EXISTS organizations (
  id           TEXT PRIMARY KEY,  -- Zitadel organizationId -- same id used in ctx.organizations[].id, X-Org-Id, ListAuthorizations, etc. Not a separately-generated value.
  display_name TEXT NOT NULL,
  created_by   TEXT,              -- Zitadel user id (ctx.sub) of the creator, where known -- null for rows backfilled from existing orgs whose original creator isn't tracked here.
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

-- Workspace flattening, Batch 1 (R1): stable personal-workspace marker.
-- The auto-provisioned personal workspace used to be identifiable only by
-- its display name (`{email}'s Org`); identity now lives in these two
-- columns so the display name ("My workspace") can be shared across users
-- and renamed freely. Pure ADD COLUMNs, re-runnable via IF NOT EXISTS.
-- See migrations/0054_organizations_personal_marker.sql (sqlite/dev).
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS is_personal INTEGER NOT NULL DEFAULT 0;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS personal_email TEXT;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS plan TEXT NOT NULL DEFAULT 'free';
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS force_mfa INTEGER NOT NULL DEFAULT 0;

-- ---------------------------------------------------------------------------
-- Notification Center backend, Phase 1. See
-- notification-center-backend-design.md (chainlake-infra or the design doc
-- shared alongside this batch) for the full rationale -- short version:
-- every notification is fanned out to explicit recipient rows AT WRITE
-- TIME (notification_recipients), never resolved at read time from an
-- org-wide scope, so every read/write in src/api/notifications.ts only
-- ever needs "WHERE user_id = ctx.sub", no org-admin/org-member
-- re-validation like org-admin.ts/org-security.ts need.

-- One row per logical notification EVENT (an org invite sent, a role
-- change, a force-MFA toggle, etc.) -- content is shared across every
-- recipient of that event, not duplicated per-recipient.
CREATE TABLE IF NOT EXISTS notifications (
  id           TEXT PRIMARY KEY,
  type         TEXT NOT NULL,   -- fixed vocabulary, see NOTIFICATION_TYPES in the gateway, e.g. 'org.invite.received'
  title        TEXT NOT NULL,
  body         TEXT NOT NULL,
  actions      TEXT,            -- JSON array of {id,label,type,style,href} -- NOT per-recipient executed state, see notification_recipients.executed_action_ids
  org_id       TEXT,            -- the organization this event happened in, if any (nullable for pure-personal events)
  created_by   TEXT,            -- Zitadel user id (ctx.sub) who caused this event, where known -- null for system/sweep-triggered events
  context_id   TEXT,            -- id of the underlying resource this notification is about (e.g. a scope_promotion_requests.id), used by Phase 2's api_call action registry to know what to operate on -- unused by any Phase 1 trigger, added now so Phase 2 doesn't need a schema change
  created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS notifications_org_idx ON notifications (org_id);

-- One row per (notification, recipient) pair -- this is what every
-- read/write in src/api/notifications.ts actually operates on.
-- `executed_action_ids` tracks which of `notifications.actions` THIS
-- recipient has run; `superseded` is for the Phase 2 multi-recipient
-- case where one recipient's action execution resolves the underlying
-- resource for everyone else too (e.g. one admin approving a promotion
-- request the others were also notified about) -- unused by any Phase 1
-- trigger (all Phase 1 notifications are single-recipient or,
-- for the org-wide force-MFA broadcast, have no actions to execute at
-- all), included now so Phase 2 doesn't need a schema change.
CREATE TABLE IF NOT EXISTS notification_recipients (
  id                   TEXT PRIMARY KEY,
  notification_id      TEXT NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
  user_id              TEXT NOT NULL,   -- Zitadel `sub`, same identifier used as ctx.sub everywhere else
  status               TEXT NOT NULL DEFAULT 'unread' CHECK (status IN ('unread', 'read', 'archived')),
  executed_action_ids  TEXT NOT NULL DEFAULT '[]',  -- JSON array of action ids this recipient has run
  superseded           BOOLEAN NOT NULL DEFAULT FALSE,
  read_at              TEXT,
  created_at           TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS notification_recipients_inbox_idx
  ON notification_recipients (user_id, status, created_at DESC);
-- A recipient should only ever appear once per notification.
CREATE UNIQUE INDEX IF NOT EXISTS notification_recipients_uniq
  ON notification_recipients (notification_id, user_id);
-- Backs the 90-day cleanup sweep's age-cutoff scan
-- (runNotificationCleanupSweep in src/api/notifications.ts).
CREATE INDEX IF NOT EXISTS notification_recipients_created_at_idx
  ON notification_recipients (created_at);

-- ---------------------------------------------------------------------------
-- Marketing site "Request access" leads. Public, unauthenticated write path
-- (see server.ts's early bypass for POST /api/public/leads, same pattern as
-- /api/health -- reaches this table before any Zitadel/console identity
-- check runs, since a marketing-site visitor has neither). Restored version
-- of the old chainlake-web `public.leads` Supabase table (see
-- chainlake-web/docs/supabase-leads.sql) now backed by this gateway's own
-- Aiven Postgres instead of a separate Supabase project -- one fewer
-- external dependency, and it lives next to every other piece of app data.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS leads (
  id            TEXT PRIMARY KEY,
  request_type  TEXT NOT NULL DEFAULT 'access_request' CHECK (request_type IN ('access_request', 'contact', 'waitlist')),
  name          TEXT NOT NULL,
  email         TEXT NOT NULL,
  company       TEXT,
  use_case      TEXT,
  message       TEXT,
  source_path   TEXT NOT NULL DEFAULT '/',
  ip_address    TEXT,
  user_agent    TEXT,
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS leads_created_at_idx ON leads (created_at DESC);
CREATE INDEX IF NOT EXISTS leads_email_idx ON leads (email);
CREATE INDEX IF NOT EXISTS leads_ip_address_idx ON leads (ip_address);

-- 0031_opencode_native_endpoint
-- ---------------------------------------------------------------------------
-- Native OpenCode catalog row + per-model endpoint override (mirrors
-- migrations/0031_opencode_native_endpoint.sql). ON CONFLICT DO NOTHING keeps
-- the init idempotent across pod restarts.
INSERT INTO ai_native_provider_catalog (id, name, slug, is_active, sort_order, created_at, updated_at)
VALUES
  ('native-opencode', 'OpenCode', 'opencode', 1, 145, to_char(CURRENT_TIMESTAMP, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(CURRENT_TIMESTAMP, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
ON CONFLICT (id) DO NOTHING;

ALTER TABLE org_provider_models ADD COLUMN IF NOT EXISTS endpoint TEXT CHECK (endpoint IN ('responses', 'chat-completions'));

-- 0032_agent_uploads (plan 006: composer file storage)
-- ---------------------------------------------------------------------------
-- User-uploaded files (images/documents/tables/audio) live in MinIO; this
-- table is the ownership + metadata index. `expires_at` defaults to upload +
-- 365d (computed in the handler); users may delete anytime; hard cleanup of
-- expired rows is a later plan (009), not enforced here.
CREATE TABLE IF NOT EXISTS agent_uploads (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  mime TEXT NOT NULL DEFAULT 'application/octet-stream',
  size_bytes INTEGER NOT NULL DEFAULT 0,
  storage_key TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'other',
  status TEXT NOT NULL DEFAULT 'ready',
  schema_json TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'api',
  is_ephemeral INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT,
  tags TEXT NOT NULL DEFAULT '[]',
  visibility TEXT NOT NULL DEFAULT 'organization',
  UNIQUE (org_id, storage_key)
);
CREATE INDEX IF NOT EXISTS idx_agent_uploads_org_user ON agent_uploads (org_id, user_id, created_at DESC);

-- Plan 010 (uploads as stable tables): slug identity + UPSERT overwrite.
-- `table_slug` is the stable per-org table identity derived from the file
-- name (see tableSlugFor in src/api/agent-files.ts): re-uploading the same
-- name UPSERTs onto the same row instead of minting a fresh row every time.
-- Idempotent: ADD COLUMN IF NOT EXISTS + a backfill that only touches NULL
-- rows (fresh installs start empty; re-runs only pick up rows inserted
-- without a slug) + CREATE UNIQUE INDEX IF NOT EXISTS.
ALTER TABLE agent_uploads ADD COLUMN IF NOT EXISTS table_slug TEXT;
-- Slug SQL mirrors tableSlugFor: strip the extension, lowercase, map every
-- non-[a-z0-9] run to '_', trim leading/trailing underscores. NOTE: this is
-- ASCII-divergent by design — non-ASCII names (e.g. CJK) collapse to '' here
-- while tableSlugFor falls back to 'upload' (see the helper comment); the
-- same newest-wins rule below applies to '' slugs too, so different CJK names
-- sharing '' resolve newest-wins (documented consequence: only the newest
-- CJK-named row per org becomes the Explorer-visible table).
-- Step A: backfill slug on NULL rows — but ONLY where it cannot collide:
-- the newest NULL row per (org, slug-candidate), and only when no committed
-- row already holds that slug. (An earlier revision backfilled blindly; with
-- the partial unique index already live from a prior successful run, that
-- UPDATE itself raised 23505. Backfilling conditionally keeps every attempt
-- safe to re-run.) Older dupes stay NULL (downloadable by id, invisible to
-- Explorer) until scripts/reconcile-uploads.ts merges them.
UPDATE agent_uploads u SET table_slug = s.slug FROM (
  SELECT DISTINCT ON (org_id, slug) org_id, slug, id FROM (
    SELECT org_id, regexp_replace(regexp_replace(lower(regexp_replace(name, '\.[^.]*$', '')), '[^a-z0-9]+', '_', 'g'), '^_+|_+$', '', 'g') AS slug, id, created_at FROM agent_uploads WHERE table_slug IS NULL
  ) t ORDER BY org_id, slug, created_at DESC NULLS LAST, id DESC
) s WHERE u.id = s.id AND NOT EXISTS (
  SELECT 1 FROM agent_uploads v WHERE v.org_id = s.org_id AND v.table_slug = s.slug
);
-- Step B (dedupe): revert to NULL every row that is NOT the newest in its
-- (org_id, table_slug) group, so the unique index below always builds cleanly
-- even where duplicate filenames already exist. Older dupes stay downloadable
-- by id and are later merged by scripts/reconcile-uploads.ts; only the newest
-- per slug becomes the Explorer-visible table. Idempotent: Step A only touches
-- NULL rows; Step B is a stable fixpoint (re-runs change nothing).
-- Implementation: DISTINCT ON keeps EXACTLY one row per group (newest
-- created_at, NULLS LAST, id DESC tiebreak) — a comparison-chain EXISTS
-- predicate was tried first and proved insufficient: any NULL/empty
-- created_at breaks the chain and leaves two survivors, failing the index
-- build (seen live as 23505 on uq_agent_uploads_org_slug).
UPDATE agent_uploads u SET table_slug = NULL WHERE table_slug IS NOT NULL AND u.id NOT IN (
  SELECT DISTINCT ON (org_id, table_slug) id FROM agent_uploads
  WHERE table_slug IS NOT NULL ORDER BY org_id, table_slug, created_at DESC NULLS LAST, id DESC
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_agent_uploads_org_slug ON agent_uploads (org_id, table_slug) WHERE table_slug IS NOT NULL;

-- Knowledge (Phase 1): upload provenance + ephemeral composer files.
-- `source`: knowledge_page | agent_conversation | api (legacy default).
-- `is_ephemeral`: composer uploads default 1 (this-conversation only, hidden
-- from the Knowledge list); "Save to Knowledge" flips to 0. Idempotent.
ALTER TABLE agent_uploads ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'api';
ALTER TABLE agent_uploads ADD COLUMN IF NOT EXISTS is_ephemeral INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_agent_uploads_org_user_ephemeral ON agent_uploads (org_id, user_id, is_ephemeral, created_at DESC);

-- Knowledge (Phase 2): dedup checksum, management metadata.
-- `sha256`: content hash computed at upload (dedup check + display).
-- `tags`: JSON string array (max 10, display/filter only).
-- `visibility`: organization (stored + displayed; cross-user
-- enforcement deferred — reads stay owner-scoped). The legacy
-- 'project' value was backfilled to 'organization' and the default
-- changed by the Batch 5 workspace-flattening block at the end of
-- this file. Idempotent.
ALTER TABLE agent_uploads ADD COLUMN IF NOT EXISTS sha256 TEXT;
ALTER TABLE agent_uploads ADD COLUMN IF NOT EXISTS tags TEXT NOT NULL DEFAULT '[]';
ALTER TABLE agent_uploads ADD COLUMN IF NOT EXISTS visibility TEXT NOT NULL DEFAULT 'organization';

-- Plan 008 (agent attachments P2): verified attachment metadata persisted on
-- the user message row so thread history renders attachments. Idempotent.
ALTER TABLE agent_messages ADD COLUMN IF NOT EXISTS attachments_json TEXT;

-- Personal-org provisioning claim (concurrency guard for
-- ensurePersonalOrgForUser in src/api/orgs.ts). Observed live 2026-10-10:
-- two concurrent GET /api/orgs/mine from a brand-new user both passed the
-- created_by guard within ~100ms and each provisioned a personal org,
-- leaving the user with two orgs and two org:admin grants. The first
-- request to INSERT its user_id wins; losers poll for the winner's
-- organizations row instead of creating. Rows are short-lived (deleted in
-- a finally when provisioning settles); created_at lets a later request
-- reclaim a claim whose holder crashed mid-flight. Idempotent.
CREATE TABLE IF NOT EXISTS org_provision_claims (
  user_id    TEXT PRIMARY KEY,
  created_at TEXT NOT NULL
);

-- ---------------------------------------------------------------------------
-- 0037_ai_models_dev_cache (P0 model-picker metadata, opencode parity)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS ai_models_dev_cache (
  id TEXT PRIMARY KEY,
  payload_json TEXT NOT NULL,
  fetched_at TEXT NOT NULL
);

-- ---------------------------------------------------------------------------
-- 0038_dashboard_dsl_json: inline-DSL dashboard payload.
-- (Folded late — was missing from the rollup; plain IF NOT EXISTS ADD
-- COLUMN so replays stay idempotent.)
-- ---------------------------------------------------------------------------

ALTER TABLE dashboards ADD COLUMN IF NOT EXISTS dsl_json TEXT;

-- ---------------------------------------------------------------------------
-- 0039_agent_invocation_status (Batch 4 Console Logs page)
-- ---------------------------------------------------------------------------

ALTER TABLE agent_model_invocations ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'ok';
ALTER TABLE agent_model_invocations ADD COLUMN IF NOT EXISTS status_code INTEGER;
ALTER TABLE agent_model_invocations ADD COLUMN IF NOT EXISTS error_message TEXT;
ALTER TABLE agent_model_invocations ADD COLUMN IF NOT EXISTS duration_ms INTEGER;

CREATE INDEX IF NOT EXISTS agent_model_invocations_org_time_idx
  ON agent_model_invocations (org_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- 0040_agent_thinking_json (Claude-style trace titles)
-- ---------------------------------------------------------------------------

ALTER TABLE agent_messages ADD COLUMN IF NOT EXISTS thinking_json TEXT;

-- ---------------------------------------------------------------------------
-- 0056_agent_commentary_json (Run activity: commentary vs final answer)
-- ---------------------------------------------------------------------------

ALTER TABLE agent_messages ADD COLUMN IF NOT EXISTS commentary_json TEXT;

-- ---------------------------------------------------------------------------
-- 0057_agent_message_duration (Run activity: settled duration in history)
-- ---------------------------------------------------------------------------

ALTER TABLE agent_messages ADD COLUMN IF NOT EXISTS duration_ms INTEGER;

-- ---------------------------------------------------------------------------
-- 0046_thread_items (P1 session workspace: upload/dashboard/chart items)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS thread_items (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  item_type TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  added_via TEXT NOT NULL,
  in_context INTEGER NOT NULL DEFAULT 1,
  added_in_message_id TEXT,
  added_at TEXT NOT NULL,
  removed_at TEXT
);

CREATE INDEX IF NOT EXISTS thread_items_thread_idx
  ON thread_items (thread_id, removed_at);

CREATE INDEX IF NOT EXISTS thread_items_owner_ref_idx
  ON thread_items (org_id, user_id, ref_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_thread_items_active
  ON thread_items (thread_id, item_type, ref_id) WHERE removed_at IS NULL;

-- ---------------------------------------------------------------------------
-- 0047_file_digest (P2 file digest + assistant tool digest)
-- ---------------------------------------------------------------------------

ALTER TABLE agent_uploads ADD COLUMN IF NOT EXISTS digest_json TEXT;
ALTER TABLE agent_uploads ADD COLUMN IF NOT EXISTS digest_status TEXT DEFAULT 'pending';
ALTER TABLE agent_uploads ADD COLUMN IF NOT EXISTS digest_updated_at TEXT;
ALTER TABLE agent_messages ADD COLUMN IF NOT EXISTS tool_digest TEXT;

-- ---------------------------------------------------------------------------
-- 0048_pinned_item_meta (P3 pinned knowledge_doc/db_table snapshots)
-- ---------------------------------------------------------------------------

ALTER TABLE thread_items ADD COLUMN IF NOT EXISTS meta_json TEXT;

-- ---------------------------------------------------------------------------
-- 0049_document_ocr_request (P3 OCR flag for saved scans)
-- ---------------------------------------------------------------------------

ALTER TABLE documents ADD COLUMN IF NOT EXISTS ocr_requested INTEGER NOT NULL DEFAULT 0;

-- ---------------------------------------------------------------------------
-- 0050_digest_retry (F4 digest failure backoff)
-- ---------------------------------------------------------------------------

ALTER TABLE agent_uploads ADD COLUMN IF NOT EXISTS digest_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE agent_uploads ADD COLUMN IF NOT EXISTS digest_next_retry_at TEXT;

-- ---------------------------------------------------------------------------
-- 0051_dashboard_versions (Batch 4: draft / publish / versions)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS dashboard_versions (
  id TEXT PRIMARY KEY,
  dashboard_id TEXT NOT NULL,
  version_no INTEGER NOT NULL,
  spec_json TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'published' CHECK (state IN ('draft', 'published')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  note TEXT,
  UNIQUE (dashboard_id, version_no)
);

CREATE INDEX IF NOT EXISTS dashboard_versions_board_idx
  ON dashboard_versions (dashboard_id, version_no DESC);

ALTER TABLE dashboards ADD COLUMN IF NOT EXISTS published_version_id TEXT;

-- Backfill: every existing v2 board with no published version yet gets a
-- v1 published version equal to its current draft, so the Batch 4
-- draft/published read split changes nothing for viewers.
INSERT INTO dashboard_versions (id, dashboard_id, version_no, spec_json, state, created_by, created_at, note)
SELECT gen_random_uuid()::text, d.id, 1, d.dsl_json, 'published', d.user_id, d.created_at, 'Initial version (backfill)'
  FROM dashboards d
  WHERE d.dsl_json IS NOT NULL AND d.published_version_id IS NULL
  ON CONFLICT (dashboard_id, version_no) DO NOTHING;

UPDATE dashboards d
  SET published_version_id = v.id
  FROM dashboard_versions v
  WHERE v.dashboard_id = d.id AND v.version_no = 1 AND d.published_version_id IS NULL;

-- ---------------------------------------------------------------------------
-- 0052_audit_version_actions (Batch 4: version lifecycle audit actions)
-- ---------------------------------------------------------------------------

ALTER TABLE permission_audit_log DROP CONSTRAINT IF EXISTS permission_audit_log_action_check;
ALTER TABLE permission_audit_log ADD CHECK (action IN (
  'scope_changed', 'shared_with_changed',
  'promotion_requested', 'promotion_approved', 'promotion_rejected',
  'share_link_created', 'share_link_revoked',
  'version_published', 'version_rolled_back'
));

-- ---------------------------------------------------------------------------
-- 0053_dashboard_draft_rev (Batch 5: agent patch concurrency token)
-- ---------------------------------------------------------------------------

ALTER TABLE dashboards ADD COLUMN IF NOT EXISTS dsl_rev INTEGER NOT NULL DEFAULT 0;

-- ---------------------------------------------------------------------------
-- Workspace flattening (Batch 5): remove the project layer.
-- ---------------------------------------------------------------------------
-- Product hierarchy is now user -> workspace (org) -> resource. This block
-- migrates EXISTING databases; fresh installs already get the final shape
-- from the CREATE TABLE / CREATE INDEX statements above (no project_id
-- columns, no projects tables, scope CHECKs without 'project').
--
-- The whole file re-runs in full on every deploy, so every statement here
-- must be re-runnable: plain UPDATEs (no-ops once migrated), DROP COLUMN /
-- DROP INDEX / DROP TABLE ... IF EXISTS, DROP CONSTRAINT IF EXISTS + ADD,
-- and DROP + CREATE INDEX IF NOT EXISTS pairs. Verified by running this
-- file twice against the same database (see the Batch 5 delivery notes).
--
-- Preconditions (checked by scripts/verify-batch5-preflight.ts BEFORE
-- running, not silently fixed here):
--   * no two semantic_models in one org share a name (they would violate
--     the new (org_id, name) unique index -- rename with a suffix first);
--   * no rows left with scope/filter values outside the new vocabularies.
-- A violation fails the migration LOUDLY (no silent renames, no data loss).

-- 1. dashboard_folders: merge scope vocabulary, then drop the column.
-- Ordering matters: the legacy CHECK only allows ('personal','project'),
-- so the old constraint must go BEFORE the UPDATE (an UPDATE to 'org'
-- would be rejected while it is still in place), and the new constraint
-- only after.
ALTER TABLE dashboard_folders DROP CONSTRAINT IF EXISTS dashboard_folders_scope_check;
UPDATE dashboard_folders SET scope = 'org' WHERE scope = 'project';
ALTER TABLE dashboard_folders ADD CONSTRAINT dashboard_folders_scope_check
  CHECK (scope IN ('personal', 'org'));
DROP INDEX IF EXISTS dashboard_folders_project_idx;
CREATE INDEX IF NOT EXISTS dashboard_folders_org_idx
  ON dashboard_folders (org_id, scope, owner_user_id);
ALTER TABLE dashboard_folders DROP COLUMN IF EXISTS project_id;

-- 2. Resource tables: drop project_id (plain, idempotent). Indexes that
-- referenced it are dropped first, then replaced where a surviving
-- query path needs them.
DROP INDEX IF EXISTS agent_threads_project_idx;
CREATE INDEX IF NOT EXISTS agent_threads_org_idx
  ON agent_threads (org_id, updated_at DESC);
ALTER TABLE agent_threads DROP COLUMN IF EXISTS project_id;

DROP INDEX IF EXISTS dashboards_project_idx;
CREATE INDEX IF NOT EXISTS dashboards_org_idx
  ON dashboards (org_id, updated_at DESC);
ALTER TABLE dashboards DROP COLUMN IF EXISTS project_id;

ALTER TABLE queries DROP COLUMN IF EXISTS project_id;
ALTER TABLE charts DROP COLUMN IF EXISTS project_id;
ALTER TABLE tool_calls DROP COLUMN IF EXISTS project_id;
ALTER TABLE agent_model_invocations DROP COLUMN IF EXISTS project_id;

DROP INDEX IF EXISTS data_connections_org_project_idx;
ALTER TABLE data_connections DROP COLUMN IF EXISTS project_id;

DROP INDEX IF EXISTS idx_saved_queries_org_user;
CREATE INDEX IF NOT EXISTS idx_saved_queries_org_user
  ON saved_queries (org_id, user_id, updated_at DESC);
ALTER TABLE saved_queries DROP COLUMN IF EXISTS project_id;


DROP INDEX IF EXISTS semantic_models_project_idx;
DROP INDEX IF EXISTS semantic_models_name_uniq;
CREATE UNIQUE INDEX IF NOT EXISTS semantic_models_name_uniq ON semantic_models (org_id, name);
ALTER TABLE semantic_models DROP COLUMN IF EXISTS project_id;

DROP INDEX IF EXISTS metrics_project_idx;
ALTER TABLE metrics DROP COLUMN IF EXISTS project_id;
-- 0058_metrics_formula (nullable; NULL = legacy simple metric).
ALTER TABLE metrics ADD COLUMN IF NOT EXISTS formula TEXT;

-- 3. resource_permissions: drop the project columns (columns, not the rows).
DROP INDEX IF EXISTS resource_permissions_project_idx;
ALTER TABLE resource_permissions DROP COLUMN IF EXISTS owner_project_id;
ALTER TABLE resource_permissions DROP COLUMN IF EXISTS shared_with_projects;

-- 4. agent_uploads.visibility: backfill legacy 'project' rows and move the
-- default to 'organization'.
UPDATE agent_uploads SET visibility = 'organization' WHERE visibility = 'project';
ALTER TABLE agent_uploads ALTER COLUMN visibility SET DEFAULT 'organization';

-- 5. Drop the project tables (members first: FK project_members -> projects).
DROP TABLE IF EXISTS project_members;
DROP TABLE IF EXISTS projects;

-- Workspace dataset catalog (Plan 002). Metadata rows are retained as
-- tombstones after purge. Connector/S3 keys are generated and validated by
-- Gateway; source upload rows and their ownership are unchanged.
CREATE TABLE IF NOT EXISTS workspace_datasets (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  current_version_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('draft', 'ready', 'deleting', 'deleted')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS workspace_datasets_active_name_idx
  ON workspace_datasets(org_id, name) WHERE status <> 'deleted';
CREATE INDEX IF NOT EXISTS workspace_datasets_org_status_idx
  ON workspace_datasets(org_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS workspace_dataset_versions (
  id TEXT PRIMARY KEY,
  dataset_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  version_number INTEGER NOT NULL,
  storage_key TEXT NOT NULL,
  transform_sql TEXT NOT NULL,
  source_refs_json TEXT NOT NULL,
  schema_json TEXT NOT NULL,
  row_count INTEGER NOT NULL,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('building', 'ready', 'failed', 'purging', 'purged')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  notebook_id TEXT,
  notebook_cell_hashes_json TEXT NOT NULL DEFAULT '[]',
  metric_id TEXT,
  UNIQUE(dataset_id, version_number)
);
CREATE INDEX IF NOT EXISTS workspace_dataset_versions_dataset_status_idx
  ON workspace_dataset_versions(dataset_id, status, version_number DESC);
-- Notebook lineage (0070): existing databases already have the table, so
-- backfill the columns idempotently; fresh databases get them from the
-- CREATE TABLE above. The notebook index below depends on the column.
ALTER TABLE workspace_dataset_versions ADD COLUMN IF NOT EXISTS notebook_id TEXT;
ALTER TABLE workspace_dataset_versions ADD COLUMN IF NOT EXISTS notebook_cell_hashes_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE workspace_dataset_versions ADD COLUMN IF NOT EXISTS metric_id TEXT;
CREATE INDEX IF NOT EXISTS workspace_dataset_versions_notebook_idx
  ON workspace_dataset_versions(dataset_id, notebook_id);

CREATE TABLE IF NOT EXISTS workspace_dataset_runs (
  id TEXT PRIMARY KEY,
  dataset_id TEXT,
  version_id TEXT,
  org_id TEXT NOT NULL,
  operation TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('building', 'ready', 'failed', 'purging', 'purged')),
  error_summary TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  actor_id TEXT NOT NULL,
  idempotency_key TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS workspace_dataset_runs_idempotency_idx
  ON workspace_dataset_runs(org_id, actor_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS workspace_dataset_runs_resource_idx
  ON workspace_dataset_runs(org_id, dataset_id, started_at DESC);

CREATE TABLE IF NOT EXISTS workspace_dataset_purge_requests (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  dataset_id TEXT NOT NULL,
  version_id TEXT,
  actor_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS workspace_dataset_purge_requests_target_idx
  ON workspace_dataset_purge_requests(org_id, dataset_id, version_id, actor_id, expires_at);

-- Plan 009 (web ingestion): origin_url attribution for web-ingested rows
-- (source='web_ingest'). Fetched-at is the row's created_at; no new
-- timestamp column, no new index (see migrations/0062_web_ingest_origin_url.sql).
ALTER TABLE agent_uploads ADD COLUMN IF NOT EXISTS origin_url TEXT;

-- Plan 013 (web-ingest idempotency): durable content identity plus lazy
-- duplicate reconciliation (see migrations/0063_web_ingest_dedup.sql).
-- dedup_key is gateway-computed (org + user + source + kind + normalized
-- origin + content hash); the partial unique index is the concurrency
-- guard. superseded_by points at the canonical replacement row; listings
-- hide superseded rows, direct id reads still serve them.
ALTER TABLE agent_uploads ADD COLUMN IF NOT EXISTS dedup_key TEXT;
ALTER TABLE agent_uploads ADD COLUMN IF NOT EXISTS superseded_by TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uq_agent_uploads_dedup ON agent_uploads (dedup_key) WHERE dedup_key IS NOT NULL;

-- Usage-based billing MVP: per-org quota overrides (NULL = plan default
-- in code) and manual plan-change requests (pending until an admin
-- fulfils them out of band; no checkout yet).
CREATE TABLE IF NOT EXISTS org_quotas (
  org_id TEXT PRIMARY KEY,
  monthly_tokens INTEGER,
  monthly_queries INTEGER,
  storage_bytes INTEGER,
  seats INTEGER,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS org_plan_requests (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  target_plan TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE INDEX IF NOT EXISTS org_plan_requests_org_status_idx
  ON org_plan_requests(org_id, status);

-- Notebook workspace (Plan 022): persisted multi-cell notebook documents.
-- A notebook is the editable development surface for a data preparation
-- pipeline; publishing still flows through the existing workspace_datasets
-- handlers. dataset_id records the last published output (metadata only).
CREATE TABLE IF NOT EXISTS workspace_notebooks (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  cells_json TEXT NOT NULL DEFAULT '[]',
  sources_json TEXT NOT NULL DEFAULT '[]',
  dataset_id TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS workspace_notebooks_org_updated_idx
  ON workspace_notebooks(org_id, updated_at DESC);

-- ---------------------------------------------------------------------------
-- 0067_data_apps RETIRED 2026-11-20 (feature removed: console dropped the
-- nav + pages, gateway dropped the API, agent tools, and tables). The
-- CREATE TABLE blocks are deleted so fresh databases never create them;
-- existing databases converge via the orphan DELETEs + DROPs at the top
-- of this file (replayed on every deploy).
-- ---------------------------------------------------------------------------

-- Narrow the resource_type CHECKs back (same idempotent DROP + re-ADD
-- pattern as above; relies on Postgres's default auto-generated
-- constraint names). 'data_app' is gone from both tables. 'app' is kept:
-- the unified App artifact (0006_apps) re-widens to admit it, and replaying
-- this narrowing over existing 'app' rows would otherwise fail validation.
ALTER TABLE resource_permissions DROP CONSTRAINT IF EXISTS resource_permissions_resource_type_check;
ALTER TABLE resource_permissions ADD CONSTRAINT resource_permissions_resource_type_check
  CHECK (resource_type IN (
    'data_source', 'saved_query', 'dashboard', 'chart', 'agent_session',
    'knowledge_doc', 'skill', 'semantic_model', 'dataset', 'app'
  ));

ALTER TABLE scope_promotion_requests DROP CONSTRAINT IF EXISTS scope_promotion_requests_resource_type_check;
ALTER TABLE scope_promotion_requests ADD CONSTRAINT scope_promotion_requests_resource_type_check
  CHECK (resource_type IN (
    'data_source', 'saved_query', 'dashboard', 'chart', 'agent_session',
    'knowledge_doc', 'skill', 'semantic_model', 'app'
  ));

-- ---------------------------------------------------------------------------
-- 0068_data_app_actions RETIRED 2026-11-20 (Data Apps removed). The
-- notifications / notification_recipients tables stay: they are shared
-- Notification Center tables, not data-app tables. Only the audit action
-- vocabulary is narrowed back ('action_executed' gone;
-- 'version_published' / 'version_rolled_back' stay — dashboards use them).
-- ---------------------------------------------------------------------------
-- notifications / notification_recipients already exist above (notification
-- center block); only the audit action vocabulary needs narrowing. Same
-- idempotent DROP + re-ADD pattern as the 0052 block.

ALTER TABLE permission_audit_log DROP CONSTRAINT IF EXISTS permission_audit_log_action_check;
ALTER TABLE permission_audit_log ADD CHECK (action IN (
  'scope_changed', 'shared_with_changed',
  'promotion_requested', 'promotion_approved', 'promotion_rejected',
  'share_link_created', 'share_link_revoked',
  'version_published', 'version_rolled_back'
));

-- Unified catalog (Plan 023): knowledge bindings + volume folders.
-- Bindings are the independent file↔knowledge relation; folders are logical
-- grouping only (MinIO keys stay flat, files reference folder_id).
CREATE TABLE IF NOT EXISTS knowledge_bindings (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'removed')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(org_id, file_id)
);
CREATE INDEX IF NOT EXISTS knowledge_bindings_org_idx
  ON knowledge_bindings(org_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS volume_folders (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  parent_id TEXT,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(org_id, path)
);
CREATE INDEX IF NOT EXISTS volume_folders_org_parent_idx
  ON volume_folders(org_id, parent_id);

ALTER TABLE agent_uploads ADD COLUMN IF NOT EXISTS folder_id TEXT;
ALTER TABLE agent_uploads ADD COLUMN IF NOT EXISTS description TEXT;
