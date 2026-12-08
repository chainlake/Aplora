// Agent Session read-only share links (Batch 5).
//
// Deliberately does NOT use the `resource_permissions` / scope model
// (docs/chainlake-permission-model.md §4.1): conversation history stays
// Personal, and sharing is an explicit "generate a read-only share link"
// action. A link is an opaque high-entropy token (+ optional expiry + fully
// revocable), so only someone holding the link can see the thread; the
// session is never enumerable in a list for anyone but its owner.
//
// Visibility rules for the public (shared) view:
//   - the token must exist, be un-revoked, and not expired;
//   - the viewer must be a signed-in user in the SAME org as the sharer;
//   - any failure is returned as 404 (not 403) so we never leak whether a
//     token exists or is merely out-of-reach.
//
// Shared content is read-only message text only — no Tool calls (Trace) and
// no Chart/Canvas specs, which contain SQL/table/schema detail beyond what
// the "show me the conclusion" sharing intent calls for.

import { failure, json } from '../lib/http';
import { recordPermissionAudit } from '../permissions/audit-log';
import { requireMfaComplianceForActiveOrg } from '../auth/mfa-enforcement';
import type { Env, Identity } from '../types';

const DEFAULT_EXPIRES_DAYS = 30;

interface AgentThreadShare {
  id: string;
  threadId: string;
  orgId: string;
  createdBy: string;
  token: string;
  expiresAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  sharedByName: string;
}

/**
 * Best-available display name for a user. There is no central users table,
 * and the project_members display-name cache is gone with the project
 * layer (Batch 5) -- always use the short, stable id-derived form.
 */
async function resolveDisplayName(_env: Env, _orgId: string, userId: string): Promise<string> {
  return userId.length > 11 ? `user_${userId.slice(0, 8)}` : userId;
}

/** Owner check for share management (create / list / revoke). */
async function loadOwnedThread(env: Env, ctx: Identity, id: string): Promise<{ id: string; orgId: string } | Response> {
  const thread = await env.DB
    .prepare('SELECT id, org_id AS orgId FROM agent_threads WHERE id = ? AND org_id = ? AND user_id = ?')
    .bind(id, ctx.orgId, ctx.sub)
    .first<{ id: string; orgId: string }>();
  if (!thread) return failure('Thread not found.', 404);
  return thread;
}

function shareUrlFor(req: Request, token: string): string {
  // Prefer an explicit origin the caller may pass; otherwise derive from the
  // incoming request. A share link is absolute so it works from any client.
  const origin = req.headers.get('origin') ?? new URL(req.url).origin;
  return `${origin.replace(/\/$/, '')}/shared/agent-sessions/${token}`;
}

export async function handleAgentSessionShares(
  env: Env,
  ctx: Identity,
  id: string,
  request: Request
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  const thread = await loadOwnedThread(env, ctx, id);
  if (thread instanceof Response) return thread;

  if (request.method === 'GET') {
    const rows = await env.DB
      .prepare(
        `SELECT id, thread_id AS threadId, org_id AS orgId, created_by AS createdBy,
                token, expires_at AS expiresAt, revoked_at AS revokedAt,
                created_at AS createdAt, shared_by_name AS sharedByName
           FROM agent_thread_shares
          WHERE thread_id = ?
          ORDER BY created_at DESC`
      )
      .bind(id)
      .all<Record<string, unknown>>();
    return json({ success: true, data: rows.results });
  }

  if (request.method === 'POST') {
    return createAgentSessionShare(env, ctx, thread.id, request);
  }

  return failure('Unsupported share operation.', 405);
}

async function createAgentSessionShare(env: Env, ctx: Identity, threadId: string, request: Request): Promise<Response> {
  let body: { expiresDays?: number } = {};
  try {
    body = (await request.json()) as { expiresDays?: number };
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }

  const days =
    typeof body.expiresDays === 'number' && Number.isFinite(body.expiresDays) && body.expiresDays > 0
      ? body.expiresDays
      : DEFAULT_EXPIRES_DAYS;

  const now = new Date();
  const expiresAt = new Date(now.getTime() + days * 24 * 60 * 60 * 1000).toISOString();
  const token = crypto.randomUUID();
  const displayName = await resolveDisplayName(env, ctx.orgId, ctx.sub);
  const id = crypto.randomUUID();

  await env.DB
    .prepare(
      'INSERT INTO agent_thread_shares (id, thread_id, org_id, created_by, token, expires_at, revoked_at, created_at, shared_by_name) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)'
    )
    .bind(id, threadId, ctx.orgId, ctx.sub, token, expiresAt, now.toISOString(), displayName)
    .run();

  await recordPermissionAudit(env, {
    orgId: ctx.orgId,
    resourceType: 'agent_session',
    resourceId: threadId,
    action: 'share_link_created',
    actorUserId: ctx.sub,
    after: { shareId: id, expiresAt, token }
  });

  return json(
    {
      success: true,
      data: {
        id,
        token,
        expiresAt,
        shareUrl: shareUrlFor(request, token)
      }
    },
    201
  );
}

export async function handleAgentSessionShareRevoke(
  env: Env,
  ctx: Identity,
  threadId: string,
  shareId: string,
  request: Request
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  const thread = await loadOwnedThread(env, ctx, threadId);
  if (thread instanceof Response) return thread;

  const share = await env.DB
    .prepare('SELECT id, token, revoked_at AS revokedAt FROM agent_thread_shares WHERE id = ? AND thread_id = ?')
    .bind(shareId, threadId)
    .first<{ id: string; token: string; revokedAt: string | null }>();
  if (!share) return failure('Share link not found.', 404);
  if (share.revokedAt) return json({ success: true, data: { id: share.id, alreadyRevoked: true } });

  const revokedAt = new Date().toISOString();
  await env.DB
    .prepare('UPDATE agent_thread_shares SET revoked_at = ? WHERE id = ?')
    .bind(revokedAt, shareId)
    .run();

  await recordPermissionAudit(env, {
    orgId: ctx.orgId,
    resourceType: 'agent_session',
    resourceId: threadId,
    action: 'share_link_revoked',
    actorUserId: ctx.sub,
    after: { shareId }
  });

  return json({ success: true, data: { id: share.id, revokedAt } });
}

/**
 * GET /api/agent/sessions/shared/:token — the only share endpoint that is NOT
 * gated on being the resource owner. The viewer must be signed in and in the
 * SAME org as the sharer. Any failure returns 404 so a bad token and a
 * legitimate-but-out-of-reach token are indistinguishable to the client.
 */
export async function handleSharedAgentSession(
  env: Env,
  ctx: Identity,
  token: string
): Promise<Response> {
  // Deliberately NOT gated by requireMfaComplianceForActiveOrg, unlike
  // every other handler in this file -- this endpoint is how a share
  // LINK gets viewed, which by definition may be opened by someone
  // without full org access (that's the point of a share link). Gating
  // it on the VIEWER's own org-MFA-compliance would be the wrong check
  // entirely; the actual authorization here is the token + same-org
  // check just below, which is a different and already-existing
  // mechanism. Also note this compares `share.orgId !== ctx.orgId`
  // (the legacy personal-namespace field), not `ctx.organizationId` --
  // a pre-existing detail of this endpoint, not something introduced or
  // changed by the MFA enforcement work.
  const share = await env.DB
    .prepare(
      `SELECT id, thread_id AS threadId, org_id AS orgId, created_by AS createdBy,
              token, expires_at AS expiresAt, revoked_at AS revokedAt,
              created_at AS createdAt, shared_by_name AS sharedByName
         FROM agent_thread_shares
        WHERE token = ?
        LIMIT 1`
    )
    .bind(token)
    .first<AgentThreadShare>();
  if (!share) return failure('This shared conversation is unavailable.', 404);
  if (share.revokedAt) return failure('This shared conversation is unavailable.', 404);
  if (share.expiresAt && share.expiresAt <= new Date().toISOString()) {
    return failure('This shared conversation is unavailable.', 404);
  }
  // Same-org only. Return 404 (never 403) to avoid leaking token existence.
  if (share.orgId !== ctx.orgId) return failure('This shared conversation is unavailable.', 404);

  const thread = await env.DB
    .prepare('SELECT id, title FROM agent_threads WHERE id = ? LIMIT 1')
    .bind(share.threadId)
    .first<{ id: string; title: string }>();
  if (!thread) return failure('This shared conversation is unavailable.', 404);

  const messages = await env.DB
    .prepare(
      `SELECT id, role, content, created_at AS createdAt
         FROM agent_messages
        WHERE thread_id = ?
        ORDER BY created_at`
    )
    .bind(share.threadId)
    .all<{ id: string; role: string; content: string; createdAt: string }>();

  return json({
    success: true,
    data: {
      threadId: thread.id,
      title: thread.title,
      sharedByName: share.sharedByName,
      sharedAt: share.createdAt,
      messages: messages.results
    }
  });
}
