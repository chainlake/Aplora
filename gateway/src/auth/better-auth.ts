import { betterAuth, type Auth } from 'better-auth';
import { jwt } from 'better-auth/plugins';
import { oauthProvider } from '@better-auth/oauth-provider';
import { PostgresDialect } from 'kysely';
import { Pool } from 'pg';
import { buildDatabaseUrlFromEnv } from '../lib/db-postgres-adapter';
import type { Env } from '../types';

/**
 * Better Auth instance: the gateway's own identity provider.
 *
 * - Email/password sign-up + sign-in at `/api/auth/*` (same-origin through
 *   the console's nginx proxy, so session cookies are first-party).
 * - OIDC issuer for the console SPA via `@better-auth/oauth-provider`
 *   (`/api/auth/oauth2/*`: authorize, token, userinfo, jwks, discovery).
 *   The console keeps speaking plain OIDC (`oidc-client-ts`); only the
 *   authority URL changes (see /api/public/auth-config in server.ts).
 *
 * Login UI lives in the console (`/auth/sign-in`): after a successful
 * email/password sign-in the browser already holds the session cookie,
 * so the authorize redirect completes without another hop.
 *
 * Authenticated API calls keep working exactly as before: the console
 * attaches the OIDC access token as a Bearer token and the gateway
 * verifies it against this issuer's JWKS, then resolves org membership
 * from its own Postgres tables (see identity/index.ts).
 */

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

/** Public browser-facing base URL of the auth endpoints (behind the proxy). */
export function authBaseURL(env: Pick<Env, 'APP_BASE_URL'>): string {
  const fromEnv = (process.env.BETTER_AUTH_BASE_URL ?? '').replace(/\/+$/, '');
  if (fromEnv) return fromEnv;
  const appBase = (env.APP_BASE_URL ?? '').replace(/\/+$/, '');
  if (appBase) return `${appBase}/api/auth`;
  return 'http://localhost:8080/api/auth';
}

/** RFC 8707 resource indicator for the Gateway API itself.
 *
 * The console always requests tokens with `resource=<this>` (see the
 * console `resource` extraQueryParams). With a resource audience the
 * issuer mints JWT access tokens (`aud` = identifier, EdDSA-signed,
 * verifiable via the published JWKS); opaque tokens are fail-closed
 * server-side (see verifyToken in identity/better-auth-provider.ts).
 *
 * NOTE: the `urn:chainlake:` prefix is a token audience identifier baked
 * into issued JWTs and the seeded oauthResource row — not branding. Keep
 * it stable when renaming the product.
 */
export const GATEWAY_API_RESOURCE = 'urn:chainlake:gateway:api';

interface AuthParams {
  baseURL: string;
  secret: string;
  pool: Pool;
  appBaseURL?: string;
}

/** Shared options builder: server singleton below and the CLI schema file. */
export function createAuth({ baseURL, secret, pool: poolArg, appBaseURL }: AuthParams): Auth {
  // NOTE: better-auth 1.7 takes a `{ dialect, type }` descriptor here, not
  // a Kysely instance (see @better-auth/kysely-adapter createKyselyAdapter).
  // NOTE: cast through unknown — better-auth 1.7's concrete option literal
  // trips its own generic constraints at the type level; the runtime object
  // is a complete Auth.
  return betterAuth({
    baseURL,
    basePath: '/api/auth',
    database: { dialect: new PostgresDialect({ pool: poolArg }), type: 'postgres' as const },
    secret,
    trustedOrigins: appBaseURL ? [appBaseURL.replace(/\/+$/, '')] : [],
    emailAndPassword: {
      enabled: true,
      // Dev/self-host default: no SMTP required to start using the app.
      // Flip on when Brevo (or another email provider) is configured.
      requireEmailVerification: false
    },
    session: {
      expiresIn: 60 * 60 * 24 * 7,
      updateAge: 60 * 60 * 24
    },
    plugins: [
      // Signing keys + JWKS for the OIDC issuer below (required).
      jwt(),
      oauthProvider({
        // Console-hosted pages (same origin as the issuer behind the proxy,
        // so relative URLs resolve to the SPA, not to the gateway).
        loginPage: '/auth/sign-in',
        consentPage: '/auth/consent',
        // First-party console client skips the consent screen entirely
        // (skipConsent is seeded per client in migrations-pg/0003_console_client.sql;
        // dynamic registration stays disabled so unknown origins fail closed).
        allowDynamicClientRegistration: false,
        // The Gateway API as an OAuth resource server: tokens requested
        // with `resource: urn:chainlake:gateway:api` are issued as JWTs
        // (aud = identifier); opaque tokens are fail-closed server-side.
        resources: [
          {
            identifier: GATEWAY_API_RESOURCE,
            name: 'SemaQuery Gateway API',
            accessTokenTtl: 3600,
            refreshTokenTtl: 60 * 60 * 24 * 30,
            allowedScopes: ['openid', 'profile', 'email', 'offline_access']
          }
        ]
      })
    ]
  }) as unknown as Auth;
}

let pool: Pool | null = null;
let instance: Auth | null = null;

export function getAuth(env: Env, secretOverride?: string): Auth {
  if (instance) return instance;
  if (!pool) {
    pool = new Pool({ connectionString: buildDatabaseUrlFromEnv(), max: 5 });
  }
  const secret = secretOverride ?? process.env.BETTER_AUTH_SECRET;
  if (!secret) throw new Error('Missing required environment variable: BETTER_AUTH_SECRET');
  const auth = createAuth({
    baseURL: authBaseURL(env),
    secret,
    pool,
    appBaseURL: env.APP_BASE_URL
  });
  instance = auth;
  return auth;
}

/** Lazily-created handler for mounting in server.ts (Bun.serve fetch). */
export function authHandler(env: Env): (request: Request) => Promise<Response> {
  const auth = getAuth(env);
  return (request: Request) => auth.handler(request);
}
