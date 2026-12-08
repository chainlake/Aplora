import type { Env, Identity } from '../types';
import {
  IdentityError,
  mapWorkspaceRole,
  type AddWorkspaceMemberInput,
  type CreateWorkspaceInput,
  type IdentityProvider,
  type UserProfile,
  type WorkspaceMember,
  type WorkspaceRole
} from './types';

const encoder = new TextEncoder();

interface Jwk extends JsonWebKey {
  kid?: string;
}

interface LogtoTokenClaims {
  iss?: unknown;
  sub?: unknown;
  aud?: unknown;
  exp?: unknown;
  client_id?: unknown;
  azp?: unknown;
  organizations?: unknown;
  /** Chainlake custom claim (see scripts/logto-custom-jwt.js). */
  chainlake_organizations?: unknown;
  organization_roles?: unknown;
  platform_admin?: unknown;
  roles?: unknown;
  scope?: unknown;
}

interface LogtoOrganizationClaim {
  id?: string;
  name?: string;
  roles?: Array<string | { name?: string }>;
  organizationRoles?: Array<{ name?: string }>;
}

interface LogtoUser {
  id?: string;
  username?: string | null;
  primaryEmail?: string | null;
  name?: string | null;
  avatar?: string | null;
  profile?: { givenName?: string | null; familyName?: string | null } | null;
}

interface LogtoOrganization {
  id?: string;
  name?: string;
  organizationRoles?: Array<{ id?: string; name?: string }>;
}

interface LogtoOrganizationRole {
  id?: string;
  name?: string;
}

function logtoEndpoint(env: Env): string {
  const endpoint = (env.LOGTO_ENDPOINT ?? '').trim().replace(/\/+$/, '');
  if (!endpoint) throw new IdentityError('provider_unavailable', 'LOGTO_ENDPOINT is not configured.');
  return endpoint;
}

function logtoApiBase(env: Env): string {
  return (env.LOGTO_INTERNAL_URL?.trim() || logtoEndpoint(env)).replace(/\/+$/, '');
}

function logtoIssuer(env: Env): string {
  const issuer = (env.LOGTO_ISSUER ?? '').trim().replace(/\/+$/, '');
  return issuer || `${logtoEndpoint(env)}/oidc`;
}

function decodeBase64Url(value: string): Uint8Array {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (item) => item.charCodeAt(0));
}

function asArrayBuffer(value: Uint8Array): ArrayBuffer {
  return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer;
}

function parsePart<T>(value: string): T {
  return JSON.parse(new TextDecoder().decode(decodeBase64Url(value))) as T;
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value) throw new IdentityError('unauthenticated', `Invalid Logto ${name} claim.`);
  return value;
}

function claimRoles(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => {
      if (typeof entry === 'string') return entry;
      if (entry && typeof entry === 'object' && typeof (entry as { name?: unknown }).name === 'string') {
        return (entry as { name: string }).name;
      }
      return '';
    })
    .filter(Boolean);
}

function parseOrganizationClaims(claims: LogtoTokenClaims): WorkspaceMembership[] {
  const result: WorkspaceMembership[] = [];
  // Prefer the Chainlake custom claim when present: it carries names and
  // roles in one object. Logto's built-in `organizations` claim cannot be
  // overridden and only carries IDs.
  const chainlake = claims.chainlake_organizations;
  if (Array.isArray(chainlake)) {
    for (const entry of chainlake) {
      if (!entry || typeof entry !== 'object') continue;
      const org = entry as LogtoOrganizationClaim;
      if (!org.id) continue;
      result.push({ id: org.id, name: org.name || org.id, roles: claimRoles(org.roles) });
    }
    return result;
  }
  if (Array.isArray(claims.organizations)) {
    for (const entry of claims.organizations) {
      if (typeof entry === 'string') {
        result.push({ id: entry, name: entry, roles: [] });
        continue;
      }
      if (entry && typeof entry === 'object') {
        const org = entry as LogtoOrganizationClaim;
        if (!org.id) continue;
        const roles = [
          ...claimRoles(org.roles),
          ...claimRoles(org.organizationRoles)
        ];
        result.push({ id: org.id, name: org.name || org.id, roles });
      }
    }
  }

  // Logto's organization_roles claim is `["<orgId>:<roleName>", ...]`.
  if (Array.isArray(claims.organization_roles)) {
    for (const entry of claims.organization_roles) {
      if (typeof entry !== 'string') continue;
      const separator = entry.indexOf(':');
      if (separator <= 0) continue;
      const orgId = entry.slice(0, separator);
      const role = entry.slice(separator + 1);
      const existing = result.find((org) => org.id === orgId);
      if (existing) existing.roles.push(role);
      else result.push({ id: orgId, name: orgId, roles: [role] });
    }
  }

  return result;
}

interface WorkspaceMembership {
  id: string;
  name: string;
  roles: string[];
}

const discoveryCache = new Map<string, { expiresAt: number; jwksUri: string }>();
const jwksCache = new Map<string, { expiresAt: number; keys: Jwk[] }>();
const managementTokenCache = new Map<string, { token: string; expiresAt: number }>();
const organizationRoleCache = new Map<string, { expiresAt: number; roles: LogtoOrganizationRole[] }>();

async function discoveryJwksUri(env: Env): Promise<string> {
  const issuer = logtoIssuer(env);
  const cached = discoveryCache.get(issuer);
  if (cached && cached.expiresAt > Date.now()) return cached.jwksUri;
  const response = await fetch(`${logtoApiBase(env)}/oidc/.well-known/openid-configuration`, {
    signal: AbortSignal.timeout(5_000)
  });
  if (!response.ok) throw new IdentityError('provider_unavailable', 'Unable to load Logto OIDC discovery.');
  const document = (await response.json()) as { jwks_uri?: string };
  if (!document.jwks_uri) throw new IdentityError('provider_unavailable', 'Logto discovery has no jwks_uri.');
  discoveryCache.set(issuer, { jwksUri: document.jwks_uri, expiresAt: Date.now() + 60 * 60 * 1000 });
  return document.jwks_uri;
}

async function logtoKeys(env: Env): Promise<Jwk[]> {
  const issuer = logtoIssuer(env);
  const cached = jwksCache.get(issuer);
  if (cached && cached.expiresAt > Date.now()) return cached.keys;
  const jwksUri = await discoveryJwksUri(env);
  const response = await fetch(jwksUri, { signal: AbortSignal.timeout(5_000) });
  if (!response.ok) throw new IdentityError('provider_unavailable', 'Unable to load Logto signing keys.');
  const body = (await response.json()) as { keys?: Jwk[] };
  if (!Array.isArray(body.keys)) throw new IdentityError('provider_unavailable', 'Logto JWKS is invalid.');
  jwksCache.set(issuer, { keys: body.keys, expiresAt: Date.now() + 60 * 60 * 1000 });
  return body.keys;
}

async function verifyLogtoToken(env: Env, token: string): Promise<LogtoTokenClaims> {
  const [encodedHeader, encodedPayload, encodedSignature, ...rest] = token.split('.');
  if (!encodedHeader || !encodedPayload || !encodedSignature || rest.length) {
    throw new IdentityError('unauthenticated', 'Missing Logto access token.');
  }
  const header = parsePart<{ alg?: unknown; kid?: unknown }>(encodedHeader);
  if ((header.alg !== 'RS256' && header.alg !== 'ES384') || typeof header.kid !== 'string') {
    throw new IdentityError('unauthenticated', 'Unsupported Logto access token.');
  }
  const claims = parsePart<LogtoTokenClaims>(encodedPayload);
  const issuer = requiredString(claims.iss, 'issuer').replace(/\/+$/, '');
  if (issuer !== logtoIssuer(env)) {
    throw new IdentityError('unauthenticated', 'Logto access token was issued by an untrusted authority.');
  }
  const expiresAt = Number(claims.exp);
  if (!Number.isFinite(expiresAt) || expiresAt <= Math.floor(Date.now() / 1000)) {
    throw new IdentityError('unauthenticated', 'Expired Logto access token.');
  }
  const audience = Array.isArray(claims.aud) ? claims.aud : claims.aud ? [claims.aud] : [];
  const requiredAudience = (env.LOGTO_API_RESOURCE ?? '').trim();
  if (requiredAudience && !audience.includes(requiredAudience)) {
    // Organization tokens use `urn:logto:organization:<id>` as audience.
    const organizationToken = audience.some(
      (value) => typeof value === 'string' && value.startsWith('urn:logto:organization:')
    );
    if (!organizationToken) {
      throw new IdentityError('unauthenticated', 'Logto access token has an unexpected audience.');
    }
  }
  const key = (await logtoKeys(env)).find(
    (candidate) => candidate.kid === header.kid && (candidate.kty === 'RSA' || candidate.kty === 'EC')
  );
  if (!key) throw new IdentityError('unauthenticated', 'Unknown Logto signing key.');
  const isEc = key.kty === 'EC';
  const cryptoKey = await crypto.subtle.importKey(
    'jwk',
    key,
    isEc
      ? { name: 'ECDSA', namedCurve: key.crv === 'P-256' ? 'P-256' : 'P-384' }
      : { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify']
  );
  const valid = await crypto.subtle.verify(
    isEc ? { name: 'ECDSA', hash: key.crv === 'P-256' ? 'SHA-256' : 'SHA-384' } : { name: 'RSASSA-PKCS1-v1_5' },
    cryptoKey,
    asArrayBuffer(decodeBase64Url(encodedSignature)),
    encoder.encode(`${encodedHeader}.${encodedPayload}`)
  );
  if (!valid) throw new IdentityError('unauthenticated', 'Invalid Logto access token signature.');
  return claims;
}

async function managementToken(env: Env): Promise<string> {
  const endpoint = logtoEndpoint(env);
  const clientId = env.LOGTO_MANAGEMENT_CLIENT_ID;
  const clientSecret = env.LOGTO_MANAGEMENT_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new IdentityError('provider_unavailable', 'Logto Management API credentials are not configured.');
  }
  const cacheKey = `${endpoint}|${clientId}`;
  const cached = managementTokenCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.token;
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    resource: (env.LOGTO_MANAGEMENT_RESOURCE || 'https://default.logto.app/api').trim(),
    scope: 'all'
  });
  const response = await fetch(`${logtoApiBase(env)}/oidc/token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${btoa(`${clientId}:${clientSecret}`)}`,
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body,
    signal: AbortSignal.timeout(10_000)
  });
  if (!response.ok) {
    throw new IdentityError('provider_unavailable', `Logto Management token failed (${response.status}).`);
  }
  const payload = (await response.json()) as { access_token?: string; expires_in?: number };
  if (!payload.access_token) {
    throw new IdentityError('provider_unavailable', 'Logto Management token response has no access_token.');
  }
  const ttl = Math.max(30, Number(payload.expires_in ?? 3600) - 60);
  managementTokenCache.set(cacheKey, { token: payload.access_token, expiresAt: Date.now() + ttl * 1000 });
  return payload.access_token;
}

async function managementRequest<T>(
  env: Env,
  path: string,
  init?: { method?: string; body?: unknown }
): Promise<T> {
  const token = await managementToken(env);
  let response: Response;
  try {
    response = await fetch(`${logtoApiBase(env)}${path}`, {
      method: init?.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init?.body === undefined ? {} : { 'Content-Type': 'application/json' })
      },
      body: init?.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(10_000)
    });
  } catch (error) {
    throw new IdentityError('provider_unavailable', 'Unable to reach Logto.', error);
  }
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = undefined;
  }
  if (!response.ok) {
    const message =
      parsed && typeof parsed === 'object' && typeof (parsed as { message?: unknown }).message === 'string'
        ? (parsed as { message: string }).message
        : `Logto request failed (${response.status}).`;
    throw new IdentityError(response.status === 404 ? 'not_found' : 'provider_unavailable', message, parsed);
  }
  return parsed as T;
}

function roleNameForWorkspace(env: Env, role: WorkspaceRole): string {
  if (role === 'owner' || role === 'admin') return env.LOGTO_ORG_ADMIN_ROLE || 'org_admin';
  return env.LOGTO_ORG_MEMBER_ROLE || 'org_member';
}

async function organizationRoles(env: Env): Promise<LogtoOrganizationRole[]> {
  const endpoint = logtoEndpoint(env);
  const cached = organizationRoleCache.get(endpoint);
  if (cached && cached.expiresAt > Date.now()) return cached.roles;
  const roles = await managementRequest<LogtoOrganizationRole[]>(env, '/api/organization-roles');
  organizationRoleCache.set(endpoint, { roles: roles ?? [], expiresAt: Date.now() + 5 * 60 * 1000 });
  return roles ?? [];
}

async function organizationRoleId(env: Env, role: WorkspaceRole): Promise<string> {
  const name = roleNameForWorkspace(env, role);
  const match = (await organizationRoles(env)).find((candidate) => candidate.name === name);
  if (!match?.id) {
    throw new IdentityError('provider_unavailable', `Logto organization role "${name}" is not configured.`);
  }
  return match.id;
}

async function userOrganizations(env: Env, userId: string): Promise<WorkspaceMembership[]> {
  const organizations = await managementRequest<LogtoOrganization[]>(
    env,
    `/api/users/${encodeURIComponent(userId)}/organizations`
  );
  return (organizations ?? []).map((org) => ({
    id: org.id ?? '',
    name: org.name ?? org.id ?? '',
    roles: (org.organizationRoles ?? []).map((role) => role.name ?? '').filter(Boolean)
  }));
}

function toApiRole(role: WorkspaceRole): 'org:admin' | 'org:member' {
  return role === 'owner' || role === 'admin' ? 'org:admin' : 'org:member';
}

function pickActiveWorkspace(
  requestedOrgId: string | null,
  memberships: WorkspaceMembership[]
): { id: string; role: 'org:admin' | 'org:member' } | undefined {
  const chosen = requestedOrgId
    ? memberships.find((membership) => membership.id === requestedOrgId)
    : memberships.length === 1
      ? memberships[0]
      : undefined;
  if (!chosen) return undefined;
  const role = chosen.roles.map(mapWorkspaceRole).sort((left, right) => {
    const order: Record<WorkspaceRole, number> = { owner: 0, admin: 1, member: 2, viewer: 3 };
    return order[left] - order[right];
  })[0] ?? 'member';
  return { id: chosen.id, role: toApiRole(role) };
}

function platformRoleFromClaims(claims: LogtoTokenClaims): 'platform_admin' | 'user' {
  if (claims.platform_admin === true) return 'platform_admin';
  return claimRoles(claims.roles).includes('platform_admin') ? 'platform_admin' : 'user';
}

export class LogtoIdentityProvider implements IdentityProvider {
  readonly kind = 'logto' as const;

  async resolveIdentity(env: Env, request: Request): Promise<Identity> {
    const token = request.headers.get('Authorization')?.replace(/^Bearer\s+/i, '');
    if (!token) throw new IdentityError('unauthenticated', 'Missing Logto access token.');
    const claims = await verifyLogtoToken(env, token);
    const userId = requiredString(claims.sub, 'subject');
    let memberships = parseOrganizationClaims(claims);
    if (memberships.length === 0) {
      memberships = await userOrganizations(env, userId);
    }
    const active = pickActiveWorkspace(request.headers.get('X-Org-Id'), memberships);
    return {
      sub: userId,
      orgId: `user:${userId}`,
      organizationId: active?.id,
      organizationRole: active?.role,
      organizations: memberships.map((membership) => {
        const role = membership.roles.map(mapWorkspaceRole).sort((left, right) => {
          const order: Record<WorkspaceRole, number> = { owner: 0, admin: 1, member: 2, viewer: 3 };
          return order[left] - order[right];
        })[0] ?? 'member';
        return {
          id: membership.id,
          name: membership.name,
          role: toApiRole(role)
        };
      }),
      platformRole: platformRoleFromClaims(claims),
      exp: Number(claims.exp)
    };
  }

  async getUser(env: Env, userId: string): Promise<UserProfile | null> {
    try {
      const user = await managementRequest<LogtoUser>(env, `/api/users/${encodeURIComponent(userId)}`);
      return {
        id: user.id ?? userId,
        email: user.primaryEmail ?? null,
        displayName: user.name ?? user.username ?? null,
        firstName: user.profile?.givenName ?? null,
        lastName: user.profile?.familyName ?? null,
        avatarUrl: user.avatar ?? null,
        emailVerified: Boolean(user.primaryEmail)
      };
    } catch (error) {
      if (error instanceof IdentityError && error.code === 'not_found') return null;
      throw error;
    }
  }

  async createWorkspace(env: Env, input: CreateWorkspaceInput): Promise<{ id: string; name: string }> {
    const created = await managementRequest<{ id?: string; name?: string }>(env, '/api/organizations', {
      method: 'POST',
      body: { name: input.name }
    });
    const id = created.id;
    if (!id) throw new IdentityError('provider_unavailable', 'Logto did not return an organization id.');
    try {
      const roleId = await organizationRoleId(env, input.creatorRole ?? 'admin');
      await managementRequest(env, `/api/organizations/${encodeURIComponent(id)}/users`, {
        method: 'POST',
        body: { userIds: [input.creatorUserId] }
      });
      // Logto's "add members" endpoint does not assign roles; the role
      // assignment is a separate call.
      await managementRequest(
        env,
        `/api/organizations/${encodeURIComponent(id)}/users/${encodeURIComponent(input.creatorUserId)}/roles`,
        { method: 'POST', body: { organizationRoleIds: [roleId] } }
      );
    } catch (error) {
      // Do not leave a half-created workspace behind if the creator grant
      // fails. Best-effort rollback; the original error is still surfaced.
      await managementRequest(env, `/api/organizations/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(
        () => undefined
      );
      throw error;
    }
    return { id, name: created.name ?? input.name };
  }

  async renameWorkspace(env: Env, workspaceId: string, name: string): Promise<void> {
    await managementRequest(env, `/api/organizations/${encodeURIComponent(workspaceId)}`, {
      method: 'PATCH',
      body: { name }
    });
  }

  /**
   * Billing mirror: the gateway DB `organizations.plan` stays the runtime
   * source of truth (single hot-path read, works for both IdPs), and the
   * Logto org's `customData` carries a copy so the plan is visible in the
   * Logto dashboard and future Paddle webhooks have a place to land.
   * Always read-merge-write (never blind-overwrite) so unrelated
   * customData keys survive.
   */
  async getWorkspaceCustomData(
    env: Env,
    workspaceId: string
  ): Promise<Record<string, unknown>> {
    const org = await managementRequest<{ customData?: Record<string, unknown> | null }>(
      env,
      `/api/organizations/${encodeURIComponent(workspaceId)}`
    );
    return { ...(org?.customData ?? {}) };
  }

  async setWorkspaceCustomData(
    env: Env,
    workspaceId: string,
    customData: Record<string, unknown>
  ): Promise<void> {
    await managementRequest(env, `/api/organizations/${encodeURIComponent(workspaceId)}`, {
      method: 'PATCH',
      body: { customData }
    });
  }

  async deleteWorkspace(env: Env, workspaceId: string): Promise<void> {
    await managementRequest(env, `/api/organizations/${encodeURIComponent(workspaceId)}`, {
      method: 'DELETE'
    });
  }

  async listWorkspaceMembers(env: Env, workspaceId: string): Promise<WorkspaceMember[]> {
    const users = await managementRequest<Array<LogtoUser & { organizationRoles?: Array<{ name?: string }> }>>(
      env,
      `/api/organizations/${encodeURIComponent(workspaceId)}/users?page_size=100`
    );
    return (users ?? []).map((user) => ({
      memberId: user.id ?? '',
      userId: user.id ?? '',
      loginName: user.username ?? user.primaryEmail ?? null,
      displayName: user.name ?? user.username ?? null,
      avatarUrl: user.avatar ?? null,
      email: user.primaryEmail ?? null,
      role:
        (user.organizationRoles ?? [])
          .map((role) => mapWorkspaceRole(role.name))
          .sort((left, right) => {
            const order: Record<WorkspaceRole, number> = { owner: 0, admin: 1, member: 2, viewer: 3 };
            return order[left] - order[right];
          })[0] ?? 'member'
    }));
  }

  async addWorkspaceMember(env: Env, input: AddWorkspaceMemberInput): Promise<WorkspaceMember> {
    const email = input.email.trim().toLowerCase();
    const users = await managementRequest<LogtoUser[]>(
      env,
      `/api/users?search=${encodeURIComponent(email)}&page_size=100`
    );
    const matched = (users ?? []).find((user) => (user.primaryEmail ?? '').toLowerCase() === email);
    const roleId = await organizationRoleId(env, input.role);
    if (!matched?.id) {
      // Logto's organization invitation flow sends the invitation email via
      // the configured Email connector and applies the role when accepted.
      await managementRequest(env, '/api/organization-invitations', {
        method: 'POST',
        body: {
          inviterId: input.inviterUserId,
          invitee: email,
          organizationId: input.workspaceId,
          expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
          organizationRoleIds: [roleId],
          messagePayload: { locale: 'en' }
        }
      });
      return {
        memberId: '',
        userId: '',
        loginName: email,
        displayName: email,
        avatarUrl: null,
        email,
        role: input.role
      };
    }
    await managementRequest(env, `/api/organizations/${encodeURIComponent(input.workspaceId)}/users`, {
      method: 'POST',
      body: { userIds: [matched.id] }
    });
    await managementRequest(
      env,
      `/api/organizations/${encodeURIComponent(input.workspaceId)}/users/${encodeURIComponent(matched.id)}/roles`,
      { method: 'PUT', body: { organizationRoleIds: [roleId] } }
    );
    return {
      memberId: matched.id,
      userId: matched.id,
      loginName: matched.username ?? matched.primaryEmail ?? null,
      displayName: matched.name ?? matched.username ?? null,
      avatarUrl: matched.avatar ?? null,
      email: matched.primaryEmail ?? input.email,
      role: input.role
    };
  }

  async updateWorkspaceMemberRole(
    env: Env,
    workspaceId: string,
    memberId: string,
    role: WorkspaceRole
  ): Promise<void> {
    const roleId = await organizationRoleId(env, role);
    await managementRequest(
      env,
      `/api/organizations/${encodeURIComponent(workspaceId)}/users/${encodeURIComponent(memberId)}/roles`,
      { method: 'PUT', body: { organizationRoleIds: [roleId] } }
    );
  }

  async removeWorkspaceMember(env: Env, workspaceId: string, memberId: string): Promise<void> {
    await managementRequest(
      env,
      `/api/organizations/${encodeURIComponent(workspaceId)}/users/${encodeURIComponent(memberId)}`,
      { method: 'DELETE' }
    );
  }

  async listWorkspaceMemberUserIds(
    env: Env,
    workspaceId: string,
    roles?: WorkspaceRole[]
  ): Promise<string[]> {
    const members = await this.listWorkspaceMembers(env, workspaceId);
    return members
      .filter((member) => !roles || roles.length === 0 || roles.includes(member.role))
      .map((member) => member.userId);
  }

  async hasMfa(env: Env, userId: string): Promise<boolean> {
    try {
      const factors = await managementRequest<unknown[]>(
        env,
        `/api/users/${encodeURIComponent(userId)}/mfa-verifications`
      );
      return Array.isArray(factors) && factors.length > 0;
    } catch {
      // Fail open for an availability incident, matching the existing
      // MFA enforcement semantics.
      return true;
    }
  }

  async deleteUser(env: Env, userId: string): Promise<void> {
    await managementRequest(env, `/api/users/${encodeURIComponent(userId)}`, { method: 'DELETE' });
  }

  async updateUserProfile(
    env: Env,
    userId: string,
    input: { displayName?: string; firstName?: string; lastName?: string; avatarUrl?: string }
  ): Promise<void> {
    const profile: Record<string, string> = {};
    if (input.firstName) profile.givenName = input.firstName;
    if (input.lastName) profile.familyName = input.lastName;
    await managementRequest(env, `/api/users/${encodeURIComponent(userId)}`, {
      method: 'PATCH',
      body: {
        ...(input.displayName ? { name: input.displayName } : {}),
        ...(input.avatarUrl ? { avatar: input.avatarUrl } : {}),
        ...(Object.keys(profile).length > 0 ? { profile } : {})
      }
    });
  }

  async verifyPassword(env: Env, userId: string, password: string): Promise<boolean> {
    try {
      await managementRequest(env, `/api/users/${encodeURIComponent(userId)}/password/verify`, {
        method: 'POST',
        body: { password }
      });
      return true;
    } catch (error) {
      if (error instanceof IdentityError && (error.code === 'forbidden' || error.code === 'unauthenticated')) {
        return false;
      }
      throw error;
    }
  }

  async updatePassword(env: Env, userId: string, password: string): Promise<void> {
    await managementRequest(env, `/api/users/${encodeURIComponent(userId)}/password`, {
      method: 'PATCH',
      body: { password }
    });
  }

  async listSessions(env: Env, userId: string) {
    const body = await managementRequest<{
      sessions?: Array<{
        payload?: {
          jti?: string;
          iat?: number;
          exp?: number;
          ip?: string;
          amr?: string[];
          ua?: string;
        };
      }>;
    }>(env, `/api/users/${encodeURIComponent(userId)}/sessions`);
    return (body.sessions ?? [])
      .map((session) => session.payload)
      .filter((payload): payload is NonNullable<typeof payload> => Boolean(payload?.jti))
      .map((payload) => ({
        id: payload.jti!,
        creationDate: payload.iat ? new Date(payload.iat * 1000).toISOString() : undefined,
        expirationDate: payload.exp ? new Date(payload.exp * 1000).toISOString() : undefined,
        ip: payload.ip,
        userAgentDescription: payload.ua,
        verifiedFactors: payload.amr ?? []
      }));
  }

  async revokeSession(env: Env, userId: string, sessionId: string): Promise<void> {
    await managementRequest(
      env,
      `/api/users/${encodeURIComponent(userId)}/sessions/${encodeURIComponent(sessionId)}`,
      { method: 'DELETE' }
    );
  }

  async listMfaVerifications(env: Env, userId: string) {
    const factors = await managementRequest<Array<{ id?: string; type?: string; name?: string }>>(
      env,
      `/api/users/${encodeURIComponent(userId)}/mfa-verifications`
    );
    return (factors ?? [])
      .filter((factor): factor is { id: string; type: string; name?: string } => Boolean(factor.id && factor.type))
      .map((factor) => ({ id: factor.id, type: factor.type, name: factor.name }));
  }

  async createTotp(env: Env, userId: string): Promise<{ secret: string; url?: string }> {
    const created = await managementRequest<{ secret?: string; secretQrCode?: string }>(
      env,
      `/api/users/${encodeURIComponent(userId)}/mfa-verifications`,
      { method: 'POST', body: { type: 'Totp' } }
    );
    if (!created.secret) throw new IdentityError('provider_unavailable', 'Logto did not return a TOTP secret.');
    return { secret: created.secret, url: created.secretQrCode };
  }

  async deleteMfaVerification(env: Env, userId: string, verificationId: string): Promise<void> {
    await managementRequest(
      env,
      `/api/users/${encodeURIComponent(userId)}/mfa-verifications/${encodeURIComponent(verificationId)}`,
      { method: 'DELETE' }
    );
  }

  async listAuditLogs(env: Env, limit: number) {
    const logs = await managementRequest<Array<{
      id?: string;
      key?: string;
      createdAt?: string;
      payload?: { userId?: string; applicationId?: string; requestId?: string } & Record<string, unknown>;
    }>>(env, `/api/logs?page_size=${Math.min(Math.max(limit, 1), 100)}`);
    return (logs ?? [])
      .filter((log): log is { id: string; key: string; createdAt: string; payload?: { userId?: string; applicationId?: string; requestId?: string } & Record<string, unknown> } =>
        Boolean(log.id && log.key && log.createdAt)
      )
      .map((log) => ({
        id: log.id,
        key: log.key,
        userId: log.payload?.userId,
        applicationId: log.payload?.applicationId,
        createdAt: log.createdAt,
        payload: log.payload
      }));
  }

  async getPlatformRole(env: Env, userId: string): Promise<'platform_admin' | 'user'> {
    try {
      const roles = await managementRequest<LogtoOrganizationRole[]>(
        env,
        `/api/users/${encodeURIComponent(userId)}/roles`
      );
      return (roles ?? []).some((role) => role.name === 'platform_admin') ? 'platform_admin' : 'user';
    } catch {
      return 'user';
    }
  }
}
