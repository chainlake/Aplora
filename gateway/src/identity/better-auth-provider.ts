import type { Env, Identity } from '../types';
import { authBaseURL, GATEWAY_API_RESOURCE } from '../auth/better-auth';
import type {
  AddWorkspaceMemberInput,
  CreateWorkspaceInput,
  IdentityProvider,
  ProviderMfaVerification,
  ProviderSession,
  UserProfile,
  WorkspaceMember,
  WorkspaceRole
} from './types';
import { IdentityError, mapWorkspaceRole } from './types';

const encoder = new TextEncoder();

interface Jwk extends JsonWebKey {
  kid?: string;
}

interface BetterAuthTokenClaims {
  iss?: unknown;
  sub?: unknown;
  aud?: unknown;
  exp?: unknown;
  iat?: unknown;
  client_id?: unknown;
}

interface MembershipRow {
  org_id: string;
  role: string;
  display_name: string | null;
}

interface BetterAuthUserRow {
  id: string;
  name: string;
  email: string;
  image: string | null;
  emailVerified: boolean | number | null;
}

const discoveryCache = new Map<string, { expiresAt: number; jwksUri: string }>();
const jwksCache = new Map<string, { expiresAt: number; keys: Jwk[] }>();

/** Public issuer URL — the browser-facing baseURL (same-origin via proxy). */
export function betterAuthIssuer(env: Env): string {
  return authBaseURL(env).replace(/\/+$/, '');
}

/** Server-side URL for fetching this gateway's own discovery/JWKS (no proxy hop). */
function internalBase(env: Env): string {
  const port = Number(process.env.PORT ?? 8080);
  return `http://127.0.0.1:${port}/api/auth`;
}

function decodeBase64Url(value: string): Uint8Array {
  const padded =
    value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (item) => item.charCodeAt(0));
}

function parsePart<T>(value: string): T {
  return JSON.parse(new TextDecoder().decode(decodeBase64Url(value))) as T;
}

function asArrayBuffer(view: Uint8Array): ArrayBuffer {
  return view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength) as ArrayBuffer;
}

async function discoveryJwksUri(env: Env): Promise<string> {
  const issuer = betterAuthIssuer(env);
  const cached = discoveryCache.get(issuer);
  if (cached && cached.expiresAt > Date.now()) return cached.jwksUri;
  const response = await fetch(`${internalBase(env)}/.well-known/openid-configuration`, {
    signal: AbortSignal.timeout(5000)
  });
  if (!response.ok)
    throw new IdentityError('provider_unavailable', 'Better Auth discovery is unavailable.');
  const document = (await response.json()) as { jwks_uri?: string };
  if (!document.jwks_uri)
    throw new IdentityError('provider_unavailable', 'Better Auth discovery has no jwks_uri.');
  discoveryCache.set(issuer, {
    jwksUri: document.jwks_uri,
    expiresAt: Date.now() + 60 * 60 * 1000
  });
  return document.jwks_uri;
}

async function issuerKeys(env: Env): Promise<Jwk[]> {
  const issuer = betterAuthIssuer(env);
  const cached = jwksCache.get(issuer);
  if (cached && cached.expiresAt > Date.now()) return cached.keys;
  const jwksUri = await discoveryJwksUri(env);
  // jwks_uri in the discovery doc is browser-facing; rewrite to the
  // loopback base so verification needs no proxy round-trip.
  const path = new URL(jwksUri).pathname;
  const response = await fetch(`http://127.0.0.1:${Number(process.env.PORT ?? 8080)}${path}`, {
    signal: AbortSignal.timeout(5000)
  });
  if (!response.ok)
    throw new IdentityError('provider_unavailable', 'Better Auth JWKS is unavailable.');
  const body = (await response.json()) as { keys?: Jwk[] };
  if (!Array.isArray(body.keys))
    throw new IdentityError('provider_unavailable', 'Better Auth JWKS is invalid.');
  jwksCache.set(issuer, { keys: body.keys, expiresAt: Date.now() + 60 * 60 * 1000 });
  return body.keys;
}

async function importKey(jwk: Jwk): Promise<CryptoKey> {
  if (jwk.kty === 'OKP' && (jwk.crv === 'Ed25519' || !jwk.crv)) {
    return crypto.subtle.importKey('jwk', jwk, { name: 'Ed25519' }, false, ['verify']);
  }
  if (jwk.kty === 'EC') {
    const namedCurve = jwk.crv === 'P-384' ? 'P-384' : jwk.crv === 'P-521' ? 'P-521' : 'P-256';
    return crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve }, false, ['verify']);
  }
  return crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify']
  );
}

function tokenAlgorithm(headerAlg: unknown, jwk: Jwk): { name: string; hash?: unknown } | null {
  const alg = typeof headerAlg === 'string' ? headerAlg : '';
  if ((alg === 'EdDSA' || alg === 'Ed25519') && jwk.kty === 'OKP') return { name: 'Ed25519' };
  if (alg.startsWith('ES') && jwk.kty === 'EC') return { name: 'ECDSA', hash: 'SHA-256' };
  if (alg.startsWith('RS') && jwk.kty === 'RSA') return { name: 'RSASSA-PKCS1-v1_5' };
  return null;
}

async function verifyToken(env: Env, token: string): Promise<BetterAuthTokenClaims> {
  const [encodedHeader, encodedPayload, encodedSignature, ...rest] = token.split('.');
  if (!encodedHeader || !encodedPayload || !encodedSignature || rest.length || !token) {
    throw new IdentityError('unauthenticated', 'Missing Better Auth access token.');
  }
  const header = parsePart<{ alg?: unknown; kid?: unknown }>(encodedHeader);
  const claims = parsePart<BetterAuthTokenClaims>(encodedPayload);
  if (typeof header.kid !== 'string' || typeof header.alg !== 'string') {
    throw new IdentityError('unauthenticated', 'Unsupported Better Auth access token.');
  }
  const issuer = betterAuthIssuer(env);
  if (claims.iss !== issuer)
    throw new IdentityError('unauthenticated', 'Token was issued by an untrusted issuer.');
  const aud = claims.aud;
  const audiences = Array.isArray(aud) ? aud : [aud];
  if (!audiences.includes(GATEWAY_API_RESOURCE)) {
    throw new IdentityError(
      'unauthenticated',
      'Token was not issued for the Gateway API (missing resource audience).'
    );
  }
  const userId = typeof claims.sub === 'string' && claims.sub ? claims.sub : null;
  if (!userId) throw new IdentityError('unauthenticated', 'Token has no subject.');
  const expiresAt = Number(claims.exp);
  if (!Number.isFinite(expiresAt) || expiresAt <= Math.floor(Date.now() / 1000)) {
    throw new IdentityError('unauthenticated', 'Better Auth access token is expired.');
  }
  const keys = await issuerKeys(env);
  const jwk = keys.find((key) => key.kid === header.kid);
  if (!jwk) throw new IdentityError('unauthenticated', 'Unknown Better Auth signing key.');
  const algo = tokenAlgorithm(header.alg, jwk);
  if (!algo) throw new IdentityError('unauthenticated', 'Unsupported Better Auth token algorithm.');
  const key = await importKey(jwk);
  const data = encoder.encode(`${encodedHeader}.${encodedPayload}`);
  const valid = await crypto.subtle.verify(
    algo as AlgorithmIdentifier,
    key,
    asArrayBuffer(decodeBase64Url(encodedSignature)),
    data
  );
  if (!valid)
    throw new IdentityError('unauthenticated', 'Invalid Better Auth access token signature.');
  return claims;
}

function toApiRole(role: WorkspaceRole): 'org:admin' | 'org:member' {
  return role === 'owner' || role === 'admin' ? 'org:admin' : 'org:member';
}

/**
 * The `organizationRole` value every downstream gate compares against
 * ('org:admin' / 'org:member'). Raw membership rows carry workspace roles
 * ('owner' | 'admin' | ...); passing those through unmapped locked real
 * org admins out with "Organization administrator access required."
 * Exported for tests.
 */
export function resolveOrgApiRole(rawRole: string | undefined | null): 'org:admin' | 'org:member' {
  return toApiRole(mapWorkspaceRole(rawRole));
}

async function membershipsOf(env: Env, userId: string): Promise<MembershipRow[]> {
  const result = await env.DB.prepare(
    `SELECT m.org_id, m.role, o.display_name
     FROM organization_memberships m
     JOIN organizations o ON o.id = m.org_id
     WHERE m.user_id = ?
     ORDER BY o.created_at ASC`
  )
    .bind(userId)
    .all<MembershipRow>();
  return result.results ?? [];
}

function pickActive(
  requestedOrgId: string | null,
  memberships: MembershipRow[]
): MembershipRow | undefined {
  if (requestedOrgId) {
    const exact = memberships.find((m) => m.org_id === requestedOrgId);
    if (exact) return exact;
  }
  if (memberships.length === 1) return memberships[0];
  return undefined;
}

export class BetterAuthIdentityProvider implements IdentityProvider {
  readonly kind = 'better-auth' as const;

  async resolveIdentity(env: Env, request: Request): Promise<Identity> {
    const token = request.headers.get('Authorization')?.replace(/^Bearer\s+/i, '');
    if (!token) throw new IdentityError('unauthenticated', 'Missing Better Auth access token.');
    const claims = await verifyToken(env, token);
    const userId = String(claims.sub);
    const memberships = await membershipsOf(env, userId);
    const active = pickActive(request.headers.get('X-Org-Id'), memberships);
    return {
      sub: userId,
      orgId: `user:${userId}`,
      organizationId: active?.org_id,
      // toApiRole (not the raw WorkspaceRole): every downstream gate
      // compares against 'org:admin' / 'org:member'. The raw workspace
      // role ('admin') failed those gates and locked real org admins out
      // with "Organization administrator access required."
      organizationRole: active ? resolveOrgApiRole(active.role) : undefined,
      organizations: memberships.map((m) => ({
        id: m.org_id,
        name: m.display_name ?? undefined,
        role: toApiRole(mapWorkspaceRole(m.role))
      })),
      // No platform tier: org admins are the top of the hierarchy.
      // platformRole stays 'user' for every identity; the removed
      // PLATFORM_ADMIN_EMAILS allowlist has no replacement.
      platformRole: 'user',
      exp: Number(claims.exp)
    };
  }

  async getUser(env: Env, userId: string): Promise<UserProfile | null> {
    const row = await env.DB.prepare(
      'SELECT id, name, email, image, "emailVerified" FROM "user" WHERE id = ?'
    )
      .bind(userId)
      .first<BetterAuthUserRow>();
    if (!row) return null;
    return {
      id: row.id,
      email: row.email ?? null,
      displayName: row.name ?? null,
      firstName: null,
      lastName: null,
      avatarUrl: row.image ?? null,
      emailVerified: Boolean(row.emailVerified)
    };
  }

  async createWorkspace(
    env: Env,
    input: CreateWorkspaceInput
  ): Promise<{ id: string; name: string }> {
    const id = `org_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO organizations (id, display_name, created_by, created_at, updated_at, is_personal, personal_email, plan)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'free')`
    )
      .bind(
        id,
        input.name,
        input.creatorUserId,
        now,
        now,
        input.isPersonal ? 1 : 0,
        input.personalEmail ?? null
      )
      .run();
    await env.DB.prepare(
      'INSERT INTO organization_memberships (user_id, org_id, role, created_at) VALUES (?, ?, ?, ?)'
    )
      .bind(input.creatorUserId, id, input.creatorRole ?? 'owner', now)
      .run();
    return { id, name: input.name };
  }

  async renameWorkspace(env: Env, workspaceId: string, name: string): Promise<void> {
    await env.DB.prepare('UPDATE organizations SET display_name = ?, updated_at = ? WHERE id = ?')
      .bind(name, new Date().toISOString(), workspaceId)
      .run();
  }

  async deleteWorkspace(env: Env, workspaceId: string): Promise<void> {
    const { cascadeDeleteOrgData } = await import('../api/org-admin');
    await cascadeDeleteOrgData(env, workspaceId);
    await env.DB.prepare('DELETE FROM organization_memberships WHERE org_id = ?')
      .bind(workspaceId)
      .run();
    await env.DB.prepare('DELETE FROM organizations WHERE id = ?').bind(workspaceId).run();
  }

  async listWorkspaceMembers(env: Env, workspaceId: string): Promise<WorkspaceMember[]> {
    const result = await env.DB.prepare(
      `SELECT m.user_id, m.role, u.name, u.email, u.image
       FROM organization_memberships m
       LEFT JOIN "user" u ON u.id = m.user_id
       WHERE m.org_id = ?
       ORDER BY m.created_at ASC`
    )
      .bind(workspaceId)
      .all<{
        user_id: string;
        role: string;
        name: string | null;
        email: string | null;
        image: string | null;
      }>();
    return (result.results ?? []).map((row) => ({
      memberId: row.user_id,
      userId: row.user_id,
      loginName: row.email,
      displayName: row.name,
      avatarUrl: row.image,
      email: row.email,
      role: mapWorkspaceRole(row.role)
    }));
  }

  async addWorkspaceMember(env: Env, input: AddWorkspaceMemberInput): Promise<WorkspaceMember> {
    const user = await env.DB.prepare(
      'SELECT id, name, email, image FROM "user" WHERE lower(email) = lower(?)'
    )
      .bind(input.email)
      .first<{ id: string; name: string | null; email: string; image: string | null }>();
    if (!user) {
      throw new IdentityError(
        'not_found',
        'No account uses that email yet — ask them to sign up first, then add them.'
      );
    }
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO organization_memberships (user_id, org_id, role, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (user_id, org_id) DO UPDATE SET role = EXCLUDED.role`
    )
      .bind(user.id, input.workspaceId, input.role, now)
      .run();
    return {
      memberId: user.id,
      userId: user.id,
      loginName: user.email,
      displayName: user.name,
      avatarUrl: user.image,
      email: user.email,
      role: input.role
    };
  }

  async updateWorkspaceMemberRole(
    env: Env,
    workspaceId: string,
    memberId: string,
    role: WorkspaceRole
  ): Promise<void> {
    await env.DB.prepare(
      'UPDATE organization_memberships SET role = ? WHERE org_id = ? AND user_id = ?'
    )
      .bind(role, workspaceId, memberId)
      .run();
  }

  async removeWorkspaceMember(env: Env, workspaceId: string, memberId: string): Promise<void> {
    await env.DB.prepare('DELETE FROM organization_memberships WHERE org_id = ? AND user_id = ?')
      .bind(workspaceId, memberId)
      .run();
  }

  async listWorkspaceMemberUserIds(
    env: Env,
    workspaceId: string,
    roles?: WorkspaceRole[]
  ): Promise<string[]> {
    const result =
      roles && roles.length > 0
        ? await env.DB.prepare(
            `SELECT user_id FROM organization_memberships WHERE org_id = ? AND role IN (${roles.map(() => '?').join(',')})`
          )
            .bind(workspaceId, ...roles)
            .all<{ user_id: string }>()
        : await env.DB.prepare('SELECT user_id FROM organization_memberships WHERE org_id = ?')
            .bind(workspaceId)
            .all<{ user_id: string }>();
    return (result.results ?? []).map((row) => row.user_id);
  }

  async getPlatformRole(_env: Env, _userId: string): Promise<'user'> {
    // Retired: the platform tier was removed. Always 'user'.
    return 'user';
  }

  async hasMfa(): Promise<boolean> {
    // No second-factor plugin is enabled: users never have enrolled factors,
    // so enforcement gates that check this simply pass. Revisit if MFA
    // (TOTP/passkey-as-second-factor) is enabled later.
    return false;
  }

  async deleteUser(env: Env, userId: string): Promise<void> {
    await env.DB.prepare('DELETE FROM organization_memberships WHERE user_id = ?')
      .bind(userId)
      .run();
    await env.DB.prepare('DELETE FROM "user" WHERE id = ?').bind(userId).run();
  }

  async updateUserProfile(
    env: Env,
    userId: string,
    input: { displayName?: string; firstName?: string; lastName?: string; avatarUrl?: string }
  ): Promise<void> {
    const name =
      input.displayName ??
      ([input.firstName, input.lastName].filter(Boolean).join(' ') || undefined);
    if (name !== undefined) {
      await env.DB.prepare('UPDATE "user" SET name = ? WHERE id = ?').bind(name, userId).run();
    }
    if (input.avatarUrl !== undefined) {
      await env.DB.prepare('UPDATE "user" SET image = ? WHERE id = ?')
        .bind(input.avatarUrl, userId)
        .run();
    }
  }

  async verifyPassword(env: Env, userId: string, password: string): Promise<boolean> {
    const { verifyPassword } = await import('better-auth/crypto');
    const row = await env.DB.prepare(
      `SELECT password FROM account WHERE "userId" = ? AND "providerId" = 'credential'`
    )
      .bind(userId)
      .first<{ password: string | null }>();
    if (!row?.password) return false;
    try {
      return await verifyPassword({ hash: row.password, password });
    } catch {
      return false;
    }
  }

  async updatePassword(env: Env, userId: string, password: string): Promise<void> {
    const { hashPassword } = await import('better-auth/crypto');
    const hash = await hashPassword(password);
    const updated = await env.DB.prepare(
      `UPDATE account SET password = ?, "updatedAt" = CURRENT_TIMESTAMP WHERE "userId" = ? AND "providerId" = 'credential'`
    )
      .bind(hash, userId)
      .run();
    void updated;
  }

  async listSessions(env: Env, userId: string): Promise<ProviderSession[]> {
    const result = await env.DB.prepare(
      `SELECT id, "expiresAt", "createdAt", "ipAddress", "userAgent" FROM session WHERE "userId" = ? ORDER BY "createdAt" DESC`
    )
      .bind(userId)
      .all<{
        id: string;
        expiresAt: string;
        createdAt: string;
        ipAddress: string | null;
        userAgent: string | null;
      }>();
    return (result.results ?? []).map((row) => ({
      id: row.id,
      creationDate: row.createdAt,
      expirationDate: row.expiresAt,
      ip: row.ipAddress ?? undefined,
      userAgentDescription: row.userAgent ?? undefined,
      verifiedFactors: ['password']
    }));
  }

  async revokeSession(env: Env, userId: string, sessionId: string): Promise<void> {
    await env.DB.prepare('DELETE FROM session WHERE id = ? AND "userId" = ?')
      .bind(sessionId, userId)
      .run();
  }

  async listMfaVerifications(): Promise<ProviderMfaVerification[]> {
    return [];
  }

  async createTotp(): Promise<{ secret: string; url?: string }> {
    throw new IdentityError(
      'not_supported',
      'MFA enrollment is not enabled on the better-auth provider yet.'
    );
  }

  async deleteMfaVerification(): Promise<void> {
    throw new IdentityError(
      'not_supported',
      'MFA enrollment is not enabled on the better-auth provider yet.'
    );
  }

  async listAuditLogs(): Promise<
    Array<{
      id: string;
      key: string;
      userId?: string;
      applicationId?: string;
      createdAt: string;
      payload?: unknown;
    }>
  > {
    // No provider-side audit trail is stored for better-auth identities;
    // gateway-side audit (permission_audit_log) remains the record.
    return [];
  }

  async getWorkspaceCustomData(env: Env, workspaceId: string): Promise<Record<string, unknown>> {
    const row = await env.DB.prepare('SELECT custom_data FROM organizations WHERE id = ?')
      .bind(workspaceId)
      .first<{ custom_data: string | null }>();
    if (!row?.custom_data) return {};
    try {
      return JSON.parse(row.custom_data) as Record<string, unknown>;
    } catch {
      return {};
    }
  }

  async setWorkspaceCustomData(
    env: Env,
    workspaceId: string,
    customData: Record<string, unknown>
  ): Promise<void> {
    await env.DB.prepare('UPDATE organizations SET custom_data = ?, updated_at = ? WHERE id = ?')
      .bind(JSON.stringify(customData), new Date().toISOString(), workspaceId)
      .run();
  }
}
