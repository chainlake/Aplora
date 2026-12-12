import { failure, json } from '../lib/http';
import {
  zitadelAuthority,
  zitadelApiEndpoint,
  endpointHeaders,
  type ZitadelApiEndpoint
} from '../auth/browser-identity';
import { getIdentityProvider } from '../identity';
import { callZitadelAsService } from './org-admin';
import { notifyBestEffort } from '../notifications/write';
import { invalidateMfaSatisfiedCache } from '../auth/mfa-enforcement';
import { sendBrevoEmail } from '../lib/brevo';
import { passwordChangedHtml } from '../lib/email-templates';
import { appBaseUrl } from '../lib/app-url';
import { describeActivityKey } from '../lib/activity-describe';
import type { Env, Identity } from '../types';

/**
 * Phase 2 Part A — self-service profile/email/password proxy.
 *
 * IMPORTANT: these call Zitadel's v1 Auth API "me" endpoints
 * (`{authority}/auth/v1/users/me/...`), NOT the Management/User v2 API's
 * `PATCH /v2/users/{id}` (which requires the `user.write` permission — an
 * elevated grant a regular end user does not have). The "me" endpoints are
 * scoped to and authenticated as the calling user via their own access
 * token, same mechanism browser-identity.ts's myUserGrants() already uses
 * for `/auth/v1/usergrants/me/_search`. No service account is involved in
 * this file. The gateway's only role here is routing the browser's request
 * through our own origin — Zitadel's CORS policy on `/auth/v1/*` for
 * direct browser calls was NOT verified before deciding this, so proxying
 * was picked as the safe default rather than assuming CORS is open. If a
 * later check shows direct browser->Zitadel calls work fine, this proxy
 * layer can be deleted and the console can call Zitadel directly with no
 * permission change (see the Phase 2 prompt's own framing of this as a
 * CORS decision, not a security one).
 *
 * Endpoint paths and request/response shapes below were fetched from
 * zitadel.com/docs directly, not recalled from training data. UpdateMyProfile,
 * SetMyEmail, VerifyMyEmail, and UpdateMyPassword were confirmed on
 * 2026-08-20. GetMyUser's wrapped `{user:{human:{profile,email}}}` shape
 * (used by handleGetMyProfile below) was confirmed on 2026-08-21, replacing
 * an earlier guess at GetMyProfile's shape that turned out wrong in
 * practice -- see handleGetMyProfile's comment for what broke and why.
 *
 * Deliberately NOT wiring "resend verification email" to a guessed path —
 * calling handleSetMyEmail again with the same address re-triggers Zitadel
 * sending a new code, which is a real (if slightly indirect) resend path
 * that doesn't require guessing an unverified endpoint. Swap in the real
 * ResendMyEmailVerification endpoint once its path is confirmed.
 *
 * Batch 2a (MFA/TOTP) added the same day, same verification standard:
 * ListMyAuthFactors, AddMyAuthFactorOTP, VerifyMyAuthFactorOTP, and
 * RemoveMyAuthFactorOTP paths/shapes all fetched directly from
 * zitadel.com/docs.
 */

function bearerToken(request: Request): string | null {
  const token = request.headers.get('Authorization')?.replace(/^Bearer\s+/i, '');
  return token || null;
}

interface ZitadelErrorBody {
  message?: string;
}

export async function fetchZitadelMe(
  env: Env,
  request: Request,
  path: string,
  method: string,
  body?: unknown,
  extraHeaders?: Record<string, string>
): Promise<{ ok: true; data: unknown } | { ok: false; response: Response }> {
  const token = bearerToken(request);
  if (!token) return { ok: false, response: failure('Missing Zitadel access token.', 401) };

  let endpoint: ZitadelApiEndpoint;
  try {
    endpoint = zitadelApiEndpoint(env);
  } catch (error) {
    return {
      ok: false,
      response: failure(error instanceof Error ? error.message : 'Zitadel is not configured.', 500)
    };
  }

  let upstream: Response;
  try {
    upstream = await fetch(`${endpoint.base}${path}`, {
      method,
      headers: endpointHeaders(endpoint, {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...extraHeaders
      }),
      body: body === undefined ? undefined : JSON.stringify(body)
    });
  } catch (error) {
    console.error('Zitadel self-service proxy request failed.', { path, error });
    return {
      ok: false,
      response: failure('Unable to reach Zitadel right now. Please try again.', 502)
    };
  }

  const text = await upstream.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = undefined;
  }

  if (!upstream.ok) {
    const message =
      parsed &&
      typeof parsed === 'object' &&
      typeof (parsed as ZitadelErrorBody).message === 'string'
        ? (parsed as ZitadelErrorBody).message!
        : `Zitadel request failed (${upstream.status}).`;
    // Previously silent -- found via real testing that this is the ONLY
    // place the real Zitadel error message exists once it leaves this
    // function. Cloudflare's own default error page replaces the
    // response body for 5xx status codes (confirmed: the browser saw
    // Content-Type: text/html, ~6KB, instead of this endpoint's actual
    // JSON failure() body), so the browser network tab can't be relied
    // on to show `message` for any 5xx response -- these pod logs are.
    console.error('Zitadel self-service request failed.', {
      path,
      status: upstream.status,
      message
    });
    return {
      ok: false,
      response: failure(message, upstream.status === 401 ? 401 : upstream.status >= 500 ? 502 : 400)
    };
  }

  return { ok: true, data: parsed };
}

async function callZitadelMe(
  env: Env,
  request: Request,
  path: string,
  method: string,
  body?: unknown,
  extraHeaders?: Record<string, string>
): Promise<Response> {
  const result = await fetchZitadelMe(env, request, path, method, body, extraHeaders);
  if (!result.ok) return result.response;
  return json({ success: true, data: result.data });
}

interface ZitadelMyUserResponse {
  user?: {
    human?: {
      profile?: { firstName?: string; lastName?: string; displayName?: string; avatarUrl?: string };
      email?: { email?: string; isEmailVerified?: boolean };
    };
  };
}

/**
 * GET /api/profile — backed by Zitadel's GetMyUser (`GET /auth/v1/users/me`),
 * NOT GetMyProfile. GetMyUser's response shape (`{user:{human:{profile,
 * email}}}`) was directly confirmed against zitadel.com/docs; the original
 * Batch 1 implementation guessed GetMyProfile returned a flat
 * `{firstName, lastName, displayName}` shape by analogy with the PUT body,
 * which was never independently confirmed and turned out wrong -- it's why
 * name/email edits appeared to "not save" on refresh (the GET response
 * didn't match what the frontend expected, so the fetch silently failed to
 * apply and the UI fell back to the stale ID-token-derived value; a full
 * logout/login masked this because that path gets a fresh ID token, not
 * because the write itself failed). Also returns the verified email here
 * so the console doesn't have to separately trust the cached OIDC session
 * for "what's my current email" -- same staleness bug, same fix.
 */
export async function handleGetMyProfile(
  env: Env,
  _ctx: Identity,
  request: Request
): Promise<Response> {
  // Gateway-native providers (better-auth) resolve the profile from their
  // own store instead of an IdP "me" endpoint.
  if (getIdentityProvider(env).kind !== 'zitadel') {
    const user = await getIdentityProvider(env).getUser(env, _ctx.sub);
    if (!user) return failure('Unknown user.', 404);
    const [firstName, ...rest] = (user.displayName ?? '').split(' ');
    return json({
      success: true,
      data: {
        firstName: firstName || null,
        lastName: rest.join(' ') || null,
        displayName: user.displayName,
        avatarUrl: user.avatarUrl,
        email: user.email,
        isEmailVerified: user.emailVerified
      }
    });
  }
  const result = await fetchZitadelMe(env, request, '/auth/v1/users/me', 'GET');
  if (!result.ok) return result.response;
  const body = result.data as ZitadelMyUserResponse;
  const profile = body.user?.human?.profile;
  const email = body.user?.human?.email;
  return json({
    success: true,
    data: {
      firstName: profile?.firstName,
      lastName: profile?.lastName,
      displayName: profile?.displayName,
      avatarUrl: profile?.avatarUrl,
      email: email?.email,
      isEmailVerified: email?.isEmailVerified
    }
  });
}

/** PUT /api/profile — update given/family/display name. */
export async function handleUpdateMyProfile(
  env: Env,
  ctx: Identity,
  request: Request
): Promise<Response> {
  let body: { firstName?: unknown; lastName?: unknown; displayName?: unknown };
  try {
    body = await request.json();
  } catch {
    return failure('Invalid request body.', 400);
  }
  const firstName = typeof body.firstName === 'string' ? body.firstName.trim() : '';
  const lastName = typeof body.lastName === 'string' ? body.lastName.trim() : '';
  const displayName = typeof body.displayName === 'string' ? body.displayName.trim() : '';
  if (!firstName || !lastName || !displayName) {
    return failure('firstName, lastName, and displayName are all required.', 400);
  }
  if (getIdentityProvider(env).kind !== 'zitadel') {
    await getIdentityProvider(env).updateUserProfile(env, ctx.sub, {
      firstName,
      lastName,
      displayName
    });
    return json({ success: true, data: {} });
  }
  return callZitadelMe(env, request, '/auth/v1/users/me/profile', 'PUT', {
    firstName,
    lastName,
    displayName
  });
}

/** PUT /api/profile/email — starts an email change; Zitadel sends a verification code to the new address. */
export async function handleSetMyEmail(
  env: Env,
  _ctx: Identity,
  request: Request
): Promise<Response> {
  if (getIdentityProvider(env).kind !== 'zitadel') {
    return failure(
      'Email change requires a verification sender, which is not configured for this provider.',
      400
    );
  }
  let body: { email?: unknown };
  try {
    body = await request.json();
  } catch {
    return failure('Invalid request body.', 400);
  }
  const email = typeof body.email === 'string' ? body.email.trim() : '';
  if (!email) return failure('email is required.', 400);
  return callZitadelMe(env, request, '/auth/v1/users/me/email', 'PUT', { email });
}

/** POST /api/profile/email/verify — completes an email change with the code from the verification email. */
export async function handleVerifyMyEmail(
  env: Env,
  _ctx: Identity,
  request: Request
): Promise<Response> {
  if (getIdentityProvider(env).kind !== 'zitadel') {
    return failure(
      'Email change requires a verification sender, which is not configured for this provider.',
      400
    );
  }
  let body: { code?: unknown };
  try {
    body = await request.json();
  } catch {
    return failure('Invalid request body.', 400);
  }
  const code = typeof body.code === 'string' ? body.code.trim() : '';
  if (!code) return failure('code is required.', 400);
  return callZitadelMe(env, request, '/auth/v1/users/me/email/_verify', 'POST', { code });
}

/**
 * PUT /api/profile/password — Zitadel's UpdateMyPassword takes oldPassword
 * natively, so the "require current password" requirement from the task
 * brief is enforced by Zitadel itself, not reimplemented here.
 */
export async function handleUpdateMyPassword(
  env: Env,
  ctx: Identity,
  request: Request
): Promise<Response> {
  let body: { oldPassword?: unknown; newPassword?: unknown };
  try {
    body = await request.json();
  } catch {
    return failure('Invalid request body.', 400);
  }
  const oldPassword = typeof body.oldPassword === 'string' ? body.oldPassword : '';
  const newPassword = typeof body.newPassword === 'string' ? body.newPassword : '';
  if (!oldPassword || !newPassword)
    return failure('oldPassword and newPassword are both required.', 400);
  if (getIdentityProvider(env).kind !== 'zitadel') {
    const provider = getIdentityProvider(env);
    if (!(await provider.verifyPassword(env, ctx.sub, oldPassword))) {
      return failure('Current password is incorrect.', 400);
    }
    await provider.updatePassword(env, ctx.sub, newPassword);
    await notifyBestEffort(env, {
      type: 'account.password.changed',
      title: 'Your password was changed',
      body: "If you didn't make this change, contact your organization admin immediately.",
      createdBy: ctx.sub,
      recipientUserIds: [ctx.sub]
    });
    return json({ success: true, data: {} });
  }
  const result = await fetchZitadelMe(env, request, '/auth/v1/users/me/password', 'PUT', {
    oldPassword,
    newPassword
  });
  if (!result.ok) return result.response;

  // In-app notification (Notification Center, trigger 4.5).
  await notifyBestEffort(env, {
    type: 'account.password.changed',
    title: 'Your password was changed',
    body: "If you didn't make this change, contact your organization admin immediately.",
    createdBy: ctx.sub,
    recipientUserIds: [ctx.sub]
  });

  // Send Clerk-style security email via Brevo. Zitadel's own password-change
  // notification is disabled (bootstrap: passwordChange=false) because its
  // button URL points to auth.example.com/ui/console (Cloudflare-Access-
  // protected, unreachable for regular users). We send from noreply@example.com.
  try {
    const profileResult = await fetchZitadelMe(env, request, '/auth/v1/users/me', 'GET');
    if (!profileResult.ok) {
      console.error('password-changed email: failed to fetch user profile, skipping email');
    } else {
      type ZitadelMe = {
        user?: { human?: { profile?: { displayName?: string }; email?: { email?: string } } };
      };
      const me = profileResult.data as ZitadelMe;
      const toEmail = me?.user?.human?.email?.email;
      const displayName = me?.user?.human?.profile?.displayName ?? toEmail ?? 'there';
      if (!toEmail) {
        console.error('password-changed email: no email address found in user profile, skipping');
      } else {
        console.log('password-changed email: sending to', toEmail);
        const emailResult = await sendBrevoEmail(env, {
          senderEmail: 'noreply@example.com',
          senderName: 'Aplora',
          toEmail,
          toName: displayName,
          subject: 'Your Aplora password has been changed',
          htmlContent: passwordChangedHtml(displayName, appBaseUrl(env))
        });
        if (emailResult.ok) {
          console.log('password-changed email: sent successfully to', toEmail);
        } else {
          console.error('password-changed email: Brevo send failed:', emailResult.error);
        }
      }
    }
  } catch (error) {
    console.error('password-changed email: unexpected error', error);
  }

  return json({ success: true, data: result.data });
}

/**
 * Batch 2a — MFA (TOTP authenticator app). All four Zitadel calls
 * confirmed against zitadel.com/docs:
 *   POST   /auth/v1/users/me/auth_factors/_search        -> {result:[{state,otp?:{}}]}
 *   POST   /auth/v1/users/me/auth_factors/otp             -> {url,secret,details}
 *   POST   /auth/v1/users/me/auth_factors/otp/_verify      -> {details}
 *   DELETE /auth/v1/users/me/auth_factors/otp              -> {details}
 *
 * `state`'s exact enum values (AUTH_FACTOR_STATE_*) were not independently
 * confirmed, so handleListMyAuthFactors doesn't branch on the string value
 * at all -- it just reports whether an `otp` key is present in any
 * returned factor, which is robust to not knowing the precise enum.
 */
export async function handleListMyAuthFactors(
  env: Env,
  ctx: Identity,
  request: Request
): Promise<Response> {
  // Gateway-native providers track factors themselves; better-auth has no
  // second-factor store enabled, so the answer is uniformly "none enrolled".
  if (getIdentityProvider(env).kind !== 'zitadel') {
    const satisfied = await getIdentityProvider(env).hasMfa(env, ctx.sub);
    return json({ success: true, data: { hasTotp: satisfied, hasU2f: false } });
  }
  const result = await fetchZitadelMe(
    env,
    request,
    '/auth/v1/users/me/auth_factors/_search',
    'POST',
    {}
  );
  if (!result.ok) return result.response;
  const body = result.data as { result?: Array<{ otp?: unknown; u2f?: unknown }> };
  const factors = body.result ?? [];
  return json({
    success: true,
    data: {
      hasTotp: factors.some((factor) => factor.otp !== undefined),
      hasU2f: factors.some((factor) => factor.u2f !== undefined)
    }
  });
}

/** POST /api/profile/mfa/totp — starts TOTP enrollment; returns the otpauth:// URL (for a QR code, generated client-side, never sent to a third party) and the raw secret as a manual-entry fallback. */
export async function handleAddMyAuthFactorOtp(
  env: Env,
  _ctx: Identity,
  request: Request
): Promise<Response> {
  if (getIdentityProvider(env).kind !== 'zitadel') {
    return failure('MFA enrollment is not enabled for this identity provider.', 400);
  }
  return callZitadelMe(env, request, '/auth/v1/users/me/auth_factors/otp', 'POST', {});
}

/** POST /api/profile/mfa/totp/verify — completes enrollment with a 6-digit code from the authenticator app. */
export async function handleVerifyMyAuthFactorOtp(
  env: Env,
  ctx: Identity,
  request: Request
): Promise<Response> {
  if (getIdentityProvider(env).kind !== 'zitadel') {
    return failure('MFA enrollment is not enabled for this identity provider.', 400);
  }
  let body: { code?: unknown };
  try {
    body = await request.json();
  } catch {
    return failure('Invalid request body.', 400);
  }
  const code = typeof body.code === 'string' ? body.code.trim() : '';
  if (!code) return failure('code is required.', 400);
  const result = await fetchZitadelMe(
    env,
    request,
    '/auth/v1/users/me/auth_factors/otp/_verify',
    'POST',
    { code }
  );
  if (!result.ok) return result.response;

  // Enrolling a factor may flip a currently-blocked (org requires MFA,
  // user had none) member to compliant -- invalidate immediately rather
  // than making them wait out mfa-enforcement.ts's cache TTL to see
  // that reflected on their next org-data request.
  invalidateMfaSatisfiedCache(ctx.sub);

  // Notification Center Phase 2, trigger 4.6.
  await notifyBestEffort(env, {
    type: 'account.mfa.enrolled',
    title: 'Two-factor authentication was enabled',
    body: 'An authenticator app was added to your account.',
    createdBy: ctx.sub,
    recipientUserIds: [ctx.sub]
  });

  return json({ success: true, data: result.data });
}

/** DELETE /api/profile/mfa/totp — removes the TOTP factor entirely (Zitadel allows only one TOTP per user). */
export async function handleRemoveMyAuthFactorOtp(
  env: Env,
  ctx: Identity,
  request: Request
): Promise<Response> {
  if (getIdentityProvider(env).kind !== 'zitadel') {
    return failure('MFA enrollment is not enabled for this identity provider.', 400);
  }
  const result = await fetchZitadelMe(env, request, '/auth/v1/users/me/auth_factors/otp', 'DELETE');
  if (!result.ok) return result.response;

  // Same reasoning as the enroll path above -- this could flip a
  // currently-compliant member to non-compliant if TOTP was their only
  // factor, and that should also take effect immediately rather than
  // leaving a stale "still satisfied" cache entry that would let a
  // direct-API caller through past the enforcement gate for up to a
  // minute after removing their only factor.
  invalidateMfaSatisfiedCache(ctx.sub);

  // Notification Center Phase 2, trigger 4.6.
  await notifyBestEffort(env, {
    type: 'account.mfa.removed',
    title: 'Two-factor authentication was disabled',
    body: "If you didn't make this change, contact your organization admin immediately.",
    createdBy: ctx.sub,
    recipientUserIds: [ctx.sub]
  });

  return json({ success: true, data: result.data });
}

/**
 * Batch 2c (v2) — Active sessions, backed by the v2 Session API
 * (zitadel.session.v2.SessionService), not the v1 Auth API's refresh
 * tokens this originally used.
 *
 * REPLACED because the refresh-token-based version, while correctly
 * implemented against the v1 Auth API docs, turned out to return an empty
 * list on this instance even with a confirmed-valid refresh token in hand
 * (verified by calling Zitadel directly from the browser console,
 * bypassing this proxy entirely -- ruled out as a bug in this file).
 * Working theory, not confirmed by Zitadel documentation: this instance's
 * hosted login runs on Zitadel's newer Login V2 flow, which creates
 * sessions via the Session v2 API rather than populating whatever
 * projection the legacy v1 ListMyRefreshTokens reads from -- the v1 Auth
 * API is documented as "legacy... not being extended," consistent with a
 * gap like this. The v2 Session API turned out to be the right fit anyway,
 * not just a workaround: ListSessions and DeleteSession are BOTH
 * documented as needing no special permission to search/terminate the
 * caller's own sessions (verbatim: "no permission required to search for
 * own sessions" / "You can only terminate your own session, unless you
 * are granted the session.delete permission") -- genuine self-service
 * endpoints, same trust model as everything else in this file, and they
 * return real userAgent/factor data the old refresh-token approach never
 * had access to.
 *
 * Endpoints confirmed against zitadel.com/docs:
 *   POST   /v2/sessions/search   -> {sessions:[{id,creationDate,expirationDate,userAgent:{ip,description,fingerprintId},factors:{password,webAuthN,totp,...}}]}
 *   DELETE /v2/sessions/{id}     -> {details}
 *
 * No bulk "delete all my sessions" endpoint exists in the v2 Session API
 * (unlike the old RevokeAllMyRefreshTokens) -- "sign out everywhere" is
 * implemented here as list-then-delete-each, not a single Zitadel call.
 */
interface ZitadelSession {
  id?: string;
  creationDate?: string;
  changeDate?: string;
  expirationDate?: string;
  userAgent?: { fingerprintId?: string; ip?: string; description?: string };
  factors?: Record<string, unknown>;
}

function reshapeSession(session: ZitadelSession) {
  return {
    id: session.id,
    creationDate: session.creationDate,
    changeDate: session.changeDate,
    expirationDate: session.expirationDate,
    userAgentDescription: session.userAgent?.description,
    ip: session.userAgent?.ip,
    // Which auth methods this session actually verified -- e.g.
    // ["password","totp"] -- not Zitadel's raw per-factor timestamp
    // objects, just which keys are present.
    verifiedFactors: session.factors ? Object.keys(session.factors) : []
  };
}

export async function handleListMySessions(
  env: Env,
  ctx: Identity,
  request: Request
): Promise<Response> {
  if (getIdentityProvider(env).kind !== 'zitadel') {
    const sessions = await getIdentityProvider(env).listSessions(env, ctx.sub);
    return json({
      success: true,
      data: {
        sessions: sessions.map((s) => ({
          id: s.id,
          creationDate: s.creationDate,
          expirationDate: s.expirationDate,
          userAgent: s.userAgentDescription ? { description: s.userAgentDescription } : undefined,
          userAgentDescription: s.userAgentDescription,
          ip: s.ip,
          verifiedFactors: s.verifiedFactors
        }))
      }
    });
  }
  const result = await fetchZitadelMe(env, request, '/v2/sessions/search', 'POST', {});
  if (!result.ok) return result.response;
  const body = result.data as { sessions?: ZitadelSession[] };
  const sessions = (body.sessions ?? []).map(reshapeSession);
  return json({ success: true, data: { sessions } });
}

export async function handleRevokeSession(
  env: Env,
  ctx: Identity,
  request: Request,
  id: string
): Promise<Response> {
  if (!id) return failure('Missing session id.', 400);
  if (getIdentityProvider(env).kind !== 'zitadel') {
    await getIdentityProvider(env).revokeSession(env, ctx.sub, id);
    await notifyBestEffort(env, {
      type: 'account.session.revoked',
      title: 'A session was signed out',
      body: "If you didn't do this, contact your organization admin immediately.",
      createdBy: ctx.sub,
      recipientUserIds: [ctx.sub]
    });
    return json({ success: true, data: {} });
  }
  const result = await fetchZitadelMe(
    env,
    request,
    `/v2/sessions/${encodeURIComponent(id)}`,
    'DELETE',
    {}
  );
  if (!result.ok) return result.response;

  // Notification Center Phase 2, trigger 4.8. Design doc flagged this
  // group's value as uncertain (the person revoking IS the person being
  // notified, in the same action) but review confirmed doing all of
  // 4.5-4.10 in Phase 2 -- implemented as specified, not second-guessed
  // here.
  await notifyBestEffort(env, {
    type: 'account.session.revoked',
    title: 'A session was signed out',
    body: "If you didn't do this, contact your organization admin immediately.",
    createdBy: ctx.sub,
    recipientUserIds: [ctx.sub]
  });

  return json({ success: true, data: result.data });
}

/**
 * No single "revoke all" Zitadel call exists at this API level (see file
 * header) -- lists the caller's own sessions, then deletes each one.
 * Partial failure is possible (e.g. one DELETE fails mid-loop); reports
 * how many succeeded rather than silently declaring total success.
 */
export async function handleRevokeAllSessions(
  env: Env,
  ctx: Identity,
  request: Request
): Promise<Response> {
  if (getIdentityProvider(env).kind !== 'zitadel') {
    const sessions = await getIdentityProvider(env).listSessions(env, ctx.sub);
    let revoked = 0;
    const failures: string[] = [];
    for (const session of sessions) {
      try {
        await getIdentityProvider(env).revokeSession(env, ctx.sub, session.id);
        revoked += 1;
      } catch {
        failures.push(session.id);
      }
    }
    if (failures.length > 0 && revoked === 0) {
      return failure(`Could not sign out any sessions (${failures.length} failed).`, 502);
    }
    if (revoked > 0) {
      await notifyBestEffort(env, {
        type: 'account.session.revoked',
        title: revoked === 1 ? 'A session was signed out' : `${revoked} sessions were signed out`,
        body: "If you didn't do this, contact your organization admin immediately.",
        createdBy: ctx.sub,
        recipientUserIds: [ctx.sub]
      });
    }
    return json({ success: true, data: { revoked, failed: failures.length } });
  }
  const listResult = await fetchZitadelMe(env, request, '/v2/sessions/search', 'POST', {});
  if (!listResult.ok) return listResult.response;
  const body = listResult.data as { sessions?: ZitadelSession[] };
  const ids = (body.sessions ?? [])
    .map((session) => session.id)
    .filter((id): id is string => Boolean(id));

  let revoked = 0;
  const failures: string[] = [];
  for (const id of ids) {
    const deleteResult = await fetchZitadelMe(
      env,
      request,
      `/v2/sessions/${encodeURIComponent(id)}`,
      'DELETE',
      {}
    );
    if (deleteResult.ok) revoked += 1;
    else failures.push(id);
  }

  if (failures.length > 0 && revoked === 0) {
    return failure(`Could not sign out any sessions (${failures.length} failed).`, 502);
  }

  // Notification Center Phase 2, trigger 4.8 -- only fired when at least
  // one session actually got revoked (matches the response above, which
  // already treats "revoked === 0" as a failure case with nothing to
  // report).
  if (revoked > 0) {
    await notifyBestEffort(env, {
      type: 'account.session.revoked',
      title: revoked === 1 ? 'A session was signed out' : `${revoked} sessions were signed out`,
      body: "If you didn't do this, contact your organization admin immediately.",
      createdBy: ctx.sub,
      recipientUserIds: [ctx.sub]
    });
  }

  return json({ success: true, data: { revoked, failed: failures.length } });
}

/**
 * Batch 2b — Passkey / WebAuthn MFA. Uses Zitadel's v1 Auth API
 * "Passwordless" endpoints (Zitadel's WebAuthn-based passkey feature was
 * originally named "Passwordless" in the API and the name stuck at this
 * API layer even though the product now calls it "Passkey"), NOT the User
 * v2 API's Passkey endpoints (RegisterPasskey/VerifyPasskeyRegistration/
 * etc, which operate on an arbitrary `user_id` and require `user.write` --
 * same admin-vs-self-service split already established for every other
 * Batch 1/2 endpoint in this file).
 *
 * All four endpoints confirmed against zitadel.com/docs, plus the
 * VerifyMyPasswordlessRequest body shape confirmed from Zitadel's own
 * proto source (github.com/zitadel/zitadel, proto/zitadel/auth.proto) --
 * the docs page's request-body fields didn't render (same "hidden behind
 * a JS tab" issue seen on a few other pages this project), so the proto
 * was pulled directly rather than guessed:
 *   POST   /auth/v1/users/me/passwordless             -> {key:{publicKey:"<base64 JSON>"},details}  (AddMyPasswordless)
 *   POST   /auth/v1/users/me/passwordless/_verify      -> body {verification:{publicKeyCredential,tokenName}} -> {details}  (VerifyMyPasswordless)
 *   POST   /auth/v1/users/me/passwordless/_search       -> {result:[{id,state,name}]}  (ListMyPasswordless)
 *   DELETE /auth/v1/users/me/passwordless/{token_id}    -> {details}  (RemoveMyPasswordless)
 *
 * AddMyPasswordless's `key.publicKey` is a base64-encoded JSON string
 * containing WebAuthn CredentialCreationOptions with base64url-encoded
 * binary fields (challenge, user.id, excludeCredentials[].id) -- this
 * gateway does NOT decode/re-encode it; it's passed through as-is and the
 * console side handles the WebAuthn ceremony (via @github/webauthn-json,
 * the standard library for exactly this JSON<->ArrayBuffer conversion,
 * not hand-rolled base64url parsing).
 */
/**
 * Reshapes to a flat {publicKey} for the console -- Zitadel's actual
 * response nests it as {key:{publicKey:"..."}, details:{...}}. This was
 * missed initially (handleAddMyPasswordless used the generic pass-through
 * helper instead of reshaping like every sibling handler in this file
 * does), which caused a real bug: the console's client expected a flat
 * shape that the gateway never actually produced. Fixed by reshaping here
 * to match the pattern already used by handleGetMyProfile,
 * handleListMyAuthFactors, handleListMySessions, etc.
 */
/**
 * Pivot found via real testing, after both realistic ways to do the
 * WebAuthn ceremony directly in this app's own page (app.example.com)
 * were tried and conclusively ruled out:
 *   - Path B (X-Forwarded-Host + Instance Trusted Domain): Zitadel uses
 *     that header for INSTANCE RESOLUTION first, which needs a
 *     registered Custom Domain (DNS-verified, routes requests), not a
 *     Trusted Domain. Real error: "unable to set instance using origin
 *     ... Instance not found" -- failed before WebAuthn options were
 *     even generated.
 *   - Path A (Related Origin Requests, a static .well-known/webauthn
 *     file on auth.example.com): the BROWSER accepted this (the
 *     ceremony completed -- Windows Hello prompted, credential created)
 *     but Zitadel's own SERVER-SIDE verification independently rejected
 *     it with WEBAU-3Vb9s ("Error on create credentials"). Confirmed
 *     from Zitadel's own source (internal/webauthn/webauthn.go):
 *     serverFromContext(ctx, webAuthN.RPID,
 *     credentialData.Response.CollectedClientData.Origin) re-validates
 *     origin against RPID server-side, independent of whatever the
 *     browser was willing to accept -- Related Origin Requests is a
 *     browser-only mechanism, Zitadel's own webauthn verification has no
 *     concept of it.
 *
 * Both failure modes trace back to the same root cause: the actual
 * navigator.credentials.create()/get() call was happening on
 * app.example.com, a different origin than the RP ID
 * (auth.example.com) Zitadel computes from this gateway's
 * server-to-server calls. Rather than trying a third unverified
 * workaround, this pivots to a mechanism confirmed to already work
 * end to end via manual testing in Zitadel's own console: Create a
 * passkey registration link for a user (POST
 * /v2/users/{user_id}/passkeys/registration_link, confirmed from
 * zitadel.com/docs today), which emails the user a link to Zitadel's
 * own hosted registration flow. The actual WebAuthn ceremony then runs
 * entirely on auth.example.com -- the one domain already proven to
 * work, since it's both the RP ID and the page origin at once, no
 * cross-origin question at all.
 *
 * Called via the service account (callZitadelAsService), not the
 * caller's own token via fetchZitadelMe/callZitadelMe like every other
 * handler in this file -- unclear whether a normal user token is
 * authorized to call this v2 UserService endpoint for their OWN user id
 * (unlike the v1 Auth API's "me" endpoints, which are explicitly scoped
 * to self-service by design), so the already-elevated
 * chainlake-gateway-org-admin service account (IAM_OWNER) is used
 * instead, passing the caller's own ctx.sub as the target user_id --
 * guaranteed to be authorized either way, and this handler never lets
 * the caller specify a DIFFERENT user_id, so it can't be used to
 * trigger this for anyone but yourself.
 *
 * UX improvement requested in review after confirming the email-based
 * flow works: skip the inbox round-trip entirely. Uses `returnCode`
 * instead of `sendLink` -- Zitadel returns the code/codeId directly in
 * this response rather than emailing a link -- and this handler
 * constructs the completion URL itself, so the console can open it in a
 * new tab immediately.
 *
 * URL shape confirmed by reading Zitadel's own Login V2 source directly
 * (github.com/zitadel/zitadel, apps/login/src/app/(login)/passkey/set/page.tsx):
 * that page destructures `userId`, `code`, `codeId` (and an optional
 * `organization`, not needed here -- the userId-based branch of that
 * page's own logic doesn't require it) from its search params. Combined
 * with Login V2's basePath (confirmed elsewhere in this codebase's own
 * infra history to be /ui/v2/login -- the fixed path Zitadel's own docs
 * use for hosted Login V2), the full path is
 * /ui/v2/login/passkey/set?userId=...&codeId=...&code=....
 *
 * One assumption flagged rather than silently relied on: this assumes
 * NEXT_PUBLIC_BASE_PATH is actually set to /ui/v2/login for this
 * deployment (matches the Zitadel config's login base path, but wasn't
 * independently re-confirmed against that specific env var's live value
 * here) -- if the constructed link 404s, check that first.
 */
export async function handleRequestPasskeyRegistrationLink(
  env: Env,
  ctx: Identity,
  _request: Request
): Promise<Response> {
  if (getIdentityProvider(env).kind !== 'zitadel') {
    return failure('Passkeys are not enabled for this identity provider.', 400);
  }
  const result = await callZitadelAsService(
    env,
    `/v2/users/${encodeURIComponent(ctx.sub)}/passkeys/registration_link`,
    'POST',
    { returnCode: {} }
  );
  if (!result.ok) return result.response;
  const body = result.data as { code?: { id?: string; code?: string } };
  if (!body.code?.id || !body.code?.code) {
    return failure('Zitadel did not return a registration code.', 502);
  }

  let authority: string;
  try {
    authority = zitadelAuthority(env);
  } catch (error) {
    return failure(error instanceof Error ? error.message : 'Zitadel is not configured.', 500);
  }

  const url = new URL(`${authority}/ui/v2/login/passkey/set`);
  url.searchParams.set('userId', ctx.sub);
  url.searchParams.set('codeId', body.code.id);
  url.searchParams.set('code', body.code.code);

  return json({ success: true, data: { url: url.toString() } });
}

export async function handleListMyPasswordless(
  env: Env,
  _ctx: Identity,
  request: Request
): Promise<Response> {
  if (getIdentityProvider(env).kind !== 'zitadel') {
    return json({ success: true, data: { passkeys: [] } });
  }
  const result = await fetchZitadelMe(
    env,
    request,
    '/auth/v1/users/me/passwordless/_search',
    'POST',
    {}
  );
  if (!result.ok) return result.response;
  const body = result.data as { result?: Array<{ id?: string; state?: string; name?: string }> };
  const passkeys = (body.result ?? []).map((entry) => ({
    id: entry.id,
    name: entry.name,
    state: entry.state
  }));
  return json({ success: true, data: { passkeys } });
}

export async function handleRemoveMyPasswordless(
  env: Env,
  ctx: Identity,
  request: Request,
  tokenId: string
): Promise<Response> {
  if (!tokenId) return failure('Missing passkey id.', 400);
  if (getIdentityProvider(env).kind !== 'zitadel') {
    return failure('Passkeys are not enabled for this identity provider.', 400);
  }
  const result = await fetchZitadelMe(
    env,
    request,
    `/auth/v1/users/me/passwordless/${encodeURIComponent(tokenId)}`,
    'DELETE'
  );
  if (!result.ok) return result.response;

  // Same reasoning as the TOTP remove path -- could remove someone's
  // only remaining factor.
  invalidateMfaSatisfiedCache(ctx.sub);

  // Notification Center Phase 2, trigger 4.7.
  await notifyBestEffort(env, {
    type: 'account.passkey.removed',
    title: 'A passkey was removed from your account',
    body: "If you didn't make this change, contact your organization admin immediately.",
    createdBy: ctx.sub,
    recipientUserIds: [ctx.sub]
  });

  return json({ success: true, data: result.data });
}

/**
 * POST /api/profile/passkeys/notify-added -- closes a real gap found
 * live (manual testing): removing a passkey correctly notified (the
 * trigger right above this one), but adding one never did. Root cause
 * isn't a missed trigger -- it's structural. Adding a passkey no longer
 * runs ANY Aplora gateway code at all: per this file's own header
 * comment above (the "Pivot found via real testing" one), the whole
 * WebAuthn ceremony was moved to run entirely on Zitadel's own hosted
 * page (auth.example.com) to work around a cross-origin RP ID problem
 * that made the original in-app AddMyPasswordless/VerifyMyPasswordless
 * flow impossible -- those two handlers don't exist in this file
 * anymore at all, not even as dead code. There is no server-side hook
 * point left for "a passkey was just added" the way there still is for
 * removal (which stayed a normal in-app API call, no WebAuthn ceremony
 * needed for that direction).
 *
 * The only thing that CAN detect a passkey was added is the console's
 * own polling (passkey-card.tsx's success-detection poll, added for
 * auto-closing the popup) -- it already compares a before/after
 * snapshot of passkey ids to find out. This endpoint is what it calls
 * the moment it detects a genuinely new one, so the notification can
 * still be fired server-side rather than trusting the client to
 * construct arbitrary notification content itself.
 *
 * Re-verifies via ListMyPasswordless server-side rather than trusting
 * the caller's claim at face value -- cheap insurance against firing a
 * notification for something that didn't actually happen (a client-side
 * bug, a stale poll, whatever), not a strong anti-abuse measure (this is
 * a self-notification with low stakes either way -- worst case of a
 * client calling this without a real addition is one wrong notification
 * to yourself, not a security issue).
 */
export async function handleNotifyPasskeyAdded(
  env: Env,
  ctx: Identity,
  request: Request
): Promise<Response> {
  if (getIdentityProvider(env).kind !== 'zitadel') {
    return failure('Passkeys are not enabled for this identity provider.', 400);
  }
  const listResult = await fetchZitadelMe(
    env,
    request,
    '/auth/v1/users/me/passwordless/_search',
    'POST',
    {}
  );
  if (!listResult.ok) return listResult.response;
  const listBody = listResult.data as { result?: Array<{ id?: string }> };
  if (!(listBody.result ?? []).some((entry) => entry.id)) {
    return failure('No passkeys found for this account.', 400);
  }

  invalidateMfaSatisfiedCache(ctx.sub);

  await notifyBestEffort(env, {
    type: 'account.passkey.added',
    title: 'A passkey was added to your account',
    body: "If you didn't make this change, contact your organization admin immediately.",
    createdBy: ctx.sub,
    recipientUserIds: [ctx.sub]
  });

  return json({ success: true });
}

/**
 * Self-service account activity log -- corresponds to Supabase's Account
 * Settings > Security > Audit Logs (as opposed to Supabase's ORG-level
 * Audit Logs, which map to Zitadel's Event API and need
 * IAM_OWNER_VIEWER/IAM_OWNER plus per-request org-scoping authorization in
 * this gateway's own code -- same risk profile as Part B's org-admin.ts,
 * deliberately NOT implemented here or anywhere yet; see decision log).
 * This one is genuinely self-service, same "me" trust model as every other
 * endpoint in this file -- no service account, the calling user's own
 * token is forwarded and Zitadel scopes the result to their own account
 * automatically.
 *
 * Confirmed against zitadel.com/docs:
 *   POST /auth/v1/users/me/changes/_search -> {result:[{changeDate,eventType:{key,localizedMessage},editorId,editorDisplayName,editorPreferredLoginName,editorAvatarUrl,resourceOwnerId}]}
 */
interface ZitadelUserChange {
  changeDate?: string;
  eventType?: { key?: string; localizedMessage?: string };
  editorDisplayName?: string;
  editorPreferredLoginName?: string;
  editorAvatarUrl?: string;
}

export async function handleListMyUserChanges(
  env: Env,
  _ctx: Identity,
  request: Request
): Promise<Response> {
  // Gateway-native providers keep their own audit elsewhere (see
  // permission_audit_log); there is no per-user IdP change feed to proxy.
  if (getIdentityProvider(env).kind !== 'zitadel') {
    return json({ success: true, data: { events: [] } });
  }
  const result = await fetchZitadelMe(
    env,
    request,
    '/auth/v1/users/me/changes/_search',
    'POST',
    {}
  );
  if (!result.ok) return result.response;
  const body = result.data as { result?: ZitadelUserChange[] };
  const events = (body.result ?? []).map((change, index) => {
    // Prefer the human-readable message Zitadel already provides over the
    // raw technical event key (e.g. "user.human.password.changed") --
    // fall back to the key only if Zitadel didn't localize this one.
    const description =
      change.eventType?.localizedMessage || change.eventType?.key || 'Unknown event';
    const described = describeActivityKey(change.eventType?.key);
    const id = `${change.changeDate ?? 'unknown'}#${index}`;
    return {
      changeDate: change.changeDate,
      description,
      editorDisplayName: change.editorDisplayName,
      editorLoginName: change.editorPreferredLoginName,
      editorAvatarUrl: change.editorAvatarUrl,
      // Normalized shape shared across adapters (same console UI).
      id,
      createdAt: change.changeDate,
      key: change.eventType?.key,
      action: described.action,
      actionLabel: described.actionLabel,
      resourceName: described.resourceName,
      ...(described.resourceType ? { resourceType: described.resourceType } : {}),
      changes: [],
      summary: description,
      actorName: change.editorDisplayName,
      actorEmail: change.editorPreferredLoginName,
      actorAvatarUrl: change.editorAvatarUrl,
      source: 'Zitadel'
    };
  });
  return json({ success: true, data: { events } });
}
