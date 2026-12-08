-- 0068_data_app_actions (Phase 2 minimal loop: notify writes notification rows).
--
-- Notification Center tables are pg-only until now (the pg rollup has them;
-- sqlite tests hand-created them per-file). The data-app `notify` action
-- writes inbox rows through plain INSERTs (no pg_notify, which is
-- Postgres-only), so both backends need the tables for real now.
-- Also widens permission_audit_log.action with 'action_executed' for the
-- data-app action audit trail (same rebuild pattern as 0020/0052).

CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  actions TEXT,
  org_id TEXT,
  created_by TEXT,
  context_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS notifications_org_idx ON notifications (org_id);

CREATE TABLE IF NOT EXISTS notification_recipients (
  id TEXT PRIMARY KEY,
  notification_id TEXT NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'unread' CHECK (status IN ('unread', 'read', 'archived')),
  executed_action_ids TEXT NOT NULL DEFAULT '[]',
  superseded BOOLEAN NOT NULL DEFAULT FALSE,
  read_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS notification_recipients_inbox_idx
  ON notification_recipients (user_id, status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS notification_recipients_uniq
  ON notification_recipients (notification_id, user_id);
CREATE INDEX IF NOT EXISTS notification_recipients_created_at_idx
  ON notification_recipients (created_at);

-- ---------------------------------------------------------------------------
-- Widen permission_audit_log.action with 'action_executed'.
-- ---------------------------------------------------------------------------

CREATE TABLE permission_audit_log_new (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN (
    'scope_changed', 'shared_with_changed',
    'promotion_requested', 'promotion_approved', 'promotion_rejected',
    'share_link_created', 'share_link_revoked',
    'version_published', 'version_rolled_back',
    'action_executed'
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
