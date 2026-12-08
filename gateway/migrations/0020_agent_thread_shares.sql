-- Agent Session read-only share links (Batch 5 — final permissions batch).
--
-- Unlike Batch 2/3/4, this does NOT plug `agent_threads` into the generic
-- `resource_permissions` / scope model. Per docs §4.1, conversation history
-- should stay Personal by default; sharing is an explicit "generate a
-- read-only share link" action (opaque token + optional expiry + revocable)
-- that lets the sharer send a link to a colleague without changing the
-- session's default visibility or making it enumerable in any list.
--
-- 1. agent_thread_shares
--    One thread may have several historical share records (revoke one, issue
--    another). We intentionally do NOT enforce "one active share per thread"
--    — the product model is link-per-export, not a single binding link.
--    `token` is a high-entropy random string (crypto.randomUUID() at write
--    time), never an auto-increment id or timestamp, so links are
--    un-enumerable.
--
-- 2. permission_audit_log.action
--    Batch 1's table already has a CHECK that only allows
--    scope_changed / shared_with_changed / promotion_*. Share-link create /
--    revoke are new, orthogonal actions, so we expand the enum with
--    'share_link_created' and 'share_link_revoked'. SQLite cannot ALTER an
--    existing CHECK, so the table is rebuilt verbatim with the widened CHECK.

-- ---------------------------------------------------------------------------
-- 1. agent_thread_shares
-- ---------------------------------------------------------------------------

CREATE TABLE agent_thread_shares (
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

CREATE INDEX agent_thread_shares_thread_idx
  ON agent_thread_shares (thread_id, created_at DESC);

CREATE UNIQUE INDEX agent_thread_shares_token_idx
  ON agent_thread_shares (token);

-- ---------------------------------------------------------------------------
-- 2. widen permission_audit_log.action
-- ---------------------------------------------------------------------------

CREATE TABLE permission_audit_log_new (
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
