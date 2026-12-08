// Generic CRUD for the `resource_permissions` table. Every shareable resource
// in the system reads/writes through these helpers so the on-disk shape and
// audit-log policy are in one place. Resource-type-specific tables do NOT
// carry scope / shared_with_ fields themselves — they reference this table by
// (resource_type, resource_id).
//
// This module is concerned with data integrity (insert/update/select) and
// audit logging. It does not enforce "who is allowed to do this" — that is
// the caller's job (canPromote + identity checks). Keeping the gate outside
// the data layer makes the data functions testable in isolation and
// reusable from any future resource-type code path.

import type { Env } from '../types';
import { recordPermissionAudit } from './audit-log';
import { invokeScopeChangeHook } from './scope-change-hooks';
import type { ResourcePermission, ResourceType, Scope } from './types';

interface ResourcePermissionRow {
  id: string;
  resourceType: ResourceType;
  resourceId: string;
  orgId: string;
  ownerUserId: string;
  scope: Scope;
  sharedWithUsers: string;
  promotedBy: string | null;
  promotedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

function parseJsonArray(value: string): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((v) => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function rowToResourcePermission(row: ResourcePermissionRow): ResourcePermission {
  return {
    id: row.id,
    resourceType: row.resourceType,
    resourceId: row.resourceId,
    orgId: row.orgId,
    ownerUserId: row.ownerUserId,
    scope: row.scope,
    sharedWithUsers: parseJsonArray(row.sharedWithUsers),
    promotedBy: row.promotedBy,
    promotedAt: row.promotedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  };
}

export async function getResourcePermission(
  env: Env,
  resourceType: ResourceType,
  resourceId: string
): Promise<ResourcePermission | null> {
  const row = await env.DB.prepare(
    `SELECT id, resource_type AS resourceType, resource_id AS resourceId, org_id AS orgId,
            owner_user_id AS ownerUserId,
            scope, shared_with_users AS sharedWithUsers,
            promoted_by AS promotedBy, promoted_at AS promotedAt,
            created_at AS createdAt, updated_at AS updatedAt
       FROM resource_permissions
      WHERE resource_type = ? AND resource_id = ?
      LIMIT 1`
  )
    .bind(resourceType, resourceId)
    .first<ResourcePermissionRow>();
  return row ? rowToResourcePermission(row) : null;
}

export interface UpsertResourcePermissionParams {
  resourceType: ResourceType;
  resourceId: string;
  orgId: string;
  ownerUserId: string;
  /** Defaults to 'personal' when omitted. */
  scope?: Scope;
  sharedWithUsers?: string[];
  promotedBy?: string | null;
  promotedAt?: string | null;
}

/**
 * Create-or-replace the permission row for a resource. Used by resource-type
 * code paths at creation time. Idempotent on (resourceType, resourceId) via
 * the unique index — re-running with the same params just refreshes the row
 * and is treated as the same record (no separate audit event for an initial
 * write; callers that need an "initial share" audit should call
 * `recordPermissionAudit` directly with action = 'scope_changed' or similar).
 */
export async function upsertResourcePermission(
  env: Env,
  params: UpsertResourcePermissionParams
): Promise<ResourcePermission> {
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  const scope = params.scope ?? 'personal';
  const sharedWithUsers = JSON.stringify(params.sharedWithUsers ?? []);
  await env.DB.prepare(
    `INSERT INTO resource_permissions
       (id, resource_type, resource_id, org_id, owner_user_id,
        scope, shared_with_users, promoted_by, promoted_at,
        created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(resource_type, resource_id) DO UPDATE SET
       owner_user_id = excluded.owner_user_id,
       scope = excluded.scope,
       shared_with_users = excluded.shared_with_users,
       updated_at = excluded.updated_at`
  )
    .bind(
      id,
      params.resourceType,
      params.resourceId,
      params.orgId,
      params.ownerUserId,
      scope,
      sharedWithUsers,
      params.promotedBy ?? null,
      params.promotedAt ?? null,
      now,
      now
    )
    .run();
  const stored = await getResourcePermission(env, params.resourceType, params.resourceId);
  if (!stored) throw new Error('Failed to persist resource permission.');
  return stored;
}

export interface UpdateScopeParams {
  targetScope: Scope;
  actorUserId: string;
}

/**
 * Change a resource's scope. The caller is responsible for the permission
 * gate (canPromote / promotion-request approval). Internally this:
 *   1. Reads the current row (for the audit-log "before" snapshot).
 *   2. Updates scope, promoted_by, promoted_at, updated_at.
 *   3. Writes a `scope_changed` audit entry.
 *   4. Invokes the registered scope-change hook for the resource type
 *      (e.g. `dashboard` keeps its denormalized search documents in sync).
 *      The hook receives the *new* state of
 *      the resource; if it throws, the error propagates so the caller
 *      knows the resource-type-specific table is out of sync and manual
 *      reconciliation is needed. The hook runs AFTER the SQL update and
 *      the audit log so the trail reflects what actually happened.
 */
export async function updateScope(
  env: Env,
  resourceType: ResourceType,
  resourceId: string,
  params: UpdateScopeParams
): Promise<ResourcePermission> {
  const before = await getResourcePermission(env, resourceType, resourceId);
  if (!before) throw new Error(`Resource permission not found: ${resourceType}/${resourceId}`);

  const now = new Date().toISOString();
  const result = await env.DB.prepare(
    `UPDATE resource_permissions
        SET scope = ?,
            promoted_by = ?,
            promoted_at = ?,
            updated_at = ?
      WHERE resource_type = ? AND resource_id = ?`
  )
    .bind(params.targetScope, params.actorUserId, now, now, resourceType, resourceId)
    .run();
  if (result.meta.changes === 0) {
    throw new Error(`Resource permission not found: ${resourceType}/${resourceId}`);
  }

  await recordPermissionAudit(env, {
    orgId: before.orgId,
    resourceType,
    resourceId,
    action: 'scope_changed',
    actorUserId: params.actorUserId,
    before: { scope: before.scope, promotedBy: before.promotedBy, promotedAt: before.promotedAt },
    after: { scope: params.targetScope, promotedBy: params.actorUserId, promotedAt: now },
    createdAt: now
  });

  const after = await getResourcePermission(env, resourceType, resourceId);
  if (!after) throw new Error(`Resource permission disappeared after update: ${resourceType}/${resourceId}`);

  // Hook runs last so a failure here can be surfaced as a partial-update
  // condition without leaving the audit log out of order. See the
  // scope-change-hooks module for the registry contract.
  try {
    await invokeScopeChangeHook(env, after, params.targetScope);
  } catch (hookError) {
    console.error('scope-change hook failed; manual reconciliation may be required', {
      resourceType,
      resourceId,
      targetScope: params.targetScope,
      error: hookError instanceof Error ? hookError.message : String(hookError)
    });
    throw hookError;
  }

  return after;
}

export interface UpdateSharedWithParams {
  /** Pass `null` to leave the user list unchanged, an array to replace. */
  users?: string[] | null;
  actorUserId: string;
}

/**
 * Replace the `shared_with_users` array. Omitted (leave unchanged) or set
 * to a concrete array (replace). Always writes a `shared_with_changed`
 * audit entry.
 */
export async function updateSharedWith(
  env: Env,
  resourceType: ResourceType,
  resourceId: string,
  params: UpdateSharedWithParams
): Promise<ResourcePermission> {
  const before = await getResourcePermission(env, resourceType, resourceId);
  if (!before) throw new Error(`Resource permission not found: ${resourceType}/${resourceId}`);

  const nextUsers = params.users === undefined || params.users === null ? before.sharedWithUsers : params.users;
  const now = new Date().toISOString();
  const result = await env.DB.prepare(
    `UPDATE resource_permissions
        SET shared_with_users = ?,
            updated_at = ?
      WHERE resource_type = ? AND resource_id = ?`
  )
    .bind(JSON.stringify(nextUsers), now, resourceType, resourceId)
    .run();
  if (result.meta.changes === 0) {
    throw new Error(`Resource permission not found: ${resourceType}/${resourceId}`);
  }

  await recordPermissionAudit(env, {
    orgId: before.orgId,
    resourceType,
    resourceId,
    action: 'shared_with_changed',
    actorUserId: params.actorUserId,
    before: { sharedWithUsers: before.sharedWithUsers },
    after: { sharedWithUsers: nextUsers },
    createdAt: now
  });

  const after = await getResourcePermission(env, resourceType, resourceId);
  if (!after) throw new Error(`Resource permission disappeared after update: ${resourceType}/${resourceId}`);
  return after;
}
