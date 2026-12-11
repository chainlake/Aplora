import { failure, json } from '../lib/http';
import {
  callZitadelAsService,
  requireOrgAdmin,
  requireOrgMember,
  listOrgMemberUserIds
} from './org-admin';
import { fetchZitadelMe } from './self-service';
import { notifyBestEffort } from '../notifications/write';
import { invalidateOrgForceMfaCache } from '../auth/mfa-enforcement';
import type { Env, Identity } from '../types';

/**
 * Organization Settings → Security page: "force every member of this
 * organization to use MFA" toggle. Backed by Zitadel's Login Policy,
 * which is the ONLY place `forceMfa` lives -- confirmed by checking the
 * v2 SettingsService first (per the task brief's explicit instruction to
 * prefer v2 if it supports org-level overrides) and finding it does NOT:
 * per Zitadel's own public decision log (github.com/zitadel/zitadel/wiki/
 * Decision-Log, "SettingsService v2 ... Write operations exist only for
 * SecuritySettings and OrganizationSettings" -- LoginSettings is
 * explicitly read-only in v2). `forceMfa` is therefore only writable
 * through the legacy Management v1 policy endpoints:
 *
 *   GET  /management/v1/policies/login   (GetLoginPolicy)
 *   POST /management/v1/policies/login   (AddCustomLoginPolicy)
 *   PUT  /management/v1/policies/login   (UpdateCustomLoginPolicy)
 *
 * All three confirmed directly from zitadel.com/docs on 2026-08-23 (not
 * recalled from training data, per this project's standing rule for
 * Zitadel API work). PUT for UpdateCustomLoginPolicy was CONFIRMED
 * correct against a live instance (this endpoint's earlier "guess
 * PUT-vs-POST from GetLoginPolicy's isDefault flag" approach picked the
 * wrong one on a real org and got "Login Policy already exists
 * (Org-Dgfb2)" back -- the fix wasn't the HTTP method, it was ditching
 * the isDefault-based guess entirely; see handleUpdateOrgSecurity's own
 * comment on the try-PUT-then-fall-back-to-POST approach that replaced it).
 *
 * Org-scoping: the Management API is NOT inherently org-scoped for a
 * service-account caller -- per zitadel.com/docs' API overview, "The
 * target organization is determined by the x-zitadel-orgid request
 * header, or falls back to the organization of the authenticated user."
 * The `chainlake-gateway-org-admin` service account's own resource-owner
 * org is the platform org, not whichever customer org this request is
 * about, so every call below passes `x-zitadel-orgid` explicitly
 * (`callZitadelAsService`'s new `extraHeaders` param -- see that
 * function's updated header comment in org-admin.ts).
 *
 * Permission: org:admin ONLY (this is an admin-only control, unlike
 * org-audit-log.ts's narrower-for-non-admins model). Reuses
 * `requireOrgAdmin` verbatim from org-admin.ts rather than re-deriving it.
 */

interface ZitadelLoginPolicy {
  allowUsernamePassword?: boolean;
  allowRegister?: boolean;
  allowExternalIdp?: boolean;
  forceMfa?: boolean;
  forceMfaLocalOnly?: boolean;
  passwordlessType?: string;
  isDefault?: boolean;
  hidePasswordReset?: boolean;
  ignoreUnknownUsernames?: boolean;
  allowDomainDiscovery?: boolean;
  disableLoginWithEmail?: boolean;
  disableLoginWithPhone?: boolean;
}

interface GetLoginPolicyResponse {
  policy?: ZitadelLoginPolicy;
  isDefault?: boolean;
}

interface ZitadelErrorBody {
  error?: { message?: string };
}

/** Best-effort read of the `{success:false, error:{message}}` shape
 *  `failure()` (lib/http.ts) builds, without assuming the caller hasn't
 *  already consumed the response body -- `.clone()` first. Used only for
 *  the retry heuristic below; never surfaced to the browser directly. */
async function readFailureMessage(response: Response): Promise<string> {
  try {
    const body = (await response.clone().json()) as ZitadelErrorBody;
    return body.error?.message ?? '';
  } catch {
    return '';
  }
}

function orgIdHeader(orgId: string): Record<string, string> {
  return { 'x-zitadel-orgid': orgId };
}

/**
 * Reads just the forceMfa boolean for an org -- extracted out of
 * handleGetOrgSecurity so handleGetOrgMfaEnforcementStatus (below) AND
 * auth/mfa-enforcement.ts's cached wrapper can reuse it without also
 * requiring org:admin. Any Zitadel call failure here fails OPEN (returns
 * false) rather than blocking every member out of an org because
 * Zitadel was briefly unreachable -- an availability incident on
 * Zitadel's side should degrade to "MFA not enforced right now", not
 * "nobody can use SemaQuery at all".
 */
export async function getOrgForceMfa(env: Env, orgId: string): Promise<boolean> {
  const result = await callZitadelAsService(
    env,
    '/management/v1/policies/login',
    'GET',
    undefined,
    orgIdHeader(orgId)
  );
  if (!result.ok) {
    console.error('Could not read org login policy for MFA enforcement check; failing open.', {
      orgId
    });
    return false;
  }
  const body = result.data as GetLoginPolicyResponse;
  return Boolean(body.policy?.forceMfa);
}

/** GET /api/orgs/:id/security — current force-MFA state for this org. */
export async function handleGetOrgSecurity(
  env: Env,
  ctx: Identity,
  _request: Request,
  orgId: string
): Promise<Response> {
  if (!requireOrgAdmin(ctx, orgId))
    return failure('You are not an admin of this organization.', 403);

  const result = await callZitadelAsService(
    env,
    '/management/v1/policies/login',
    'GET',
    undefined,
    orgIdHeader(orgId)
  );
  if (!result.ok) return result.response;

  const body = result.data as GetLoginPolicyResponse;
  const policy = body.policy ?? {};
  return json({
    success: true,
    data: {
      forceMfa: Boolean(policy.forceMfa),
      // Whether this org already has a custom login policy of its own
      // (false) or is still inheriting the instance default (true) --
      // exposed mainly so the frontend/logs can tell "off because never
      // configured" apart from "explicitly turned off" if that ever
      // matters, not required for the toggle to render correctly.
      //
      // CAVEAT (found via a real bug, see handleUpdateOrgSecurity's own
      // comment): this codebase's assumption about where/how Zitadel's
      // `isDefault` flag is actually represented was proven wrong once
      // already for the PUT-vs-POST decision, which no longer depends on
      // this field at all. This read-only `isInherited` value still
      // depends on it and hasn't been independently re-verified -- treat
      // it as an unconfirmed best-effort hint, not a fact to build
      // further logic on without checking first.
      isInherited: Boolean(policy.isDefault ?? body.isDefault)
    }
  });
}

/** PATCH /api/orgs/:id/security — set force-MFA state for this org. */
export async function handleUpdateOrgSecurity(
  env: Env,
  ctx: Identity,
  request: Request,
  orgId: string
): Promise<Response> {
  if (!requireOrgAdmin(ctx, orgId))
    return failure('You are not an admin of this organization.', 403);

  let body: { forceMfa?: unknown };
  try {
    body = await request.json();
  } catch {
    return failure('Invalid request body.', 400);
  }
  if (typeof body.forceMfa !== 'boolean') return failure('forceMfa must be a boolean.', 400);
  const forceMfa = body.forceMfa;

  const headers = orgIdHeader(orgId);

  // Must know whether a custom policy already exists: AddCustomLoginPolicy
  // (POST) fails if one already exists, UpdateCustomLoginPolicy (PUT)
  // fails if one doesn't exist yet.
  const currentResult = await callZitadelAsService(
    env,
    '/management/v1/policies/login',
    'GET',
    undefined,
    headers
  );
  if (!currentResult.ok) return currentResult.response;
  const current = (currentResult.data as GetLoginPolicyResponse).policy ?? {};

  // Preserve every other field on the (possibly-default) policy we just
  // read -- only forceMfa is ever intentionally changed by this
  // endpoint. Deliberately NOT forwarding `isDefault`/`details` (not
  // valid request fields) or `idps` (a relation, not a plain field on
  // Add/UpdateCustomLoginPolicy's request body per its documented
  // shape).
  const policyPayload = {
    allowUsernamePassword: current.allowUsernamePassword ?? true,
    allowRegister: current.allowRegister ?? true,
    allowExternalIdp: current.allowExternalIdp ?? true,
    forceMfa,
    forceMfaLocalOnly: current.forceMfaLocalOnly ?? false,
    passwordlessType: current.passwordlessType ?? 'PASSWORDLESS_TYPE_ALLOWED',
    hidePasswordReset: current.hidePasswordReset ?? false,
    ignoreUnknownUsernames: current.ignoreUnknownUsernames ?? false,
    allowDomainDiscovery: current.allowDomainDiscovery ?? false,
    disableLoginWithEmail: current.disableLoginWithEmail ?? false,
    disableLoginWithPhone: current.disableLoginWithPhone ?? false
  };

  // Try UPDATE first, fall back to CREATE only if Zitadel says no custom
  // policy exists yet for this org.
  //
  // This replaces an earlier version that decided PUT-vs-POST by reading
  // GetLoginPolicy's `isDefault` flag -- confirmed WRONG by a real test
  // against a live org: that org already had a custom login policy, but
  // the isDefault-based check concluded it didn't and called
  // AddCustomLoginPolicy (POST) anyway, which Zitadel correctly rejected
  // with "Login Policy already exists (Org-Dgfb2)". Rather than guess
  // again at exactly where/how `isDefault` is actually represented in a
  // real response, this sidesteps the question entirely: attempt the
  // update, and only retry as a create if the failure message itself
  // says there's nothing to update. A real permission/auth failure on
  // the PUT is returned as-is, not silently retried as a POST.
  let writeResult = await callZitadelAsService(
    env,
    '/management/v1/policies/login',
    'PUT',
    policyPayload,
    headers
  );
  if (!writeResult.ok) {
    const message = await readFailureMessage(writeResult.response);
    const noCustomPolicyYet = /not found/i.test(message);
    if (noCustomPolicyYet) {
      writeResult = await callZitadelAsService(
        env,
        '/management/v1/policies/login',
        'POST',
        policyPayload,
        headers
      );
    }
  }
  if (!writeResult.ok) return writeResult.response;

  // Immediate effect for the direct-API enforcement gate (mfa-enforcement.ts)
  // too, not just the console's own reflection of the new value.
  invalidateOrgForceMfaCache(orgId);

  // Notification Center Phase 1, trigger 4.4. Confirmed in review:
  // broadcast to EVERY member of the org, not just org:admin -- this
  // changes what members are required to do to keep logging in, so
  // everyone should know, not just the admins who flipped it.
  const memberUserIds = await listOrgMemberUserIds(env, orgId);
  if (memberUserIds.length > 0) {
    const orgRow = await env.DB.prepare(`SELECT display_name FROM organizations WHERE id = ?`)
      .bind(orgId)
      .first<{ display_name: string }>();
    const orgName = orgRow?.display_name ?? 'Your organization';
    await notifyBestEffort(env, {
      type: 'org.security.mfa_enforced_changed',
      title: forceMfa ? `${orgName} now requires MFA` : `${orgName} no longer requires MFA`,
      body: forceMfa
        ? 'All members must set up multi-factor authentication to keep using this organization.'
        : 'Multi-factor authentication is no longer required for members of this organization.',
      actions: forceMfa
        ? [
            {
              id: 'setup-mfa',
              label: 'Set up MFA',
              type: 'redirect',
              style: 'primary',
              href: '/account/security'
            }
          ]
        : undefined,
      orgId,
      createdBy: ctx.sub,
      recipientUserIds: memberUserIds
    });
  }

  return json({ success: true, data: { forceMfa } });
}

/**
 * GET /api/orgs/:id/mfa-enforcement-status -- the REAL enforcement check.
 *
 * Background (confirmed in review, root-caused before writing this):
 * toggling forceMfa via handleUpdateOrgSecurity above writes Zitadel's
 * Login Policy, but that policy is ONLY evaluated during authentication
 * when the login request carries an `urn:zitadel:iam:org:id:{orgId}`
 * scope -- confirmed from zitadel.com/docs: "By default, the ZITADEL
 * Login uses the instance default settings. To trigger the specific
 * settings ... of an organization, you must provide the organization
 * scope." semaquery's OIDC login (user-manager.ts) never sends
 * this scope, so the toggle had ZERO effect on actual login -- not a
 * bug in the toggle itself, a structural mismatch between Zitadel's
 * per-org Login Policy mechanism (designed for one-org-per-domain B2B)
 * and SemaQuery's shared-login-domain, invitation-based multi-org model.
 *
 * Worse: even adding that scope wouldn't fix it for INVITED members --
 * a confirmed, still-open Zitadel bug (github.com/zitadel/zitadel/issues/11869)
 * means `urn:zitadel:iam:org:id` only authenticates users whose
 * RESOURCE OWNER matches that org, rejecting users who merely have a
 * grant in it -- which is exactly how every org member other than a
 * personal-org's own owner exists in SemaQuery's model
 * (handleAddOrgMember grants access via CreateAuthorization, it doesn't
 * change resource ownership). So passing the org scope isn't a viable
 * fix here either.
 *
 * The fix, matching how Slack/GitHub/Google Workspace handle the same
 * "one account, many workspaces, per-workspace MFA requirement"
 * situation: enforce at the APPLICATION layer, not the IdP's login step.
 * Login itself is unaffected (still uses whatever satisfies the
 * account's own/instance policy); this endpoint is what
 * semaquery calls when the active org is selected/switched, and
 * blocks access to THAT org's UI (not the whole app, not other orgs)
 * behind a "set up MFA to continue" wall if this returns
 * `required: true, satisfied: false`.
 *
 * SCOPE BOUNDARY, updated after a follow-up batch closed part of this
 * gap: the direct-API-bypass risk described here originally is now
 * closed for org membership data and the org audit log (see
 * auth/mfa-enforcement.ts's requireMfaCompliance, wired into
 * org-admin.ts's member-management handlers and org-audit-log.ts). It
 * is DELIBERATELY still open for org-security.ts's own endpoints (this
 * one included) -- an org:admin must always be able to reach their
 * org's Security settings, including to turn force-MFA back off, even
 * while personally non-compliant; gating that would risk a genuine
 * self-lockout, a worse failure mode than the gap it would close. It
 * also does not yet cover project/query/dashboard/agent-session
 * endpoints elsewhere in the app -- see mfa-enforcement.ts's own header
 * comment for the full current coverage list and the reasoning for each
 * exclusion, rather than duplicating it here.
 *
 * Member-gated (not admin-gated) -- every member needs their OWN status
 * checked, not just admins.
 */
export async function handleGetOrgMfaEnforcementStatus(
  env: Env,
  ctx: Identity,
  request: Request,
  orgId: string
): Promise<Response> {
  if (!requireOrgMember(ctx, orgId))
    return failure('You are not a member of this organization.', 403);

  const required = await getOrgForceMfa(env, orgId);
  if (!required) {
    // Fast path -- skip the second Zitadel call (the user's own MFA
    // factor list) entirely when the org doesn't require it at all,
    // which is the common case for every org until an admin turns this
    // on.
    return json({ success: true, data: { required: false, satisfied: true } });
  }

  const factorsResult = await fetchZitadelMe(
    env,
    request,
    '/auth/v1/users/me/auth_factors/_search',
    'POST',
    {}
  );
  if (!factorsResult.ok) return factorsResult.response;
  const factorsBody = factorsResult.data as { result?: Array<{ otp?: unknown; u2f?: unknown }> };
  const factors = factorsBody.result ?? [];
  // Either TOTP (otp) or a passkey (u2f, Zitadel's WebAuthn-based
  // "Passwordless" factor -- see self-service.ts's own note on the
  // Passwordless/Passkey naming) counts as MFA satisfied -- SemaQuery
  // doesn't currently distinguish which specific factor an org requires,
  // only whether ANY second factor is present, matching what the
  // Security page's toggle actually controls (Zitadel's `forceMfa`, not
  // `forceMfaLocalOnly` or a specific-factor-type flag).
  const satisfied = factors.some((factor) => factor.otp !== undefined || factor.u2f !== undefined);

  return json({ success: true, data: { required: true, satisfied } });
}
