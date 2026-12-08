/**
 * Authentication provider configuration.
 *
 * This file keeps its historical `zitadel-config` name so existing imports
 * do not churn while the Identity Adapter migration is in progress. The
 * runtime shape is provider-neutral: `authority` is the OIDC issuer,
 * `clientId` is the public SPA application, and `apiResource` is the
 * legacy Logto resource indicator (unused by better-auth: its resource
 * indicator is fixed, see the console `resource` in user-manager.ts and
 * the gateway `GATEWAY_API_RESOURCE`).
 *
 * Authority and client_id are fetched at runtime from the gateway's
 * `/api/public/auth-config` endpoint (see main.tsx) so the deployed bundle
 * never needs a rebuild after an identity provider rebuild. The Vite build
 * variables below are used only as a fallback for local development:
 * - VITE_AUTH_PROVIDER        zitadel | better-auth
 * - VITE_AUTH_AUTHORITY       OIDC issuer
 * - VITE_AUTH_CLIENT_ID       public SPA client id
 * - VITE_AUTH_API_RESOURCE    legacy Logto API resource indicator
 *
 * The legacy VITE_ZITADEL_* names are still read as a fallback.
 */

export type AuthProviderKind = 'zitadel' | 'better-auth';

export interface AuthRuntimeConfig {
  provider: AuthProviderKind;
  authority: string;
  clientId: string;
  apiResource?: string;
  redirectUri: string;
  postLogoutRedirectUri: string;
  silentRedirectUri: string;
}

interface RuntimeConfigInput {
  provider?: AuthProviderKind;
  authority: string;
  clientId: string;
  apiResource?: string;
}

let _fetched: RuntimeConfigInput | null = null;

export function setZitadelRuntimeConfig(config: RuntimeConfigInput): void {
  _fetched = config;
}

export function getAuthProvider(): AuthProviderKind {
  return (
    _fetched?.provider ||
    (import.meta.env.VITE_AUTH_PROVIDER as AuthProviderKind | undefined) ||
    'zitadel'
  );
}

export function getZitadelConfig(): AuthRuntimeConfig {
  const authority =
    _fetched?.authority ||
    import.meta.env.VITE_AUTH_AUTHORITY ||
    import.meta.env.VITE_ZITADEL_AUTHORITY;
  const clientId =
    _fetched?.clientId ||
    import.meta.env.VITE_AUTH_CLIENT_ID ||
    import.meta.env.VITE_ZITADEL_CLIENT_ID;
  const apiResource = _fetched?.apiResource || import.meta.env.VITE_AUTH_API_RESOURCE || undefined;

  if (!authority || !clientId) {
    throw new Error(
      'Auth config unavailable. Set VITE_AUTH_AUTHORITY / VITE_AUTH_CLIENT_ID (or the legacy VITE_ZITADEL_* names) in .env.local for local development.'
    );
  }

  const origin = window.location.origin;
  return {
    provider: getAuthProvider(),
    authority,
    clientId,
    apiResource,
    redirectUri: `${origin}/auth/callback`,
    postLogoutRedirectUri: `${origin}/`,
    // Used for silent (iframe) token renewal — see auth-provider.tsx. Kept as
    // a distinct route from the interactive callback so we can render each
    // with the minimum needed (silent renew must return fast, no UI).
    silentRedirectUri: `${origin}/auth/silent-renew`
  };
}
