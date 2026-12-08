-- Better Auth identity provider: gateway-native workspace membership.
--
-- Unlike the Zitadel/Logto providers (where membership lives in the IdP and
-- is read via usergrants/claims), the better-auth provider resolves org
-- membership from these tables -- no external calls on the request path.
-- Idempotent (IF NOT EXISTS), re-runnable like the rest of the directory.

CREATE TABLE IF NOT EXISTS organization_memberships (
  user_id    TEXT NOT NULL,  -- better-auth user.id (sub)
  org_id     TEXT NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  role       TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member', 'viewer')),
  created_at TEXT NOT NULL DEFAULT (now()::text),
  PRIMARY KEY (user_id, org_id)
);

CREATE INDEX IF NOT EXISTS organization_memberships_user_idx
  ON organization_memberships (user_id);
CREATE INDEX IF NOT EXISTS organization_memberships_org_idx
  ON organization_memberships (org_id);

-- Workspace custom data (provider interface parity with the Logto adapter,
-- which stored this on the IdP organization object).
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS custom_data TEXT;
