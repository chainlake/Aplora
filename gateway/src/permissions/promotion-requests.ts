// Scope-promotion-request lifecycle. The request table is the place where
// "owner wants to bump a resource to org (or platform)"
// lands when `canPromote` returns false for a non-org-admin. Org admins
// approve or reject; approval runs the real `updateScope` so the audit
// trail and the actual scope change happen together.

import type { Env } from '../types';
import { recordPermissionAudit } from './audit-log';
import { runPromotionRequestGuard } from './promotion-request-guards';
import { getResourcePermission, updateScope } from './resource-permissions';
import type { ResourceType, ScopePromotionRequest, Scope } from './types';
import { listOrgMemberUserIds } from '../api/org-admin';
import { notifyBestEffort, supersedeOtherRecipientsBestEffort } from '../notifications/write';

/**
 * @internal Thrown when a resource-type-specific guard refuses a promotion
 * request (create or approve). The caller surfaces the reason to the user.
 */
export class PromotionRequestGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PromotionRequestGuardError';
  }
}

interface PromotionRequestRow {
  id: string;
  resourceType: ResourceType;
  resourceId: string;
  orgId: string;
  requestedBy: string;
  requestedScope: Scope;
  currentScope: Scope;
  reason: string | null;
  status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  reviewedBy: string | null;
  reviewedAt: string | null;
  reviewNote: string | null;
  createdAt: string;
  updatedAt: string;
}

const SELECT_REQUEST = `SELECT id, resource_type AS resourceType, resource_id AS resourceId, org_id AS orgId,
       requested_by AS requestedBy, requested_scope AS requestedScope, current_scope AS currentScope,
       reason, status, reviewed_by AS reviewedBy, reviewed_at AS reviewedAt, review_note AS reviewNote,
       created_at AS createdAt, updated_at AS updatedAt
  FROM scope_promotion_requests`;

function rowToRequest(row: PromotionRequestRow): ScopePromotionRequest {
  return { ...row };
}

export interface CreatePromotionRequestParams {
  resourceType: ResourceType;
  resourceId: string;
  orgId: string;
  requestedBy: string;
  /** Scope the actor wants the resource to end up at. Must be > current. */
  requestedScope: Scope;
  reason?: string | null;
}

/**
 * Open a new promotion request. The actor's identity and the resource's
 * current scope are read from the DB; the new request is recorded as
 * `pending` and a `promotion_requested` audit entry is written.
 *
 * Note: this function intentionally does NOT call `canPromote`. The check
 * that "this actor is allowed to ask at all" (i.e. resource owner)
 * is the caller's responsibility — the caller performs that
 * gate before calling here.
 */
export async function createPromotionRequest(
  env: Env,
  params: CreatePromotionRequestParams
): Promise<ScopePromotionRequest> {
  const resource = await getResourcePermission(env, params.resourceType, params.resourceId);
  if (!resource) throw new Error(`Resource permission not found: ${params.resourceType}/${params.resourceId}`);
  if (resource.orgId !== params.orgId) throw new Error('Resource belongs to a different organization.');

  // Run the resource-type-specific pre-flight guard, if one is registered
  // (Batch 3 extension point — see promotion-request-guards.ts). For
  // `saved_query` this enforces the derived-resource invariant that the
  // target scope never exceeds the base data source's scope.
  const guard = await runPromotionRequestGuard(env, resource, params.requestedScope);
  if (!guard.ok) {
    throw new PromotionRequestGuardError(
      guard.reason ?? 'This scope promotion is not allowed for this resource.'
    );
  }

  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO scope_promotion_requests
       (id, resource_type, resource_id, org_id, requested_by, requested_scope, current_scope, reason, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
  )
    .bind(
      id,
      params.resourceType,
      params.resourceId,
      params.orgId,
      params.requestedBy,
      params.requestedScope,
      resource.scope,
      params.reason ?? null,
      now,
      now
    )
    .run();

  await recordPermissionAudit(env, {
    orgId: params.orgId,
    resourceType: params.resourceType,
    resourceId: params.resourceId,
    action: 'promotion_requested',
    actorUserId: params.requestedBy,
    after: { requestId: id, requestedScope: params.requestedScope, currentScope: resource.scope, reason: params.reason ?? null },
    createdAt: now
  });

  const stored = await env.DB.prepare(`${SELECT_REQUEST} WHERE id = ?`).bind(id).first<PromotionRequestRow>();
  if (!stored) throw new Error('Failed to persist scope promotion request.');

  // Notification Center Phase 2, trigger 4.11 (see
  // notification-center-backend-design.md section 4). Every org:admin
  // gets notified with live Approve/Reject buttons -- NOT every member,
  // this is a permissions decision, not general org news. `contextId`
  // is this request's own id, so the api_call action handlers
  // (src/notifications/actions.ts) can look the request back up when a
  // button is actually clicked. `org:member` is intentionally excluded
  // (docs §1: only org:admin may approve a scope-promotion request;
  // org:member is who files the request in the first place).
  const adminUserIds = await listOrgMemberUserIds(env, params.orgId, ['org:admin']);
  if (adminUserIds.length > 0) {
    await notifyBestEffort(env, {
      type: 'permission.promotion.requested',
      title: `Permission upgrade requested for ${params.resourceType.replace(/_/g, ' ')}`,
      body: `Requested scope: ${params.requestedScope} (currently ${resource.scope}).${
        params.reason ? ` Reason: ${params.reason}` : ''
      }`,
      actions: [
        { id: 'approve', label: 'Approve', type: 'api_call', style: 'primary' },
        { id: 'reject', label: 'Reject', type: 'api_call', style: 'danger' }
      ],
      orgId: params.orgId,
      createdBy: params.requestedBy,
      contextId: id,
      recipientUserIds: adminUserIds
    });
  }

  return rowToRequest(stored);
}

export async function getPromotionRequest(
  env: Env,
  requestId: string
): Promise<ScopePromotionRequest | null> {
  const row = await env.DB.prepare(`${SELECT_REQUEST} WHERE id = ?`).bind(requestId).first<PromotionRequestRow>();
  return row ? rowToRequest(row) : null;
}

/**
 * Approve a pending request. Performs the actual `updateScope` so the
 * resource's new scope and the audit trail land in one transaction-shaped
 * sequence. The caller must already have validated the reviewer is an
 * org admin for `request.orgId` (the API handler does that).
 */
export async function approvePromotionRequest(
  env: Env,
  requestId: string,
  reviewerId: string,
  note?: string | null
): Promise<ScopePromotionRequest> {
  const existing = await getPromotionRequest(env, requestId);
  if (!existing) throw new Error('Scope promotion request not found.');
  if (existing.status !== 'pending') throw new Error(`Cannot approve a request with status "${existing.status}".`);
  if (existing.requestedBy === reviewerId) {
    throw new Error('Reviewer cannot be the same user as the requester.');
  }

  // Re-run the resource-type-specific pre-flight guard at approval time
  // (Batch 3 extension point). A request that was valid when opened may no
  // longer be approvable — e.g. a Saved Query's base data source was demoted
  // after the request was created. Refusing here keeps the resource from ever
  // landing at a scope above its data source.
  const resource = await getResourcePermission(env, existing.resourceType, existing.resourceId);
  if (!resource) throw new Error('Resource permission not found.');
  const guard = await runPromotionRequestGuard(env, resource, existing.requestedScope);
  if (!guard.ok) {
    throw new PromotionRequestGuardError(
      guard.reason ?? 'This scope promotion is not allowed for this resource.'
    );
  }

  const now = new Date().toISOString();
  const updateResult = await env.DB.prepare(
    `UPDATE scope_promotion_requests
        SET status = 'approved', reviewed_by = ?, reviewed_at = ?, review_note = ?, updated_at = ?
      WHERE id = ? AND status = 'pending'`
  )
    .bind(reviewerId, now, note ?? null, now, requestId)
    .run();
  // Defense in depth: the pre-check above reads `status = 'pending'`, but
  // a concurrent reviewer could have moved the row to 'approved' between
  // that read and this UPDATE. The WHERE clause already protects the
  // row, but the function must surface the loss instead of silently
  // double-applying the scope change (Batch 2 / Part 0).
  if (updateResult.meta.changes === 0) {
    throw new Error('This request has already been reviewed by someone else.');
  }

  // The actual scope change. This writes its own `scope_changed` audit
  // entry, so the trail will show: requested → approved → scope_changed.
  await updateScope(env, existing.resourceType, existing.resourceId, {
    targetScope: existing.requestedScope,
    actorUserId: reviewerId
  });

  await recordPermissionAudit(env, {
    orgId: existing.orgId,
    resourceType: existing.resourceType,
    resourceId: existing.resourceId,
    action: 'promotion_approved',
    actorUserId: reviewerId,
    before: { requestStatus: 'pending' },
    after: { requestStatus: 'approved', note: note ?? null },
    createdAt: now
  });

  // Notification Center Phase 2, trigger 4.12 + the "other admins'
  // copies stop looking actionable" bookkeeping this trigger's whole
  // reason for being Phase 2's flagship complex case (see
  // notification-center-backend-design.md section 4's own note on
  // 4.11/4.12). Both best-effort -- see that file's header comment on
  // why a notification failure must never undo or fail an approval that
  // already succeeded (the scope change and audit entry above are done).
  await notifyBestEffort(env, {
    type: 'permission.promotion.approved',
    title: 'Your permission request was approved',
    body: `Your request to raise ${existing.resourceType.replace(/_/g, ' ')} to ${existing.requestedScope} was approved.`,
    orgId: existing.orgId,
    createdBy: reviewerId,
    contextId: requestId,
    recipientUserIds: [existing.requestedBy]
  });
  await supersedeOtherRecipientsBestEffort(env, {
    type: 'permission.promotion.requested',
    contextId: requestId,
    excludeUserId: reviewerId
  });

  const after = await getPromotionRequest(env, requestId);
  if (!after) throw new Error('Scope promotion request disappeared after update.');
  return after;
}

export async function rejectPromotionRequest(
  env: Env,
  requestId: string,
  reviewerId: string,
  note?: string | null
): Promise<ScopePromotionRequest> {
  const existing = await getPromotionRequest(env, requestId);
  if (!existing) throw new Error('Scope promotion request not found.');
  if (existing.status !== 'pending') throw new Error(`Cannot reject a request with status "${existing.status}".`);

  const now = new Date().toISOString();
  const updateResult = await env.DB.prepare(
    `UPDATE scope_promotion_requests
        SET status = 'rejected', reviewed_by = ?, reviewed_at = ?, review_note = ?, updated_at = ?
      WHERE id = ? AND status = 'pending'`
  )
    .bind(reviewerId, now, note ?? null, now, requestId)
    .run();
  // See the matching note in approvePromotionRequest above — same race
  // window applies.
  if (updateResult.meta.changes === 0) {
    throw new Error('This request has already been reviewed by someone else.');
  }

  await recordPermissionAudit(env, {
    orgId: existing.orgId,
    resourceType: existing.resourceType,
    resourceId: existing.resourceId,
    action: 'promotion_rejected',
    actorUserId: reviewerId,
    before: { requestStatus: 'pending' },
    after: { requestStatus: 'rejected', note: note ?? null },
    createdAt: now
  });

  // Notification Center Phase 2, trigger 4.12 -- same reasoning as the
  // matching block in approvePromotionRequest above.
  await notifyBestEffort(env, {
    type: 'permission.promotion.rejected',
    title: 'Your permission request was rejected',
    body: `Your request to raise ${existing.resourceType.replace(/_/g, ' ')} to ${existing.requestedScope} was rejected.${
      note ? ` Note: ${note}` : ''
    }`,
    orgId: existing.orgId,
    createdBy: reviewerId,
    contextId: requestId,
    recipientUserIds: [existing.requestedBy]
  });
  await supersedeOtherRecipientsBestEffort(env, {
    type: 'permission.promotion.requested',
    contextId: requestId,
    excludeUserId: reviewerId
  });

  const after = await getPromotionRequest(env, requestId);
  if (!after) throw new Error('Scope promotion request disappeared after update.');
  return after;
}

export interface ListPromotionRequestsOptions {
  status?: ScopePromotionRequest['status'];
  limit?: number;
}

export async function listPromotionRequests(
  env: Env,
  orgId: string,
  options: ListPromotionRequestsOptions = {}
): Promise<ScopePromotionRequest[]> {
  const status = options.status;
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
  const result = status
    ? await env.DB.prepare(`${SELECT_REQUEST} WHERE org_id = ? AND status = ? ORDER BY created_at DESC LIMIT ?`)
        .bind(orgId, status, limit)
        .all<PromotionRequestRow>()
    : await env.DB.prepare(`${SELECT_REQUEST} WHERE org_id = ? ORDER BY created_at DESC LIMIT ?`)
        .bind(orgId, limit)
        .all<PromotionRequestRow>();
  return (result.results ?? []).map(rowToRequest);
}
