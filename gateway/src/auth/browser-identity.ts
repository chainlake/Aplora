import type { Env, Identity } from '../types';

/**
 * Verifies Zitadel-issued JWT access tokens and resolves org membership.
 *
 * Replaces the Clerk-based implementation. Two things changed from the
 * Clerk version, both load-bearing:
 *
 * 1. Signature verification now uses OIDC discovery
 *    (`{authority}/.well-known/openid-configuration` -> `jwks_uri`) instead
 *    of a hardcoded JWKS path, so it isn't tied to a Zitadel-specific URL.
 *    This ONLY works because both Zitadel Applications' Token Settings were
 *    switched from "Bearer Token" (opaque) to "JWT" — with opaque tokens
 *    this file would instead need to call Zitadel's introspection endpoint
 *    per request, which is a different (and slower) implementation.
 *
 * 2. Org membership is resolved by calling Zitadel's Auth API
 *    (`POST {authority}/auth/v1/usergrants/me/_search`) with the SAME
 *    token the browser sent us — this is a "me" endpoint, authenticated as
 *    the calling user, so unlike the old Clerk REST fallback this needs NO
 *    service-account secret. Trade-off accepted knowingly: `ListMyUserGrants`
 *    is marked deprecated in Zitadel's v1 Auth API in favor of the v2
 *    `AuthorizationService.ListAuthorizations` — it's still the only "me"
 *    endpoint that returns both `orgId` and the user's role in one call, so
 *    it's what we use for now. Revisit if Zitadel pulls the v1 Auth API.
 *
 * Platform Admin: implemented as a custom Zitadel Project Role
 * (`platform_admin`, on the chainlake-auth Project) rather than Clerk's
 * `private_metadata` field or Zitadel's own instance/IAM admin role (a
 * different, unrelated concept — see resolvePlatformRole() below for why).
 * Reuses the same grants lookup already made for org resolution, no extra
 * API call. Requires the role to actually be created and granted in
 * Zitadel — until then every user resolves to 'user'.
 */

interface JwtHeader {
  alg?: unknown;
  kid?: unknown;
}

interface ZitadelAccessTokenClaims {
  iss?: unknown;
  sub?: unknown;
  aud?: unknown;
  client_id?: unknown;
  exp?: unknown;
  nbf?: unknown;
}

interface Jwk extends JsonWebKey {
  kid?: string;
}

interface OidcDiscoveryDocument {
  jwks_uri?: string;
}

interface ZitadelUserGrant {
  orgId?: string;
  orgName?: string;
  roleKeys?: string[];
}

interface ZitadelUserGrantsResponse {
  result?: ZitadelUserGrant[];
}

const encoder = new TextEncoder();
const discoveryCache = new Map<string, { expiresAt: number; jwksUri: string }>();
const jwksCache = new Map<string, { expiresAt: number; keys: Jwk[] }>();
const grantsCache = new Map<string, { expiresAt: number; grants: ZitadelUserGrant[] }>();

function decodeBase64Url(value: string): Uint8Array {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (item) => item.charCodeAt(0));
}

function parsePart<T>(value: string): T {
  return JSON.parse(new TextDecoder().decode(decodeBase64Url(value))) as T;
}

function asArrayBuffer(value: Uint8Array): ArrayBuffer {
  return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer;
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value) throw new Error(`Invalid Zitadel ${name} claim.`);
  return value;
}

function requiredAuthority(env: Env): string {
  if (!env.ZITADEL_AUTHORITY) throw new Error('ZITADEL_AUTHORITY is not configured.');
  return env.ZITADEL_AUTHORITY.replace(/\/$/, '');
}

/**
 * Exported so other call sites (self-service.ts's "me" proxy, orgs
 * management proxy) can build Zitadel URLs without duplicating the
 * "read ZITADEL_AUTHORITY, strip trailing slash, throw if unset" logic.
 * Same function as requiredAuthority() above — kept as one implementation,
 * not two, per the project's reuse-not-duplicate convention.
 */
export function zitadelAuthority(env: Env): string {
  return requiredAuthority(env);
}

/**
 * Server-to-server Zitadel API endpoint. The public `ZITADEL_AUTHORITY`
 * (https://auth.example.com) is reachable from inside the cluster only
 * via a hairpin — pod -> egress -> Cloudflare edge -> tunnel -> back into
 * the cluster — measured live at ~9s for a trivial discovery document,
 * with frequent ECONNRESETs. Every gateway request pays this whenever the
 * 30s grants cache misses, which is what made login-to-first-page take
 * 10s+ (the serial orgs -> capabilities -> agent chain spans the
 * cache window).
 *
 * When `ZITADEL_INTERNAL_URL` is set (e.g. the in-cluster zitadel-proxy
 * Service, which dispatches on the Host header — verified 200 in ~10ms
 * from a gateway pod with `Host: auth.example.com`), server-to-server
 * calls go through it instead. Token *validation* semantics are unchanged:
 * `iss` is still compared against the public authority in
 * verifyBrowserIdentity() below — only the transport changes.
 *
 * Browser-facing URLs (e.g. self-service.ts's passkey-setup redirect) must
 * keep using zitadelAuthority(), NOT this — the browser can't reach the
 * internal Service.
 */
export interface ZitadelApiEndpoint {
  base: string;
  /** Send as the `Host` header when set (internal route needs it). */
  host?: string;
}

export function zitadelApiEndpoint(env: Env): ZitadelApiEndpoint {
  const authority = requiredAuthority(env);
  const internal = (env.ZITADEL_INTERNAL_URL ?? '').replace(/\/$/, '');
  if (!internal) return { base: authority };
  let internalHost: string | undefined;
  let authorityHost: string | undefined;
  try {
    internalHost = new URL(internal).hostname;
    authorityHost = new URL(authority).hostname;
  } catch {
    // Unparseable override — fail open to the public authority rather
    // than failing every request on a config typo.
    return { base: authority };
  }
  if (!internalHost || internalHost === authorityHost) return { base: internal };
  return { base: internal, host: authorityHost };
}

/** Merge the endpoint's Host override into an outgoing header set. Exported
 *  for the Zitadel proxy call sites in org-admin.ts / self-service.ts. */
export function endpointHeaders(
  endpoint: ZitadelApiEndpoint,
  headers: Record<string, string>
): Record<string, string> {
  return endpoint.host ? { ...headers, Host: endpoint.host } : headers;
}

/** Upper bound for any single Zitadel server-to-server call. Without this
 *  a hanging upstream (observed: 60-70s+ server durations, ECONNRESETs on
 *  the hairpin path) holds the gateway request open indefinitely. 5s is
 *  generous for the internal path (~10ms) while still tolerating a slow
 *  public fallback. */
const ZITADEL_FETCH_TIMEOUT_MS = 5_000;

/** The dev + prod Application client_ids — same role the `azp` allow-list
 *  played for Clerk (reject tokens minted for an application we don't
 *  trust), just keyed off `client_id` since that's what a Zitadel JWT
 *  access token carries. */
function trustedClientIds(env: Env): string[] {
  return (env.ZITADEL_CLIENT_IDS ?? '').split(',').map((id) => id.trim()).filter(Boolean);
}

async function discoverJwksUri(env: Env): Promise<string> {
  const endpoint = zitadelApiEndpoint(env);
  const cached = discoveryCache.get(endpoint.base);
  if (cached && cached.expiresAt > Date.now()) return cached.jwksUri;
  const response = await fetch(`${endpoint.base}/.well-known/openid-configuration`, {
    // Host header required when going through the in-cluster proxy (it
    // dispatches on Host; without it this returns 404, which — since
    // !response.ok throws below — 401s EVERY request. Shipped exactly
    // that bug once; do not remove this header).
    headers: endpoint.host ? { Host: endpoint.host } : {},
    signal: AbortSignal.timeout(ZITADEL_FETCH_TIMEOUT_MS)
  });
  if (!response.ok) throw new Error('Unable to load Zitadel OIDC discovery document.');
  const doc = (await response.json()) as OidcDiscoveryDocument;
  if (!doc.jwks_uri) throw new Error('Zitadel discovery document is missing jwks_uri.');
  discoveryCache.set(endpoint.base, { jwksUri: doc.jwks_uri, expiresAt: Date.now() + 60 * 60 * 1000 });
  return doc.jwks_uri;
}

async function zitadelKeys(env: Env): Promise<Jwk[]> {
  const endpoint = zitadelApiEndpoint(env);
  const cached = jwksCache.get(endpoint.base);
  if (cached && cached.expiresAt > Date.now()) return cached.keys;
  const jwksUri = await discoverJwksUri(env);
  // The discovery document advertises the PUBLIC jwks_uri — rewrite it onto
  // the internal endpoint so key fetches don't hairpin either (same Host
  // requirement as every other internal call; identity rewrite when no
  // internal endpoint is configured).
  const response = await fetch(rewriteToEndpoint(jwksUri, endpoint), {
    headers: endpoint.host ? { Host: endpoint.host } : {},
    signal: AbortSignal.timeout(ZITADEL_FETCH_TIMEOUT_MS)
  });
  if (!response.ok) throw new Error('Unable to load Zitadel signing keys.');
  const body = (await response.json()) as { keys?: Jwk[] };
  if (!Array.isArray(body.keys)) throw new Error('Zitadel signing keys are invalid.');
  jwksCache.set(endpoint.base, { keys: body.keys, expiresAt: Date.now() + 60 * 60 * 1000 });
  return body.keys;
}

/** Map a Zitadel-advertised (public) URL onto the internal endpoint,
 *  preserving path + query. Identity when no internal endpoint is set. */
function rewriteToEndpoint(url: string, endpoint: ZitadelApiEndpoint): string {
  if (!endpoint.host) return url;
  try {
    const parsed = new URL(url);
    const base = new URL(endpoint.base);
    parsed.protocol = base.protocol;
    parsed.host = base.host;
    return parsed.toString();
  } catch {
    return url;
  }
}

/**
 * Calls Zitadel's Auth API `ListMyUserGrants` using the caller's own
 * access token (no service account — this is a "me" endpoint). Returns
 * the raw grants; callers dedupe/select which org to trust.
 */
async function myUserGrants(env: Env, accessToken: string): Promise<ZitadelUserGrant[]> {
  const cached = grantsCache.get(accessToken);
  if (cached && cached.expiresAt > Date.now()) return cached.grants;
  const endpoint = zitadelApiEndpoint(env);
  try {
    const response = await fetch(`${endpoint.base}/auth/v1/usergrants/me/_search`, {
      method: 'POST',
      headers: endpointHeaders(endpoint, {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      }),
      body: JSON.stringify({}),
      signal: AbortSignal.timeout(ZITADEL_FETCH_TIMEOUT_MS)
    });
    if (!response.ok) return [];
    const body = (await response.json()) as ZitadelUserGrantsResponse;
    const grants = body.result ?? [];
    // TTL was 60s until found live in review: a user invited to a new org
    // got the real-time notification immediately, but GET /api/orgs/mine
    // (which calls this) kept showing the org list from BEFORE the
    // invite for well past a minute -- only a full logout/login (a
    // brand-new access token, and therefore a cache-miss on this Map's
    // key) fixed it. A properly-expiring 60s entry shouldn't explain
    // staleness that persists past 60s on its own, so either this cache
    // wasn't the whole story or there's additional propagation delay on
    // Zitadel's own side for this deprecated v1 endpoint -- either way,
    // shrinking this TTL is the one thing under our control that
    // directly reduces how much OUR OWN caching can contribute to a
    // "just granted access, still not showing" complaint.
    //
    // It was then cut to 5s — but that backfired in the other direction:
    // the login-to-first-page chain (orgs -> capabilities -> agent
    // status/models/threads) is serial and spans well past 5s, so
    // a fresh login re-paid a full Zitadel round trip (measured ~9s over
    // the public hairpin) mid-load, landing users on 10s+ first paints.
    // 30s keeps the invite-staleness bound reasonable while covering a
    // full page-load burst; the transport being internal now (~10ms) is
    // what actually removes the pain either way.
    grantsCache.set(accessToken, { grants, expiresAt: Date.now() + 30 * 1000 });
    return grants;
  } catch (error) {
    console.warn('Unable to resolve Zitadel user grants.', error);
    return [];
  }
}

function dedupeGrantsByOrg(grants: ZitadelUserGrant[]): Map<string, ZitadelUserGrant> {
  const byOrgId = new Map<string, ZitadelUserGrant>();
  for (const grant of grants) {
    if (grant.orgId) byOrgId.set(grant.orgId, grant);
  }
  return byOrgId;
}

/**
 * A single grant's `roleKeys` can (and, in testing, does) carry more than
 * one role -- e.g. `["org:admin", "platform_admin"]` for a user who is both
 * an org admin AND a platform admin. `roleKeys[0]` is NOT safe to treat as
 * "the" org role: Zitadel's array order isn't guaranteed to put the
 * intended org-scoped role first (bug found in testing -- an account with
 * both roles granted ended up with `organizationRole` resolving to
 * whichever role happened to sort first, silently failing the org-admin
 * gate). Explicitly prefer `org:admin` -- it's the only org-scoped role
 * that grants org-administration rights; `platform_admin` is a separate,
 * orthogonal, cross-org flag already handled by `resolvePlatformRole()`
 * below, not something this function should be picking between.
 *
 * Resolution rules (docs/chainlake-permission-model.md §1):
 *   - any grant has `org:admin` -> 'org:admin'
 *   - anything else (member, unknown role, or no roles at all) -> 'org:member'.
 *
 * The "anything else -> member" fallback is deliberately permissive
 * (not an error, not a default of `org:admin`): an unexpected grant
 * yields the strictly weaker role rather than a silent promotion to
 * admin.
 */
function pickOrgRole(roleKeys: string[] | undefined): string {
  if (roleKeys?.includes('org:admin')) return 'org:admin';
  return 'org:member';
}

/**
 * Resolves which org to trust for this request:
 *  - if the client sent `X-Org-Id` and the user actually has a grant in
 *    that org, use it (this is the "client picks active org locally, we
 *    verify server-side" flow from the org-switch decision)
 *  - otherwise, if the user has exactly one org grant, use that
 *  - otherwise, leave org membership unresolved for this request
 */
function resolveOrg(
  requestedOrgId: string | null,
  byOrgId: Map<string, ZitadelUserGrant>
): { organizationId: string; organizationRole: string } | undefined {
  const chosen = requestedOrgId && byOrgId.has(requestedOrgId)
    ? byOrgId.get(requestedOrgId)
    : byOrgId.size === 1
      ? [...byOrgId.values()][0]
      : undefined;

  if (!chosen?.orgId) return undefined;
  return { organizationId: chosen.orgId, organizationRole: pickOrgRole(chosen.roleKeys) };
}

/** All orgs the user has a grant in — the full list behind
 *  GET /api/orgs/mine, not just whichever one is "active" this request. */
function listOrgs(byOrgId: Map<string, ZitadelUserGrant>): Identity['organizations'] {
  return [...byOrgId.values()].map((grant) => ({
    id: grant.orgId!,
    name: grant.orgName,
    role: pickOrgRole(grant.roleKeys)
  }));
}

/**
 * Platform Admin is a Chainlake-specific concept (see decision log): a
 * custom Zitadel Project Role, key `platform_admin`, on the chainlake-auth
 * Project — NOT Zitadel's own instance/IAM admin role, which governs the
 * Zitadel system itself and has nothing to do with Chainlake's app-level
 * authorization. Deliberately scanned across ALL of the user's grants
 * (any org), not just whichever org is currently active, since being a
 * platform admin isn't scoped to one customer org.
 */
function resolvePlatformRole(grants: ZitadelUserGrant[]): Identity['platformRole'] {
  const isPlatformAdmin = grants.some((grant) => grant.roleKeys?.includes('platform_admin'));
  return isPlatformAdmin ? 'platform_admin' : 'user';
}

export async function verifyBrowserIdentity(request: Request, env: Env): Promise<Identity> {
  const token = request.headers.get('Authorization')?.replace(/^Bearer\s+/i, '');
  const [encodedHeader, encodedPayload, encodedSignature, ...rest] = token?.split('.') || [];
  if (!encodedHeader || !encodedPayload || !encodedSignature || rest.length || !token) {
    throw new Error('Missing Zitadel access token.');
  }

  const header = parsePart<JwtHeader>(encodedHeader);
  const claims = parsePart<ZitadelAccessTokenClaims>(encodedPayload);
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') throw new Error('Unsupported Zitadel access token.');

  const authority = requiredAuthority(env);
  const issuer = requiredString(claims.iss, 'issuer');
  if (issuer.replace(/\/$/, '') !== authority) throw new Error('Zitadel access token was issued by an untrusted authority.');

  const userId = requiredString(claims.sub, 'subject');
  const expiresAt = Number(claims.exp);
  const notBefore = claims.nbf === undefined ? undefined : Number(claims.nbf);
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(expiresAt) || expiresAt <= now || (notBefore !== undefined && (!Number.isFinite(notBefore) || notBefore > now + 5))) {
    throw new Error('Expired Zitadel access token.');
  }

  const clientId = requiredString(claims.client_id, 'client_id');
  const trusted = trustedClientIds(env);
  if (trusted.length > 0 && !trusted.includes(clientId)) {
    throw new Error('Zitadel access token was issued for an untrusted client.');
  }

  const jwk = (await zitadelKeys(env)).find((key) => key.kid === header.kid && key.kty === 'RSA');
  if (!jwk) throw new Error('Unknown Zitadel signing key.');
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const valid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    key,
    asArrayBuffer(decodeBase64Url(encodedSignature)),
    encoder.encode(`${encodedHeader}.${encodedPayload}`)
  );
  if (!valid) throw new Error('Invalid Zitadel access token signature.');

  const requestedOrgId = request.headers.get('X-Org-Id');
  const grants = await myUserGrants(env, token);
  const byOrgId = dedupeGrantsByOrg(grants);
  const org = resolveOrg(requestedOrgId, byOrgId);

  return {
    sub: userId,
    // Keep the pre-existing personal data namespace (was `user:${clerkUserId}`)
    // so saved threads/dashboards stay visible — Zitadel's `sub` plays the
    // same role Clerk's did, this string format is provider-agnostic.
    orgId: `user:${userId}`,
    organizationId: org?.organizationId,
    organizationRole: org?.organizationRole,
    organizations: listOrgs(byOrgId),
    platformRole: resolvePlatformRole(grants),
    exp: expiresAt
  };
}

export function isZitadelBearer(request: Request): boolean {
  const token = request.headers.get('Authorization')?.replace(/^Bearer\s+/i, '');
  const [header] = token?.split('.') || [];
  if (!header) return false;
  try {
    return parsePart<JwtHeader>(header).alg === 'RS256';
  } catch {
    return false;
  }
}

/** Generic JWT bearer sniff for provider-neutral auth (better-auth EdDSA, Zitadel RS256/ES*). */
export function isJwtBearer(request: Request): boolean {
  const token = request.headers.get('Authorization')?.replace(/^Bearer\s+/i, '');
  const [header] = token?.split('.') || [];
  if (!header) return false;
  try {
    const alg = parsePart<JwtHeader>(header).alg;
    // RS256/ES*: Zitadel (legacy) JWT access tokens.
    // EdDSA: better-auth issuer (Ed25519 JWKS) access tokens.
    // EdDSA: better-auth issuer (Ed25519 JWKS) access tokens.
    // Anything else (notably the HMAC console-identity assertions, which
    // carry no recognized JWS alg) falls through to verifyConsoleIdentity.
    return alg === 'RS256' || alg === 'ES256' || alg === 'ES384' || alg === 'EdDSA';
  } catch {
    return false;
  }
}
