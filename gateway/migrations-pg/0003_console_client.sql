-- First-party console SPA OAuth client for the gateway's own OIDC issuer
-- (@better-auth/oauth-provider). Seeded here (not via dynamic registration,
-- which stays disabled) so a fresh database works with zero manual steps.
--
-- Re-runnable: ON CONFLICT refreshes the redirect URI allow-list (add new
-- frontend origins here as deployments grow; unknown origins fail closed).
INSERT INTO "oauthClient" ("id", "clientId", "redirectUris", "skipConsent", "grantTypes", "responseTypes", "tokenEndpointAuthMethod", "requirePKCE", "name")
VALUES (
  'console-spa',
  'console-spa',
  '["http://localhost:8080/auth/callback", "http://localhost:5173/auth/callback", "http://127.0.0.1:5173/auth/callback"]',
  true,
  '["authorization_code", "refresh_token"]',
  '["code"]',
  'none',
  true,
  'Chainlake Console'
)
ON CONFLICT ("clientId") DO UPDATE SET
  "redirectUris" = EXCLUDED."redirectUris",
  "skipConsent" = EXCLUDED."skipConsent",
  "updatedAt" = CURRENT_TIMESTAMP;
