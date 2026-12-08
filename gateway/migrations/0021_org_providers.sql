-- Org/Personal AI Provider tiers + tenant credential envelope encryption
-- (independent of the resource_permissions scope model — see task doc §0).
--
-- Three new tables, no changes to existing tables:
--   1. org_providers          — an org-level or personal-level AI provider
--                               (OpenAI-compatible endpoint; provider_type can
--                               be 'native' or 'openai-compatible').
--   2. org_provider_models    — concrete model IDs under an org_provider.
--   3. tenant_provider_credentials — the provider API key, AES-GCM envelope
--                               encrypted with the Worker master key
--                               (env.TENANT_CREDENTIAL_ENCRYPTION_KEY) and
--                               stored in D1 (NOT Cloudflare Secrets Store, to
--                               avoid the 100-entry Secrets Store quota being
--                               consumed by per-tenant keys).
--
-- A provider has at most one active credential (rotation is an UPSERT/overwrite,
-- enforced by UNIQUE(org_provider_id)); the ciphertext+iv fields never contain
-- the plaintext key, and no API exposes plaintext or ciphertext back to clients.
--
-- The "one default per org / one default per personal user" rule is enforced in
-- the application layer (clear-siblings-before-set, same pattern as
-- ai-settings.ts setSharedDefault) rather than with DB unique indexes, because
-- the grouping depends on a join back to org_providers for scope/owner.

CREATE TABLE org_providers (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('org', 'personal')),
  owner_user_id TEXT,
  name TEXT NOT NULL,
  provider_type TEXT NOT NULL CHECK (provider_type IN ('native', 'openai-compatible')),
  base_url TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX org_providers_org_idx ON org_providers (org_id, scope);
CREATE INDEX org_providers_owner_idx ON org_providers (owner_user_id) WHERE owner_user_id IS NOT NULL;

CREATE TABLE org_provider_models (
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
CREATE INDEX org_provider_models_provider_idx ON org_provider_models (org_provider_id, is_active);

CREATE TABLE tenant_provider_credentials (
  id TEXT PRIMARY KEY,
  org_provider_id TEXT NOT NULL REFERENCES org_providers(id) ON DELETE CASCADE,
  ciphertext TEXT NOT NULL,
  iv TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(org_provider_id)
);
