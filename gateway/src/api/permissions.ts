// Permission-related API endpoints. The `/api/auth/capabilities` route is
// still defined inline in `src/index.ts` because it is so small, but the
// scope-promotion-request lifecycle lives here.

import { requireOrganizationAdmin } from '../auth/platform-admin';
import { failure, json } from '../lib/http';
import type { Env, Identity } from '../types';
import {
  approvePromotionRequest,
  createPromotionRequest,
  getPromotionRequest,
  getResourcePermission,
  listPromotionRequests,
  PromotionRequestGuardError,
  rejectPromotionRequest
} from '../permissions';
import type { ResourceType, Scope, ScopePromotionRequest } from '../permissions/types';

const VALID_RESOURCE_TYPES: ReadonlySet<ResourceType> = new Set([
  'data_source',
  'saved_query',
  'dashboard',
  'chart',
  'agent_session',
  'knowledge_doc',
  'skill'
]);

const VALID_REQUEST_SCOPES: ReadonlySet<Scope> = new Set(['org', 'platform']);

function asText(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > maxLength) {
    throw new Error(`${label} is required and must be at most ${maxLength} characters.`);
  }
  return value.trim();
}

function asOptionalText(value: unknown, maxLength: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new Error('reason/note must be a string.');
  const trimmed = value.trim();
  if (trimmed.length > maxLength) throw new Error(`reason/note must be at most ${maxLength} characters.`);
  return trimmed || null;
}

function parseResourceType(value: unknown): ResourceType {
  if (typeof value !== 'string' || !VALID_RESOURCE_TYPES.has(value as ResourceType)) {
    throw new Error('resourceType is invalid.');
  }
  return value as ResourceType;
}

function parseRequestedScope(value: unknown): Scope {
  if (typeof value !== 'string' || !VALID_REQUEST_SCOPES.has(value as Scope)) {
    throw new Error('requestedScope must be one of org, platform.');
  }
  return value as Scope;
}

export async function handlePromotionRequests(
  env: Env,
  ctx: Identity,
  request: Request,
  url: URL
): Promise<Response> {
  if (request.method === 'GET') return listPromotionRequestsHandler(env, ctx, url);
  if (request.method === 'POST') return createPromotionRequestHandler(env, ctx, request);
  return failure('Unsupported promotion-request operation.', 405);
}

export async function handlePromotionRequestAction(
  env: Env,
  ctx: Identity,
  id: string,
  action: 'approve' | 'reject',
  request: Request
): Promise<Response> {
  requireOrganizationAdmin(ctx);
  const existing = await getPromotionRequest(env, id);
  if (!existing) return failure('Scope promotion request not found.', 404);
  if (existing.orgId !== (ctx.organizationId ?? ctx.orgId)) {
    return failure('Scope promotion request not found.', 404);
  }
  let note: string | null = null;
  if (request.method === 'POST') {
    try {
      const body = (await request.json()) as Record<string, unknown> | null;
      note = asOptionalText(body?.note, 500);
    } catch {
      // Empty body is fine; only validate when a body is present.
    }
  } else {
    return failure(`Unsupported promotion-request action.`, 405);
  }
  let updated: ScopePromotionRequest;
  try {
    updated = action === 'approve'
      ? await approvePromotionRequest(env, id, ctx.sub, note)
      : await rejectPromotionRequest(env, id, ctx.sub, note);
  } catch (error) {
    if (error instanceof PromotionRequestGuardError) {
      // A resource-type-specific guard refused the approval (Batch 3, e.g.
      // a Saved Query whose target scope would exceed its data source's
      // scope). This is a hard constraint violation, not a state race.
      return failure(error.message, 400);
    }
    // The "already reviewed by someone else" error from the concurrency
    // guard (Part 0 fix) and the "wrong status" pre-check are both
    // 409 Conflict — the caller's intended transition is no longer
    // valid against the current row state.
    const message = error instanceof Error ? error.message : 'Request failed.';
    const status = message.includes('already been reviewed') || message.includes('Cannot approve') || message.includes('Cannot reject') ? 409 : 400;
    return failure(message, status);
  }
  return json({ success: true, data: updated });
}

async function listPromotionRequestsHandler(env: Env, ctx: Identity, url: URL): Promise<Response> {
  requireOrganizationAdmin(ctx);
  const orgId = ctx.organizationId ?? ctx.orgId;
  const status = url.searchParams.get('status');
  const limit = url.searchParams.get('limit');
  const limitNumber = limit ? Math.min(Math.max(Number(limit) || 50, 1), 200) : 50;
  const options: { status?: ScopePromotionRequest['status']; limit: number } = { limit: limitNumber };
  if (status === 'pending' || status === 'approved' || status === 'rejected' || status === 'cancelled') {
    options.status = status;
  }
  const rows = await listPromotionRequests(env, orgId, options);
  return json({ success: true, data: rows });
}

async function createPromotionRequestHandler(env: Env, ctx: Identity, request: Request): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return failure('Request body must be valid JSON.');
  }

  let resourceType: ResourceType;
  let resourceId: string;
  let requestedScope: Scope;
  let reason: string | null;
  try {
    resourceType = parseResourceType(body.resourceType);
    resourceId = asText(body.resourceId, 'resourceId', 100);
    requestedScope = parseRequestedScope(body.requestedScope);
    reason = asOptionalText(body.reason, 500);
  } catch (error) {
    return failure(error instanceof Error ? error.message : 'Invalid request body.', 400);
  }

  const orgId = ctx.organizationId ?? ctx.orgId;
  const existing = await getResourcePermission(env, resourceType, resourceId);
  if (!existing) return failure('Resource permission not found.', 404);
  if (existing.orgId !== orgId) return failure('Resource permission not found.', 404);

  // The actor must be allowed to ask. `org:admin` (or the resource's own
  // owner) can file a promotion request directly. Anyone else has no
  // path -- in particular, `platform_admin` does NOT grant cross-org
  // approval rights here: that role is intentionally narrow per docs
  // §3.3 (it only enables promoting a resource to `platform` scope and
  // managing platform-shared LLM models), and approving a
  // `personal -> org` promotion request in some other org is not part of
  // it. An `org:member` who is not the resource owner also has no path
  // here, per docs §1.
  const isOrgAdmin = ctx.organizationRole === 'org:admin';
  if (!isOrgAdmin && existing.ownerUserId !== ctx.sub) {
    return failure('Only the resource owner or an org admin can request a scope change.', 403);
  }

  try {
    const created = await createPromotionRequest(env, {
      resourceType,
      resourceId,
      orgId,
      requestedBy: ctx.sub,
      requestedScope,
      reason
    });
    return json({ success: true, data: created }, 201);
  } catch (error) {
    // `PromotionRequestGuardError` and generic errors both surface as 400 —
    // a guard refusal (e.g. Saved Query target scope > data source scope) is
    // a client-correctable input problem, not a server fault.
    return failure(error instanceof Error ? error.message : 'Failed to create scope promotion request.', 400);
  }
}
