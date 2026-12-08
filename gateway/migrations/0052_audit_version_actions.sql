-- Batch 4: allow version lifecycle audit actions. SQLite cannot ALTER a
-- CHECK constraint, so rebuild the table exactly like 0020 did for the
-- share-link actions (copy, drop, rename, re-index).
CREATE TABLE permission_audit_log_new (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN (
    'scope_changed', 'shared_with_changed',
    'promotion_requested', 'promotion_approved', 'promotion_rejected',
    'share_link_created', 'share_link_revoked',
    'version_published', 'version_rolled_back'
  )),
  actor_user_id TEXT NOT NULL,
  before_json TEXT,
  after_json TEXT,
  created_at TEXT NOT NULL
);

INSERT INTO permission_audit_log_new (
  id, org_id, resource_type, resource_id, action, actor_user_id,
  before_json, after_json, created_at
)
SELECT
  id, org_id, resource_type, resource_id, action, actor_user_id,
  before_json, after_json, created_at
FROM permission_audit_log;

DROP TABLE permission_audit_log;

ALTER TABLE permission_audit_log_new RENAME TO permission_audit_log;

CREATE INDEX permission_audit_log_org_idx
  ON permission_audit_log(org_id, created_at DESC);

CREATE INDEX permission_audit_log_resource_idx
  ON permission_audit_log(resource_type, resource_id, created_at DESC);
