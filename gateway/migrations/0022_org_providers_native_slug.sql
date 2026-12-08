-- Track which catalog item an org/personal provider was based on.
--
-- When provider_type = 'native', the provider is created from a
-- ai_native_provider_catalog row. The unified Providers list needs to show the
-- catalog source for native providers, so we store the catalog slug alongside
-- provider_type + name. name alone is not a reliable key (it is user-editable),
-- and provider_type only distinguishes native vs custom — it does not identify
-- WHICH native catalog item.
--
-- This column is only meaningful for native providers; it is NULL for
-- openai-compatible (custom) providers.

ALTER TABLE org_providers ADD COLUMN native_provider_slug TEXT;
