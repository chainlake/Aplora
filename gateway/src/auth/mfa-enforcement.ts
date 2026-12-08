import { failure } from '../lib/http';
import { getOrgForceMfa } from '../api/org-security';
import { authProviderKind, getIdentityProvider } from '../identity';
import { fetchZitadelMe } from '../api/self-service';
import type { Env, Identity } from '../types';

// NOTE on the import graph: this file imports FROM api/org-security.ts,
// which itself imports FROM api/org-admin.ts -- and org-admin.ts's
// handlers import `requireMfaCompliance` FROM this file. That's a
// circular reference (org-admin.ts -> mfa-enforcement.ts ->
// org-security.ts -> org-admin.ts). Confirmed safe: every cross-reference
// here is a plain function call made from inside another function body,
// never a value read at module-top-level evaluation time, so by the time
// any of these functions actually run, every module involved has already
// finished initializing (standard ESM/CJS circular-import safety rule).
// `npx tsc --noEmit` compiles clean with this graph as of this batch --
// re-verify that if this graph gets more tangled later.

/**
 * Server-side MFA enforcement, closing the gap the console-only check
 * (OrganizationProvider + handleGetOrgMfaEnforcementStatus) left open:
 * a member who is genuinely logged in with a valid, legitimate token
 * could bypass the console's UI wall entirely and call these endpoints
 * directly, since the wall only lived in React Router. This module is
 * what a HANDLER calls to close that specific bypass -- same
 * "explicit per-handler guard" convention as `requireOrgAdmin`/
 * `requireOrgMember` in org-admin.ts, not baked into the universal
 * request pipeline in server.ts.
 *
 * WHY NOT baked into server.ts's pipeline for every request: the
 * console attaches `X-Org-Id` for the active org on most requests, not
 * only ones that actually touch that org's data -- a blanket "block
 * every request whenever ctx.organizationId resolves to a
 * non-compliant org" would ALSO block /api/profile/* (the self-service
 * MFA enrollment endpoints themselves!) and /api/notifications/* and
 * /api/orgs/:id/mfa-enforcement-status, creating a genuine deadlock: a
 * blocked member could never reach the very endpoints needed to fix
 * their own compliance. Applying this per-handler, only to genuine
 * org-data endpoints, avoids that by construction -- endpoints that
 * never call this function are never at risk of self-locking anyone out.
 *
 * SCOPE, stated plainly rather than silently claimed as complete:
 * covers org-admin.ts's member-management endpoints (list/add/update/
 * remove), org-audit-log.ts's audit log, dashboard.ts
 * (and, transitively, dashboard-variables.ts and dashboard-folders.ts,
 * which are only ever reached through dashboard.ts's own dispatch or
 * agents/tools.ts's tool-call layer -- both already gated upstream, so
 * they don't each need their own separate call), saved-queries.ts,
 * semantic-models.ts, query.ts (including the actual SQL execution
 * endpoint), charts.ts, explorer.ts, lineage.ts, metrics.ts,
 * data-connections.ts, agent.ts (thread list/detail, the actual agent
 * stream, tool-call/usage traces, chart/query asset views),
 * agent-shares.ts's share-management endpoints, home-overview.ts,
 * home-activity.ts, and org-usage.ts.
 *
 * Deliberately NOT wired into:
 *  - org-security.ts's own get/update-security endpoints -- an
 *    org:admin must always be able to reach their own org's Security
 *    settings, including to turn force-MFA back OFF, even if they
 *    personally aren't MFA-compliant. Gating the emergency brake itself
 *    would be a worse failure mode than the gap being closed.
 *  - org-plan.ts (plan tier isn't sensitive) and org lifecycle actions
 *    (create/rename/delete an org).
 *  - agent-shares.ts's handleSharedAgentSession specifically (viewing a
 *    share LINK) -- that endpoint's whole purpose is letting someone
 *    without full org access view a shared conversation; gating it on
 *    the viewer's own MFA compliance would defeat the point of a share
 *    link. Its own existing token + same-org check is the correct,
 *    different mechanism for that endpoint, not a gap.
 *  - agentModels/agentStatus (read-only capability/status, not customer
 *    data) and formatSql (pure text formatting, touches no org data at
 *    all).
 *
 * Extending further (if a not-yet-covered handler turns out to matter)
 * is the same one-line call repeated at that handler, not a different
 * mechanism.
 *
 * PERFORMANCE: both the org's forceMfa flag and the calling user's own
 * MFA-satisfied status are cached in-memory per Pod (NOT shared across
 * the gateway's replicas, same "per-Pod, not global" shape as
 * notifications/stream-registry.ts) for a short TTL, so a hot
 * team-management/audit-log page doesn't cost 1-2 extra Zitadel round
 * trips on every single request. A short staleness window (up to
 * CACHE_TTL_MS) is an accepted tradeoff -- both toggling org-wide
 * force-MFA and a member's own MFA enrollment/removal are already rare,
 * deliberate actions, not something requiring instant cross-request
 * consistency. Self-service.ts's own MFA enroll/remove handlers
 * actively invalidate this user's cache entry immediately on success
 * (see invalidateMfaSatisfiedCache below), so the ONLY realistic
 * staleness a person can actually experience is "an admin toggled
 * force-MFA and it takes up to a minute to start applying to other
 * members' direct API calls" -- not "I just set up MFA and I'm still
 * blocked."
 */

const CACHE_TTL_MS = 60_000;

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const forceMfaCache = new Map<string, CacheEntry<boolean>>();
const mfaSatisfiedCache = new Map<string, CacheEntry<boolean>>();

async function getOrgForceMfaCached(env: Env, orgId: string): Promise<boolean> {
  const cached = forceMfaCache.get(orgId);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  let value: boolean;
  if (authProviderKind(env) === 'logto') {
    // Logto OSS does not expose the paid organization-level force-MFA
    // policy; Chainlake keeps this flag in its own organizations row and
    // enforces it in the gateway.
    const row = await env.DB.prepare('SELECT force_mfa FROM organizations WHERE id = ?')
      .bind(orgId)
      .first<{ force_mfa: number | null }>()
      .catch(() => null);
    value = Boolean(row?.force_mfa);
  } else {
    value = await getOrgForceMfa(env, orgId);
  }
  forceMfaCache.set(orgId, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  return value;
}

async function getUserMfaSatisfiedCached(env: Env, ctx: Identity, request: Request): Promise<boolean> {
  const cached = mfaSatisfiedCache.get(ctx.sub);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  if (authProviderKind(env) === 'logto') {
    const satisfied = await getIdentityProvider(env).hasMfa(env, ctx.sub);
    mfaSatisfiedCache.set(ctx.sub, { value: satisfied, expiresAt: Date.now() + CACHE_TTL_MS });
    return satisfied;
  }

  const factorsResult = await fetchZitadelMe(env, request, '/auth/v1/users/me/auth_factors/_search', 'POST', {});
  if (!factorsResult.ok) {
    // Fails OPEN on a Zitadel call failure, same reasoning as
    // getOrgForceMfa -- an outage should degrade to "not blocking",
    // not "everyone locked out". Deliberately NOT cached: caching a
    // fail-open `true` would keep someone wrongly un-blocked for a full
    // TTL window even after Zitadel recovers and would actually say
    // they're non-compliant. Recomputing on the next request is cheap
    // enough for what should be a rare failure mode.
    console.error('Could not read MFA factors for enforcement check; failing open.', { userId: ctx.sub });
    return true;
  }

  const body = factorsResult.data as { result?: Array<{ otp?: unknown; u2f?: unknown }> };
  const factors = body.result ?? [];
  // Either TOTP (otp) or a passkey (u2f, Zitadel's WebAuthn-based
  // "Passwordless" factor) counts -- same rule
  // handleGetOrgMfaEnforcementStatus uses, kept in sync deliberately
  // rather than each having its own copy of the "what counts as MFA"
  // decision.
  const satisfied = factors.some((factor) => factor.otp !== undefined || factor.u2f !== undefined);
  mfaSatisfiedCache.set(ctx.sub, { value: satisfied, expiresAt: Date.now() + CACHE_TTL_MS });
  return satisfied;
}

/** Called from org-security.ts's handleUpdateOrgSecurity immediately
 *  after a successful write, so an admin flipping force-MFA doesn't
 *  leave OTHER members' direct-API access following the old value for
 *  up to a minute -- matches invalidateMfaSatisfiedCache's reasoning on
 *  the per-user side. */
export function invalidateOrgForceMfaCache(orgId: string): void {
  forceMfaCache.delete(orgId);
}

/** Called from self-service.ts immediately after MFA enrollment/removal
 *  succeeds, so a member who just fixed their own compliance doesn't
 *  have to wait out the cache TTL to see it take effect on their very
 *  next org-data request. */
export function invalidateMfaSatisfiedCache(userId: string): void {
  mfaSatisfiedCache.delete(userId);
}

/**
 * Convenience wrapper for the (very common) case where the handler
 * already trusts `ctx.organizationId` as this request's resolved org --
 * the same field verifyBrowserIdentity/resolveOrg (auth/browser-identity.ts)
 * already computes once per request from the X-Org-Id header + the
 * caller's real grants, and the same field the rest of this codebase's
 * org-scoped handlers already use (confirmed by grep across
 * dashboard.ts, saved-queries.ts, semantic-models.ts,
 * metrics.ts, data-connections.ts, etc. before writing this -- not
 * assumed). No project-table lookup needed: the org context for a
 * request is resolved once, centrally, and this just reuses it, exactly
 * like every other permission check in these files already does.
 *
 * Returns `null` (proceed) when `ctx.organizationId` isn't set at all
 * (a legacy/personal-scope request with no real Zitadel org in play --
 * there is no org-level MFA policy to even check in that case).
 */
export async function requireMfaComplianceForActiveOrg(
  env: Env,
  ctx: Identity,
  request: Request
): Promise<Response | null> {
  if (!ctx.organizationId) return null;
  return requireMfaCompliance(env, ctx, request, ctx.organizationId);
}

/**
 * The guard itself. Returns a 403 `Response` to return as-is if the
 * caller must be blocked, or `null` if they're clear to proceed --
 * matches the shape of a handler's own early-return checks
 * (`if (!requireOrgAdmin(...)) return failure(...)`), just async.
 */
export async function requireMfaCompliance(
  env: Env,
  ctx: Identity,
  request: Request,
  orgId: string
): Promise<Response | null> {
  const required = await getOrgForceMfaCached(env, orgId);
  if (!required) return null;

  const satisfied = await getUserMfaSatisfiedCached(env, ctx, request);
  if (satisfied) return null;

  return failure(
    'This organization requires multi-factor authentication. Set up MFA in Account Settings to continue.',
    403
  );
}
