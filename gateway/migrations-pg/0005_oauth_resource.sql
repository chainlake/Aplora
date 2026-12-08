-- OAuth resource server (the Gateway API itself) + link to the console client.
--
-- Seeded here (rather than relying on the plugin's boot-time config seed)
-- so the client<->resource link exists before any authorize call, including
-- on a brand-new database where the plugin seed and the console client seed
-- race. Values mirror the `resources: [...]` entry in
-- src/auth/better-auth.ts (plugin default resourceSeedMode is insertOnly,
-- so the plugin will not overwrite these rows).
-- Idempotent via ON CONFLICT; re-runnable like the rest of the directory.

INSERT INTO "oauthResource" ("id", "identifier", "name", "accessTokenTtl", "refreshTokenTtl", "allowedScopes")
VALUES (
  'gateway-api',
  'urn:chainlake:gateway:api',
  'Chainlake Gateway API',
  3600,
  2592000,
  '["openid", "profile", "email", "offline_access"]'
)
ON CONFLICT ("identifier") DO UPDATE SET
  "name" = EXCLUDED."name",
  "accessTokenTtl" = EXCLUDED."accessTokenTtl",
  "refreshTokenTtl" = EXCLUDED."refreshTokenTtl",
  "allowedScopes" = EXCLUDED."allowedScopes";

INSERT INTO "oauthClientResource" ("id", "clientId", "resourceId")
VALUES ('console-spa/gateway-api', 'console-spa', 'urn:chainlake:gateway:api')
ON CONFLICT DO NOTHING;
