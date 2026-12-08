import { UserManager, WebStorageStateStore } from 'oidc-client-ts';
import { getZitadelConfig } from './zitadel-config';

/**
 * Single shared `UserManager` instance for the app. `oidc-client-ts` uses
 * Authorization Code + PKCE automatically for `response_type: 'code'`
 * public clients (no secret involved) — matches the "PKCE" auth method
 * chosen on both Zitadel Applications.
 *
 * NOTE: `offline_access` is requested so silent renewal can use a refresh
 * token instead of only iframe-based silent renew. This requires the
 * Zitadel Application's Token Settings to have refresh tokens enabled —
 * unconfirmed as of this batch; if disabled, `oidc-client-ts` will simply
 * fall back to iframe silent renew and this scope request has no effect,
 * so it's safe to request either way. Flagging so it doesn't get missed if
 * silent renew behaves unexpectedly during testing.
 */
let userManager: UserManager | null = null;
let userManagerKey: string | null = null;

/**
 * Returns the shared UserManager, rebuilding it if the effective Zitadel
 * config changed since construction. That happens live: main.tsx fetches
 * the runtime authority/client_id asynchronously, so a UserManager built
 * before it lands (or when the fetch failed and the stale build-time
 * fallback was used) would otherwise keep sending Zitadel an outdated
 * client_id forever — surfacing as 400s on /oauth/v2/authorize with no
 * recovery short of a full reload. Keying the singleton on the resolved
 * config makes the first post-fetch call self-heal instead.
 */
export function getUserManager(): UserManager {
  const config = getZitadelConfig();
  const key = `${config.provider}|${config.authority}|${config.clientId}|${config.apiResource ?? ''}`;

  if (userManager && userManagerKey === key) return userManager;

  // better-auth issues a JWT access token only when the Gateway API resource
  // indicator is present (RFC 8707); without it the token is opaque and the
  // gateway cannot verify it. Same mechanism Logto used — fixed URN here
  // instead of a configured value (see gateway GATEWAY_API_RESOURCE).
  const isBetterAuth = config.provider === 'better-auth';
  const gatewayApiResource = 'urn:chainlake:gateway:api';
  userManager = new UserManager({
    authority: config.authority,
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    post_logout_redirect_uri: config.postLogoutRedirectUri,
    silent_redirect_uri: config.silentRedirectUri,
    response_type: 'code',
    ...(isBetterAuth
      ? {
          extraQueryParams: { resource: gatewayApiResource },
          extraTokenParams: { resource: gatewayApiResource }
        }
      : {}),
    // Zitadel's extra audience scope is required for its Auth API calls.
    // better-auth needs only the standard scopes; org membership comes
    // from the gateway's own tables, not the ID token.
    scope: isBetterAuth
      ? 'openid profile email offline_access'
      : 'openid profile email offline_access urn:zitadel:iam:org:project:id:zitadel:aud',
    automaticSilentRenew: true,
    // The better-auth userinfo endpoint accepts the JWT access token, so
    // keep the profile round trip (unlike Logto, which rejected it).
    loadUserInfo: true,
    // Persist across tabs/reloads in the same browser profile. Multi-tab
    // session sync beyond what oidc-client-ts does by default is out of
    // scope (matches the non-goal already agreed for the AI Agent drawer
    // work — no cross-tab sync).
    userStore: new WebStorageStateStore({ store: window.localStorage })
  });
  userManagerKey = key;

  return userManager;
}
