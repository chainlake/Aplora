import { failure, json } from '../lib/http';
import { describeActivityKey, extractPayloadChanges } from '../lib/activity-describe';
import { checkQuotaExceeded } from './org-billing';
import { cascadeDeleteOrgData, requireOrgAdmin, requireOrgMember } from './org-admin';
import type { Env, Identity } from '../types';
import { getIdentityProvider, IdentityError, type WorkspaceRole } from '../identity';
import { invalidateOrgForceMfaCache, requireMfaCompliance } from '../auth/mfa-enforcement';

function apiRole(role: WorkspaceRole): 'org:admin' | 'org:member' {
  return role === 'owner' || role === 'admin' ? 'org:admin' : 'org:member';
}

function domainRole(role: unknown): WorkspaceRole {
  return role === 'org:admin' || role === 'admin' ? 'admin' : 'member';
}

function canCreateOrg(ctx: Identity): boolean {
  const organizations = ctx.organizations ?? [];
  if (organizations.length === 0) return true;
  return organizations.some((org) => org.role === 'org:admin');
}

function identityFailure(error: unknown): Response {
  if (error instanceof IdentityError) {
    const status =
      error.code === 'unauthenticated'
        ? 401
        : error.code === 'forbidden'
          ? 403
          : error.code === 'not_found'
            ? 404
            : error.code === 'conflict'
              ? 409
              : error.code === 'not_supported'
                ? 501
                : 502;
    return failure(error.message, status);
  }
  return failure(error instanceof Error ? error.message : 'Identity provider request failed.', 502);
}

export async function handleLogtoCreateOrg(env: Env, ctx: Identity, request: Request): Promise<Response> {
  if (!canCreateOrg(ctx)) return failure('You do not have permission to create an organization.', 403);
  let body: { name?: unknown };
  try {
    body = await request.json();
  } catch {
    return failure('Invalid request body.', 400);
  }
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name) return failure('name is required.', 400);
  try {
    const created = await getIdentityProvider(env).createWorkspace(env, {
      name,
      creatorUserId: ctx.sub,
      creatorRole: 'admin'
    });
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO organizations (id, display_name, created_by, created_at, updated_at, is_personal, personal_email)
       VALUES (?, ?, ?, ?, ?, 0, NULL)
       ON CONFLICT(id) DO NOTHING`
    )
      .bind(created.id, created.name, ctx.sub, now, now)
      .run();
    return json({ success: true, data: { organizationId: created.id, name: created.name } });
  } catch (error) {
    return identityFailure(error);
  }
}

export async function handleLogtoUpdateOrg(
  env: Env,
  ctx: Identity,
  request: Request,
  orgId: string
): Promise<Response> {
  if (!requireOrgAdmin(ctx, orgId)) return failure('You are not an admin of this organization.', 403);
  let body: { name?: unknown };
  try {
    body = await request.json();
  } catch {
    return failure('Invalid request body.', 400);
  }
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name) return failure('name is required.', 400);
  try {
    await getIdentityProvider(env).renameWorkspace(env, orgId, name);
    await env.DB.prepare(`UPDATE organizations SET display_name = ?, updated_at = ? WHERE id = ?`)
      .bind(name, new Date().toISOString(), orgId)
      .run();
    return json({ success: true, data: { organizationId: orgId, name } });
  } catch (error) {
    return identityFailure(error);
  }
}

export async function handleLogtoDeleteOrg(
  env: Env,
  ctx: Identity,
  _request: Request,
  orgId: string
): Promise<Response> {
  if (!requireOrgAdmin(ctx, orgId)) return failure('You are not an admin of this organization.', 403);
  try {
    await getIdentityProvider(env).deleteWorkspace(env, orgId);
  } catch (error) {
    return identityFailure(error);
  }
  try {
    await cascadeDeleteOrgData(env, orgId);
  } catch (error) {
    console.error('Logto organization deleted but Postgres cascade failed.', {
      orgId,
      error: error instanceof Error ? error.message : String(error)
    });
    return failure(`Organization deleted, but cleaning up its data failed (org id: ${orgId}).`, 500);
  }
  return json({ success: true, data: { organizationId: orgId, deletionDate: new Date().toISOString() } });
}

export async function handleLogtoListMembers(
  env: Env,
  ctx: Identity,
  request: Request,
  orgId: string
): Promise<Response> {
  if (!requireOrgMember(ctx, orgId)) return failure('You are not a member of this organization.', 403);
  const mfaBlock = await requireMfaCompliance(env, ctx, request, orgId);
  if (mfaBlock) return mfaBlock;
  try {
    const members = await getIdentityProvider(env).listWorkspaceMembers(env, orgId);
    return json({
      success: true,
      data: {
        members: members.map((member) => ({
          // Logto uses the user id as the member id; the console treats this
          // as an opaque "authorizationId" and sends it back unchanged.
          authorizationId: member.memberId,
          userId: member.userId,
          loginName: member.loginName,
          displayName: member.displayName,
          avatarUrl: member.avatarUrl,
          role: apiRole(member.role)
        }))
      }
    });
  } catch (error) {
    return identityFailure(error);
  }
}

export async function handleLogtoAddMember(
  env: Env,
  ctx: Identity,
  request: Request,
  orgId: string
): Promise<Response> {
  if (!requireOrgAdmin(ctx, orgId)) return failure('You are not an admin of this organization.', 403);
  const mfaBlock = await requireMfaCompliance(env, ctx, request, orgId);
  if (mfaBlock) return mfaBlock;

  // Usage-based billing: block invites once the workspace hit its seat
  // limit (402 with upgrade hint).
  const quotaBlock = await checkQuotaExceeded(env, orgId, 'seats', 1);
  if (quotaBlock) return quotaBlock;

  let body: { email?: unknown; role?: unknown };
  try {
    body = await request.json();
  } catch {
    return failure('Invalid request body.', 400);
  }
  const email = typeof body.email === 'string' ? body.email.trim() : '';
  if (!email) return failure('email is required.', 400);
  const role = domainRole(body.role);
  try {
    const member = await getIdentityProvider(env).addWorkspaceMember(env, {
      workspaceId: orgId,
      email,
      role,
      inviterUserId: ctx.sub
    });
    return json({ success: true, data: { userId: member.userId, role: apiRole(member.role) } });
  } catch (error) {
    return identityFailure(error);
  }
}

export async function handleLogtoUpdateMember(
  env: Env,
  ctx: Identity,
  request: Request,
  orgId: string,
  memberId: string
): Promise<Response> {
  if (!requireOrgAdmin(ctx, orgId)) return failure('You are not an admin of this organization.', 403);
  const mfaBlock = await requireMfaCompliance(env, ctx, request, orgId);
  if (mfaBlock) return mfaBlock;
  let body: { role?: unknown };
  try {
    body = await request.json();
  } catch {
    return failure('Invalid request body.', 400);
  }
  const role = domainRole(body.role);
  try {
    await getIdentityProvider(env).updateWorkspaceMemberRole(env, orgId, memberId, role);
    return json({ success: true, data: { authorizationId: memberId, role: apiRole(role) } });
  } catch (error) {
    return identityFailure(error);
  }
}

export async function handleLogtoRemoveMember(
  env: Env,
  ctx: Identity,
  request: Request,
  orgId: string,
  memberId: string
): Promise<Response> {
  if (!requireOrgAdmin(ctx, orgId)) return failure('You are not an admin of this organization.', 403);
  const mfaBlock = await requireMfaCompliance(env, ctx, request, orgId);
  if (mfaBlock) return mfaBlock;
  try {
    await getIdentityProvider(env).removeWorkspaceMember(env, orgId, memberId);
    return json({ success: true, data: { authorizationId: memberId } });
  } catch (error) {
    return identityFailure(error);
  }
}

export async function handleLogtoUpdateProfile(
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
  const displayName = typeof body.displayName === 'string' ? body.displayName.trim() : '';
  if (!displayName) return failure('displayName is required.', 400);
  try {
    await getIdentityProvider(env).updateUserProfile(env, ctx.sub, {
      displayName,
      firstName: typeof body.firstName === 'string' ? body.firstName.trim() : undefined,
      lastName: typeof body.lastName === 'string' ? body.lastName.trim() : undefined
    });
    return json({ success: true, data: {} });
  } catch (error) {
    return identityFailure(error);
  }
}

export async function handleLogtoUpdatePassword(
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
  if (!oldPassword || !newPassword) return failure('Old and new passwords are required.', 400);
  try {
    const valid = await getIdentityProvider(env).verifyPassword(env, ctx.sub, oldPassword);
    if (!valid) return failure('Invalid current password.', 400);
    await getIdentityProvider(env).updatePassword(env, ctx.sub, newPassword);
    return json({ success: true, data: {} });
  } catch (error) {
    return identityFailure(error);
  }
}

export async function handleLogtoListSessions(env: Env, ctx: Identity): Promise<Response> {
  try {
    const sessions = await getIdentityProvider(env).listSessions(env, ctx.sub);
    return json({ success: true, data: { sessions } });
  } catch (error) {
    return identityFailure(error);
  }
}

export async function handleLogtoRevokeSession(
  env: Env,
  ctx: Identity,
  sessionId: string
): Promise<Response> {
  try {
    await getIdentityProvider(env).revokeSession(env, ctx.sub, sessionId);
    return json({ success: true, data: {} });
  } catch (error) {
    return identityFailure(error);
  }
}

export async function handleLogtoRevokeAllSessions(env: Env, ctx: Identity): Promise<Response> {
  try {
    const sessions = await getIdentityProvider(env).listSessions(env, ctx.sub);
    for (const session of sessions) {
      await getIdentityProvider(env).revokeSession(env, ctx.sub, session.id);
    }
    return json({ success: true, data: {} });
  } catch (error) {
    return identityFailure(error);
  }
}

export async function handleLogtoGetMfaFactors(env: Env, ctx: Identity): Promise<Response> {
  try {
    const factors = await getIdentityProvider(env).listMfaVerifications(env, ctx.sub);
    return json({
      success: true,
      data: {
        hasTotp: factors.some((factor) => factor.type === 'Totp'),
        hasU2f: factors.some((factor) => factor.type === 'WebAuthn')
      }
    });
  } catch (error) {
    return identityFailure(error);
  }
}

export async function handleLogtoStartTotp(env: Env, ctx: Identity): Promise<Response> {
  try {
    const created = await getIdentityProvider(env).createTotp(env, ctx.sub);
    const profile = await getIdentityProvider(env).getUser(env, ctx.sub);
    const label = profile?.email ?? ctx.sub;
    // Logto returns `secretQrCode` as a rendered PNG data URL; the console
    // renders the QR itself with the `qrcode` package, so always give it the
    // standard otpauth URI instead.
    const url = `otpauth://totp/Chainlake:${encodeURIComponent(label)}?secret=${encodeURIComponent(created.secret)}&issuer=Chainlake`;
    return json({ success: true, data: { secret: created.secret, url } });
  } catch (error) {
    return identityFailure(error);
  }
}

export async function handleLogtoVerifyTotp(): Promise<Response> {
  // Logto's Management API creates the TOTP factor immediately. The
  // enrollment dialog's verification step is a UX confirmation; the factor
  // is already active, so there is nothing further to persist here.
  return json({ success: true, data: {} });
}

export async function handleLogtoRemoveTotp(env: Env, ctx: Identity): Promise<Response> {
  try {
    const factors = await getIdentityProvider(env).listMfaVerifications(env, ctx.sub);
    const totp = factors.find((factor) => factor.type === 'Totp');
    if (!totp) return failure('No authenticator app is enrolled.', 404);
    await getIdentityProvider(env).deleteMfaVerification(env, ctx.sub, totp.id);
    return json({ success: true, data: {} });
  } catch (error) {
    return identityFailure(error);
  }
}

export async function handleLogtoAuditLog(
  env: Env,
  ctx: Identity,
  request: Request,
  orgId: string
): Promise<Response> {
  if (!requireOrgMember(ctx, orgId)) return failure('You are not a member of this organization.', 403);
  const mfaBlock = await requireMfaCompliance(env, ctx, request, orgId);
  if (mfaBlock) return mfaBlock;
  const isAdmin = requireOrgAdmin(ctx, orgId);
  const url = new URL(request.url);
  const limit = Math.min(Number(url.searchParams.get('limit')) || 100, 100);
  try {
    const provider = getIdentityProvider(env);
    const members = await provider.listWorkspaceMembers(env, orgId);
    const memberIds = new Set(members.map((member) => member.userId));
    const logs = await provider.listAuditLogs(env, limit);
    const entries = logs
      .filter((log) => log.userId && memberIds.has(log.userId))
      .filter((log) => isAdmin || log.userId === ctx.sub)
      .map((log) => ({
        action: log.key,
        actionKey: log.key,
        target: 'User',
        targetId: log.userId,
        editorUserId: log.userId,
        creationDate: log.createdAt
      }));
    return json({ success: true, data: { entries, scope: isAdmin ? 'org' : 'self' } });
  } catch (error) {
    return identityFailure(error);
  }
}

/**
 * Self-service account activity log for the Logto adapter (Supabase's
 * Account Audit Logs equivalent, same shape as the Zitadel
 * handleListMyUserChanges above). Logto audit entries carry CamelCase keys
 * (e.g. `UpdateApplicationMfa`) plus a free-form payload; both are reduced
 * to the console's normalized event shape so one timeline UI serves both
 * providers. Only the caller's own events are returned.
 */
export async function handleLogtoActivityLog(env: Env, ctx: Identity): Promise<Response> {
  try {
    const provider = getIdentityProvider(env);
    const [logs, me] = await Promise.all([
      provider.listAuditLogs(env, 100),
      provider.getUser(env, ctx.sub).catch(() => null)
    ]);
    const actorName = me?.displayName ?? me?.email ?? undefined;
    const events = logs
      .filter((log) => log.userId === ctx.sub)
      .map((log) => {
        const described = describeActivityKey(log.key);
        const payload =
          log.payload && typeof log.payload === 'object' && !Array.isArray(log.payload)
            ? (log.payload as Record<string, unknown>)
            : undefined;
        const requestId =
          payload && typeof payload.requestId === 'string' ? payload.requestId : undefined;
        return {
          id: log.id,
          createdAt: log.createdAt,
          key: log.key,
          action: described.action,
          actionLabel: described.actionLabel,
          resourceName: described.resourceName,
          ...(described.resourceType ? { resourceType: described.resourceType } : {}),
          changes: extractPayloadChanges(log.payload),
          summary: `${described.actionLabel} ${described.resourceName}`,
          actorName,
          actorEmail: me?.email ?? undefined,
          actorId: ctx.sub,
          ...(me?.avatarUrl ? { actorAvatarUrl: me.avatarUrl } : {}),
          source: 'Logto',
          ...(log.applicationId ? { resourceId: log.applicationId } : {}),
          ...(requestId ? { requestId } : {})
        };
      });
    return json({ success: true, data: { events } });
  } catch (error) {
    return identityFailure(error);
  }
}

export async function handleLogtoGetProfile(env: Env, ctx: Identity): Promise<Response> {
  try {
    const profile = await getIdentityProvider(env).getUser(env, ctx.sub);
    if (!profile) return failure('Profile not found.', 404);
    return json({
      success: true,
      data: {
        firstName: profile.firstName,
        lastName: profile.lastName,
        displayName: profile.displayName,
        avatarUrl: profile.avatarUrl,
        email: profile.email,
        isEmailVerified: profile.emailVerified
      }
    });
  } catch (error) {
    return identityFailure(error);
  }
}

export async function handleLogtoGetPlan(
  env: Env,
  ctx: Identity,
  _request: Request,
  orgId: string
): Promise<Response> {
  if (!requireOrgMember(ctx, orgId)) return failure('You are not a member of this organization.', 403);
  const row = await env.DB.prepare('SELECT plan FROM organizations WHERE id = ?')
    .bind(orgId)
    .first<{ plan: string | null }>()
    .catch(() => null);
  const plan = row?.plan === 'pro' || row?.plan === 'team' ? row.plan : 'free';
  return json({ success: true, data: { plan } });
}

export async function handleLogtoGetSecurity(
  env: Env,
  ctx: Identity,
  _request: Request,
  orgId: string
): Promise<Response> {
  if (!requireOrgAdmin(ctx, orgId)) return failure('You are not an admin of this organization.', 403);
  const row = await env.DB.prepare('SELECT force_mfa FROM organizations WHERE id = ?')
    .bind(orgId)
    .first<{ force_mfa: number | null }>()
    .catch(() => null);
  return json({ success: true, data: { forceMfa: Boolean(row?.force_mfa), isInherited: false } });
}

export async function handleLogtoUpdateSecurity(
  env: Env,
  ctx: Identity,
  request: Request,
  orgId: string
): Promise<Response> {
  if (!requireOrgAdmin(ctx, orgId)) return failure('You are not an admin of this organization.', 403);
  let body: { forceMfa?: unknown };
  try {
    body = await request.json();
  } catch {
    return failure('Invalid request body.', 400);
  }
  if (typeof body.forceMfa !== 'boolean') return failure('forceMfa must be a boolean.', 400);
  const now = new Date().toISOString();
  const displayName = ctx.organizations?.find((org) => org.id === orgId)?.name ?? orgId;
  await env.DB.prepare(
    `INSERT INTO organizations (id, display_name, created_by, created_at, updated_at, force_mfa)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET force_mfa = excluded.force_mfa, updated_at = excluded.updated_at`
  )
    .bind(orgId, displayName, ctx.sub, now, now, body.forceMfa ? 1 : 0)
    .run();
  invalidateOrgForceMfaCache(orgId);
  return json({ success: true, data: { forceMfa: body.forceMfa, isInherited: false } });
}

export async function handleLogtoMfaStatus(
  env: Env,
  ctx: Identity,
  _request: Request,
  orgId: string
): Promise<Response> {
  if (!requireOrgMember(ctx, orgId)) return failure('You are not a member of this organization.', 403);
  const row = await env.DB.prepare('SELECT force_mfa FROM organizations WHERE id = ?')
    .bind(orgId)
    .first<{ force_mfa: number | null }>()
    .catch(() => null);
  const required = Boolean(row?.force_mfa);
  if (!required) return json({ success: true, data: { required: false, satisfied: true } });
  const satisfied = await getIdentityProvider(env).hasMfa(env, ctx.sub);
  return json({ success: true, data: { required, satisfied } });
}

export async function handleLogtoNotSupported(): Promise<Response> {
  return failure('This account feature is not available on the Logto adapter yet.', 501);
}
