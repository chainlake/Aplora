// Permission audit log writer. Called by the resource_permissions and
// scope_promotion_requests modules every time scope, shared_with, or a
// promotion request changes. Not exported to API callers — the writes are
// always performed alongside the change itself, atomically when possible.

import type { Env } from '../types';
import type { AuditAction, ResourceType } from './types';

export interface PermissionAuditEntry {
  orgId: string;
  resourceType: ResourceType;
  resourceId: string;
  action: AuditAction;
  actorUserId: string;
  before?: unknown;
  after?: unknown;
  /** Optional pre-formatted timestamp; defaults to now (ISO 8601 UTC). */
  createdAt?: string;
}

export async function recordPermissionAudit(
  env: Env,
  entry: PermissionAuditEntry
): Promise<void> {
  const createdAt = entry.createdAt ?? new Date().toISOString();
  const beforeJson = entry.before === undefined ? null : JSON.stringify(entry.before);
  const afterJson = entry.after === undefined ? null : JSON.stringify(entry.after);
  await env.DB.prepare(
    `INSERT INTO permission_audit_log
       (id, org_id, resource_type, resource_id, action, actor_user_id, before_json, after_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(crypto.randomUUID(), entry.orgId, entry.resourceType, entry.resourceId, entry.action, entry.actorUserId, beforeJson, afterJson, createdAt)
    .run();
}
