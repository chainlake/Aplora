-- Logto/Tier 3: organization plan + force-MFA live in Chainlake's own
-- organizations row instead of Zitadel org metadata / Login Policy.
ALTER TABLE organizations ADD COLUMN plan TEXT NOT NULL DEFAULT 'free';
ALTER TABLE organizations ADD COLUMN force_mfa INTEGER NOT NULL DEFAULT 0;
