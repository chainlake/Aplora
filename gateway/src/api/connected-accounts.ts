import { failure, json } from '../lib/http';
import { appBaseUrl } from '../lib/app-url';
import { callZitadelAsService } from './org-admin';
import { notifyBestEffort } from '../notifications/write';
import type { Env, Identity } from '../types';

/**
 * Connected Accounts, Phase 1 (Google only -- GitHub and enterprise SSO
 * deferred, per the review's scope confirmation). Lets an already-signed-in
 * user link/unlink an external IdP (Google) to their own Zitadel account
 * for future sign-in, without going through Zitadel's own hosted Login
 * UI at all -- the whole flow happens via API calls this gateway makes on
 * the user's behalf, with only a single browser redirect out to Google
 * and back.
 *
 * Flow (confirmed from zitadel.com/docs/guides/integrate/login-ui/external-login
 * today, not assumed -- this is Zitadel's own documented pattern for
 * handling external logins in a custom UI, which this app already is by
 * virtue of not using Zitadel's hosted Login UI for account management):
 *
 *   1. Console calls POST .../connected-accounts/google/start (this file's
 *      handleStartGoogleLink). Gateway calls Zitadel's StartIdentityProviderIntent
 *      (POST /v2/idp_intents) with successUrl/failureUrl pointing back at
 *      the product entry (APP_BASE_URL, app.example.com), gets back an
 *      authUrl (Google's own
 *      OAuth consent screen URL, pre-filled with the right client_id/
 *      redirect_uri -- the console never needs to know these itself).
 *   2. Console does a full top-level navigation (not a popup -- Google's
 *      own consent flow doesn't reliably work cross-window here) to that
 *      authUrl.
 *   3. User authenticates with Google. Google redirects to Zitadel's own
 *      callback (auth.example.com/idps/callback, not something this app
 *      handles at all). Zitadel then redirects the browser to whichever
 *      successUrl/failureUrl was given in step 1, appending intentId
 *      and token as query params -- and, IMPORTANTLY, a userId param
 *      TOO if this Google identity is already linked to an EXISTING
 *      Zitadel user (could be a different user than whoever is currently
 *      signed in on this browser -- the console's own callback page,
 *      not this file, is responsible for checking that and refusing to
 *      silently link someone else's already-claimed Google identity to
 *      the currently signed-in session).
 *   4. Console's callback page calls POST .../connected-accounts/complete
 *      (this file's handleCompleteGoogleLink) with the intentId/token.
 *      Gateway calls RetrieveIdentityProviderIntent (POST
 *      /v2/idp_intents/{intentId}) to get the actual Google profile
 *      info (sub, name), then AddIDPLink (POST /v2/users/{userId}/links)
 *      to attach it to the CALLER's OWN account (ctx.sub) -- never an
 *      arbitrary caller-supplied user id, same safety pattern as
 *      handleRequestPasskeyRegistrationLink in self-service.ts.
 *
 * All Zitadel calls here go through the service account
 * (callZitadelAsService), not the caller's own token -- these are v2
 * UserService endpoints, not the v1 Auth API's "me"-scoped self-service
 * surface, so it's not established that a normal user token is even
 * authorized to call them for their own user id. The already-elevated
 * service account is used instead, with every handler in this file
 * hard-coding ctx.sub as the target and never accepting a caller-supplied
 * user id, so this can't be used to link/unlink anyone but the caller's
 * own account regardless of which credential actually makes the Zitadel
 * call.
 */

export function googleLinkSuccessUrl(env: Env): string {
  return `${appBaseUrl(env)}/account/connected-accounts/callback?status=success`;
}

export function googleLinkFailureUrl(env: Env): string {
  return `${appBaseUrl(env)}/account/connected-accounts/callback?status=error`;
}

function requireGoogleIdpId(env: Env): string {
  if (!env.GOOGLE_IDP_ID) throw new Error('GOOGLE_IDP_ID is not configured.');
  return env.GOOGLE_IDP_ID;
}

export async function handleStartGoogleLink(env: Env, _ctx: Identity, _request: Request): Promise<Response> {
  let idpId: string;
  try {
    idpId = requireGoogleIdpId(env);
  } catch (error) {
    return failure(error instanceof Error ? error.message : 'Not configured.', 500);
  }

  const result = await callZitadelAsService(env, '/v2/idp_intents', 'POST', {
    idpId,
    urls: { successUrl: googleLinkSuccessUrl(env), failureUrl: googleLinkFailureUrl(env) }
  });
  if (!result.ok) return result.response;
  const body = result.data as { authUrl?: string };
  if (!body.authUrl) return failure('Zitadel did not return an authorization URL.', 502);
  return json({ success: true, data: { authUrl: body.authUrl } });
}

/**
 * rawInformation's exact shape is provider-specific and only loosely
 * documented (Zitadel's own guide shows Google's shape specifically --
 * a nested `User` object with `sub`/`name` -- but doesn't formally spec
 * it as a stable contract). Read defensively rather than assuming this
 * exact nesting holds for every response; if either field is missing,
 * fail with a clear message instead of sending garbage to AddIDPLink.
 */
interface RetrievedIdpInformation {
  idpInformation?: {
    idpId?: string;
    rawInformation?: {
      User?: {
        sub?: string;
        name?: string;
        email?: string;
      };
    };
  };
}

export async function handleCompleteGoogleLink(env: Env, ctx: Identity, request: Request): Promise<Response> {
  let body: { intentId?: unknown; token?: unknown };
  try {
    body = await request.json();
  } catch {
    return failure('Invalid request body.', 400);
  }
  const intentId = typeof body.intentId === 'string' ? body.intentId.trim() : '';
  const token = typeof body.token === 'string' ? body.token.trim() : '';
  if (!intentId || !token) return failure('intentId and token are required.', 400);

  const retrieveResult = await callZitadelAsService(env, `/v2/idp_intents/${encodeURIComponent(intentId)}`, 'POST', {
    idpIntentToken: token
  });
  if (!retrieveResult.ok) return retrieveResult.response;

  const retrieved = retrieveResult.data as RetrievedIdpInformation;
  const idpId = retrieved.idpInformation?.idpId;
  const externalUserId = retrieved.idpInformation?.rawInformation?.User?.sub;
  const displayName =
    retrieved.idpInformation?.rawInformation?.User?.name ??
    retrieved.idpInformation?.rawInformation?.User?.email ??
    'Google';
  if (!idpId || !externalUserId) {
    return failure('Zitadel did not return enough information to complete the link.', 502);
  }

  const linkResult = await callZitadelAsService(env, `/v2/users/${encodeURIComponent(ctx.sub)}/links`, 'POST', {
    idpLink: { idpId, userId: externalUserId, userName: displayName }
  });
  if (!linkResult.ok) return linkResult.response;

  // Notification Center Phase 2, trigger 4.9.
  await notifyBestEffort(env, {
    type: 'account.connected_account.linked',
    title: `${displayName} was connected to your account`,
    body: "If you didn't make this change, contact your organization admin immediately.",
    createdBy: ctx.sub,
    recipientUserIds: [ctx.sub]
  });

  return json({ success: true, data: { linked: true } });
}

export async function handleListConnectedAccounts(env: Env, ctx: Identity, _request: Request): Promise<Response> {
  const result = await callZitadelAsService(env, `/v2/users/${encodeURIComponent(ctx.sub)}/links/_search`, 'POST', {});
  if (!result.ok) return result.response;
  const body = result.data as { result?: Array<{ idpId?: string; userId?: string; userName?: string }> };
  const accounts = (body.result ?? []).map((entry) => ({
    idpId: entry.idpId,
    externalUserId: entry.userId,
    displayName: entry.userName
  }));
  return json({ success: true, data: { accounts } });
}

/**
 * UNVERIFIED PATH, flagged rather than silently assumed: confirmed the
 * deprecated v1 equivalent's exact shape from zitadel.com/docs today --
 * DELETE /management/v1/users/{user_id}/idps/{idp_id}/{linked_user_id}
 * (three path params: user, idp, external-user) -- but could not find a
 * v2 UserService.RemoveIDPLink reference page confirming the v2 path
 * itself, despite real attempts. Inferred by pattern consistency with
 * the OTHER v2 endpoints in this same resource family, which are
 * directly confirmed: ListIDPLinks is POST /v2/users/:userId/links/_search,
 * AddIDPLink is POST /v2/users/:userId/links -- both share the
 * /v2/users/:userId/links prefix, differing only in suffix. This DELETE
 * follows that same prefix, appending {idpId}/{linkedUserId} to identify
 * which specific link to remove, mirroring the v1 path's own structure.
 * MUST be confirmed against a real request before this is considered
 * done -- if it 404s, check the real path via zitadel.com/docs's
 * reference page for zitadel.user.v2.UserService.RemoveIDPLink directly
 * (a fetch of that exact page failed to resolve during development;
 * retry it) rather than guessing further.
 */
export async function handleRemoveConnectedAccount(
  env: Env,
  ctx: Identity,
  idpId: string,
  linkedUserId: string
): Promise<Response> {
  if (!idpId || !linkedUserId) return failure('Missing idpId or linkedUserId.', 400);
  const result = await callZitadelAsService(
    env,
    `/v2/users/${encodeURIComponent(ctx.sub)}/links/${encodeURIComponent(idpId)}/${encodeURIComponent(linkedUserId)}`,
    'DELETE'
  );
  if (!result.ok) return result.response;

  // Notification Center Phase 2, trigger 4.9.
  await notifyBestEffort(env, {
    type: 'account.connected_account.removed',
    title: 'A connected account was removed',
    body: "If you didn't make this change, contact your organization admin immediately.",
    createdBy: ctx.sub,
    recipientUserIds: [ctx.sub]
  });

  return json({ success: true, data: { removed: true } });
}
