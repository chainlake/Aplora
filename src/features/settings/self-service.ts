import { gatewayApiPath, gatewayFetch } from '@/lib/gateway-client';

/**
 * Client for Phase 2 Part A's gateway proxy (chainlake-gateway's
 * src/api/self-service.ts), which forwards to Zitadel's v1 Auth API "me"
 * endpoints. See that file's header comment for why this goes through the
 * gateway rather than calling Zitadel directly from the browser.
 */

interface GatewayEnvelope<T> {
  success: boolean;
  data: T;
  error?: { message?: string };
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await gatewayFetch(gatewayApiPath(path), {
    ...init,
    headers: { 'Content-Type': 'application/json', ...init?.headers }
  });
  const payload = (await response.json()) as GatewayEnvelope<T>;
  if (!response.ok || !payload.success) {
    throw new Error(payload.error?.message || 'Request failed.');
  }
  return payload.data;
}

/**
 * Zitadel's own PermissionDenied for auth-factor/security-management calls
 * made with a session that predates a recent security change (e.g. right
 * after enrolling MFA) -- see mfa-totp-card.tsx's file header for the full
 * story (confirmed from Zitadel's own source, internal/authz/.../
 * token_verifier.go's checkAuthentication). Shared here since sessions
 * management hits the same class of endpoint and needs the same handling.
 */
export function isStepUpAuthError(message: string): boolean {
  return /AUTHZ-Kl3p0|mfa required|authentication required/i.test(message);
}

export interface MyProfile {
  firstName?: string;
  lastName?: string;
  displayName?: string;
  avatarUrl?: string;
  email?: string;
  isEmailVerified?: boolean;
  [key: string]: unknown;
}

/**
 * Module-level (not React state) cache of the last successfully fetched
 * profile, shared across every mount of the Profile settings panel within
 * the same page session (the settings panel is a dialog that mounts/
 * unmounts on open/close, not a page navigation).
 *
 * Why this exists: the previous approach pre-filled the form from the
 * cached OIDC ID token (useAuthUser()) as an instant first guess, then
 * corrected it once getMyProfile() resolved. That's fundamentally the
 * wrong trade -- the ID token is fixed at login time and does NOT update
 * when the person edits their profile through this same panel, so on
 * every re-open after the first edit it would show the stale pre-edit
 * value for ~1-2s before self-correcting. Confirmed as a real, repeatable
 * "wrong-then-right" flash in testing, not a one-off race.
 *
 * This cache instead makes the SECOND+ open of the panel instant AND
 * correct (no network wait, no stale-value flash) by reusing the last
 * confirmed-good response. Only the very first open in a session pays for
 * the network round trip, and that one shows a loading state rather than
 * guessing -- see ProfileInfoCard's render guard.
 */
let cachedProfile: MyProfile | null = null;

export function peekCachedMyProfile(): MyProfile | null {
  return cachedProfile;
}

export function getMyProfile(): Promise<MyProfile> {
  return request<MyProfile>('/api/profile').then((data) => {
    cachedProfile = data;
    return data;
  });
}

export function updateMyProfile(input: {
  firstName: string;
  lastName: string;
  displayName: string;
}): Promise<unknown> {
  return request('/api/profile', { method: 'PUT', body: JSON.stringify(input) });
}

/** Starts an email change. Zitadel emails a verification code to the new address. */
export function setMyEmail(email: string): Promise<unknown> {
  return request('/api/profile/email', { method: 'PUT', body: JSON.stringify({ email }) });
}

/** Completes an email change with the code from the verification email. */
export function verifyMyEmail(code: string): Promise<unknown> {
  return request('/api/profile/email/verify', { method: 'POST', body: JSON.stringify({ code }) });
}

export function updateMyPassword(input: {
  oldPassword: string;
  newPassword: string;
}): Promise<unknown> {
  return request('/api/profile/password', { method: 'PUT', body: JSON.stringify(input) });
}

/**
 * Batch 2a — TOTP MFA. Mirrors the gateway routes in chainlake-gateway's
 * src/api/self-service.ts (same commit day, see that file's header for
 * why these go through the gateway and the Zitadel endpoints behind them).
 */
export interface MyAuthFactors {
  hasTotp: boolean;
  hasU2f: boolean;
}

export function getMyAuthFactors(): Promise<MyAuthFactors> {
  return request('/api/profile/mfa/factors');
}

export interface TotpEnrollment {
  /** otpauth:// URI — render as a QR code client-side (qrcode package).
   *  Never send this to a third-party QR-generation API. */
  url?: string;
  /** Base32 secret, shown as a manual-entry fallback for the QR code. */
  secret?: string;
}

export function startTotpEnrollment(): Promise<TotpEnrollment> {
  return request('/api/profile/mfa/totp', { method: 'POST' });
}

export function verifyTotpEnrollment(code: string): Promise<unknown> {
  return request('/api/profile/mfa/totp/verify', {
    method: 'POST',
    body: JSON.stringify({ code })
  });
}

export function removeTotp(): Promise<unknown> {
  return request('/api/profile/mfa/totp', { method: 'DELETE' });
}

/**
 * Batch 2b — Passkey / WebAuthn MFA. Mirrors chainlake-gateway's
 * src/api/self-service.ts (Zitadel's v1 Auth API "Passwordless"
 * endpoints for list/remove, product-named "Passkey"; add/verify was
 * originally the same self-service ceremony but was replaced -- see
 * below).
 */
export interface MyPasskey {
  id?: string;
  name?: string;
  state?: string;
}

export function getMyPasskeys(): Promise<{ passkeys: MyPasskey[] }> {
  return request('/api/profile/mfa/passkey');
}

/**
 * Pivot from doing the WebAuthn ceremony directly in this app's own page
 * (which turned out to be a dead end -- see chainlake-gateway's
 * self-service.ts handleRequestPasskeyRegistrationLink's own comment for
 * the two approaches tried and conclusively ruled out via real testing).
 * This triggers Zitadel's own hosted registration-link flow instead:
 * Zitadel emails the signed-in user a link to complete passkey setup on
 * its own domain (auth.example.com), where the WebAuthn ceremony
 * doesn't hit any cross-origin question at all.
 */
/**
 * Returns a direct link to Zitadel's own hosted passkey setup page
 * (auth.example.com) instead of emailing one -- see chainlake-gateway's
 * self-service.ts handleRequestPasskeyRegistrationLink for how this URL
 * is constructed. Caller is expected to open it (new tab), not navigate
 * away from this app.
 */
export function requestPasskeyRegistrationLink(): Promise<{ url: string }> {
  return request('/api/profile/mfa/passkey/registration-link', { method: 'POST' });
}

export function removePasskey(id: string): Promise<unknown> {
  return request(`/api/profile/mfa/passkey/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/**
 * See chainlake-gateway's handleNotifyPasskeyAdded for the full "why
 * this exists as a separate call" explanation -- short version: adding
 * a passkey no longer runs any gateway code at all (the whole ceremony
 * happens on Zitadel's own hosted page), so there's no server-side hook
 * point left to fire the "a passkey was added" notification from.
 * passkey-card.tsx's own success-detection poll (added for auto-closing
 * the setup popup) is the only thing that can tell a passkey was
 * genuinely just added, and calls this the moment it does.
 */
export function notifyPasskeyAdded(): Promise<unknown> {
  return request('/api/profile/mfa/passkey/notify-added', { method: 'POST' });
}

/**
 * Connected Accounts, Phase 1 (Google only). Mirrors chainlake-gateway's
 * src/api/connected-accounts.ts -- see that file's own header comment
 * for the full intent/link flow (a real OAuth redirect out to Google and
 * back, not a simple in-page API call like most of this file's other
 * functions).
 */
export interface ConnectedAccount {
  idpId?: string;
  externalUserId?: string;
  displayName?: string;
}

export function getConnectedAccounts(): Promise<{ accounts: ConnectedAccount[] }> {
  return request('/api/profile/connected-accounts');
}

export function startGoogleLink(): Promise<{ authUrl: string }> {
  return request('/api/profile/connected-accounts/google/start', { method: 'POST' });
}

export function completeGoogleLink(intentId: string, token: string): Promise<{ linked: boolean }> {
  return request('/api/profile/connected-accounts/complete', {
    method: 'POST',
    body: JSON.stringify({ intentId, token })
  });
}

export function removeConnectedAccount(idpId: string, externalUserId: string): Promise<unknown> {
  return request(
    `/api/profile/connected-accounts/${encodeURIComponent(idpId)}/${encodeURIComponent(externalUserId)}`,
    { method: 'DELETE' }
  );
}

/**
 * Batch 3 — account deletion, 30-day buffer. Mirrors chainlake-gateway's
 * src/api/account-deletion.ts. Requesting deletion does NOT sign the
 * person out or otherwise change their session -- the account stays fully
 * usable for the full 30 days (matches Supabase's own grace-period
 * behavior), so the UI's job is just showing the pending state and a way
 * to cancel, not locking anything down client-side.
 */
export interface AccountDeletionStatus {
  pending: boolean;
  requestedAt?: string;
  scheduledFor?: string;
}

export function getAccountDeletionStatus(): Promise<AccountDeletionStatus> {
  return request('/api/profile/delete');
}

export function requestAccountDeletion(): Promise<{ scheduledFor: string }> {
  return request('/api/profile/delete', {
    method: 'POST',
    body: JSON.stringify({ confirm: 'DELETE' })
  });
}

export function cancelAccountDeletion(): Promise<unknown> {
  return request('/api/profile/delete', { method: 'DELETE' });
}

/**
 * Self-service account activity log (Supabase's Account-level Audit Logs
 * equivalent). Mirrors chainlake-gateway's src/api/self-service.ts
 * handleListMyUserChanges -- see that file for why this is scoped
 * narrower than a full org-level audit trail.
 */
export interface ActivityChange {
  path: string;
  before?: string;
  after?: string;
}

export interface MyActivityEvent {
  changeDate?: string;
  description: string;
  editorDisplayName?: string;
  editorLoginName?: string;
  editorAvatarUrl?: string;
  /** Normalized shape shared by the Zitadel and Logto adapters. */
  id?: string;
  createdAt?: string;
  key?: string;
  action?: 'created' | 'updated' | 'deleted' | 'other';
  actionLabel?: string;
  resourceName?: string;
  resourceType?: string;
  changes?: ActivityChange[];
  summary?: string;
  actorName?: string;
  actorEmail?: string;
  actorId?: string;
  actorAvatarUrl?: string;
  source?: string;
  resourceId?: string;
  requestId?: string;
}

export function getMyActivityLog(): Promise<{ events: MyActivityEvent[] }> {
  return request('/api/profile/activity');
}

/**
 * Batch 2c (v2) — Active sessions, backed by the v2 Session API via
 * chainlake-gateway's proxy. See that repo's commit for why this replaced
 * the original refresh-token-based version (confirmed empty on this
 * instance despite a valid refresh token, verified by calling Zitadel
 * directly from the browser -- not a gateway bug).
 */
export interface MySession {
  id?: string;
  creationDate?: string;
  changeDate?: string;
  expirationDate?: string;
  userAgentDescription?: string;
  ip?: string;
  /** Which auth methods this session actually verified, e.g. ["password","totp"]. */
  verifiedFactors: string[];
}

export function getMySessions(): Promise<{ sessions: MySession[] }> {
  return request('/api/profile/sessions');
}

export function revokeMySession(id: string): Promise<unknown> {
  return request(`/api/profile/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/**
 * Revokes every session, including the one this browser tab is currently
 * using -- Zitadel doesn't exempt the caller's own token. Callers MUST
 * sign the person out locally right after this resolves; the local OIDC
 * session would otherwise silently die at its next silent-renew instead
 * of cleanly logging the person out immediately.
 */
export function revokeAllMySessions(): Promise<unknown> {
  return request('/api/profile/sessions/revoke-all', { method: 'POST' });
}
