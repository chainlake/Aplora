import type { Env, Identity } from '../types';
import { failure } from '../lib/http';
import {
  handleLogtoAddMember,
  handleLogtoCreateOrg,
  handleLogtoDeleteOrg,
  handleLogtoAuditLog,
  handleLogtoActivityLog,
  handleLogtoGetMfaFactors,
  handleLogtoGetPlan,
  handleLogtoRemoveTotp,
  handleLogtoStartTotp,
  handleLogtoVerifyTotp,
  handleLogtoListSessions,
  handleLogtoRevokeAllSessions,
  handleLogtoRevokeSession,
  handleLogtoUpdatePassword,
  handleLogtoUpdateProfile,
  handleLogtoGetProfile,
  handleLogtoGetSecurity,
  handleLogtoListMembers,
  handleLogtoMfaStatus,
  handleLogtoNotSupported,
  handleLogtoRemoveMember,
  handleLogtoUpdateMember,
  handleLogtoUpdateOrg,
  handleLogtoUpdateSecurity
} from './logto-routes';

/**
 * Routes that need a provider-specific implementation under Logto.
 *
 * Everything else (AI, SQL, dashboards, data connections, notifications,
 * capabilities) is provider-neutral and keeps using the existing handlers.
 * Returning null means "not handled here; continue with the shared route
 * table in src/index.ts".
 */
export async function routeLogtoIdentity(
  env: Env,
  ctx: Identity,
  request: Request,
  url: URL
): Promise<Response | null> {
  if (env.AUTH_PROVIDER !== 'logto') return null;

  if (request.method === 'POST' && url.pathname === '/api/orgs') {
    return handleLogtoCreateOrg(env, ctx, request);
  }

  const orgIdMatch = url.pathname.match(/^\/api\/orgs\/([^/]+)$/);
  if (orgIdMatch) {
    const orgId = decodeURIComponent(orgIdMatch[1]);
    if (request.method === 'PATCH') return handleLogtoUpdateOrg(env, ctx, request, orgId);
    if (request.method === 'DELETE') return handleLogtoDeleteOrg(env, ctx, request, orgId);
  }

  const orgMembersMatch = url.pathname.match(/^\/api\/orgs\/([^/]+)\/members$/);
  if (orgMembersMatch) {
    const orgId = decodeURIComponent(orgMembersMatch[1]);
    if (request.method === 'GET') return handleLogtoListMembers(env, ctx, request, orgId);
    if (request.method === 'POST') return handleLogtoAddMember(env, ctx, request, orgId);
  }

  const orgMemberMatch = url.pathname.match(/^\/api\/orgs\/([^/]+)\/members\/([^/]+)$/);
  if (orgMemberMatch) {
    const orgId = decodeURIComponent(orgMemberMatch[1]);
    const memberId = decodeURIComponent(orgMemberMatch[2]);
    if (request.method === 'PATCH') return handleLogtoUpdateMember(env, ctx, request, orgId, memberId);
    if (request.method === 'DELETE') return handleLogtoRemoveMember(env, ctx, request, orgId, memberId);
  }

  const orgPlanMatch = url.pathname.match(/^\/api\/orgs\/([^/]+)\/plan$/);
  if (request.method === 'GET' && orgPlanMatch) {
    return handleLogtoGetPlan(env, ctx, request, decodeURIComponent(orgPlanMatch[1]));
  }

  const orgSecurityMatch = url.pathname.match(/^\/api\/orgs\/([^/]+)\/security$/);
  if (orgSecurityMatch) {
    const orgId = decodeURIComponent(orgSecurityMatch[1]);
    if (request.method === 'GET') return handleLogtoGetSecurity(env, ctx, request, orgId);
    if (request.method === 'PATCH') return handleLogtoUpdateSecurity(env, ctx, request, orgId);
  }

  const orgMfaMatch = url.pathname.match(/^\/api\/orgs\/([^/]+)\/mfa-enforcement-status$/);
  if (request.method === 'GET' && orgMfaMatch) {
    return handleLogtoMfaStatus(env, ctx, request, decodeURIComponent(orgMfaMatch[1]));
  }

  // Connected accounts, passkeys and other Zitadel-only account surfaces
  // are deliberately not faked. The console can hide them via the
  // capabilities/auth-config response while Tier 3 is pending. Audit logs
  // (org + personal activity) ARE implemented via Logto audit logs.
  const orgAuditMatch = url.pathname.match(/^\/api\/orgs\/([^/]+)\/audit-log$/);
  if (request.method === 'GET' && orgAuditMatch) {
    return handleLogtoAuditLog(env, ctx, request, decodeURIComponent(orgAuditMatch[1]));
  }

  if (request.method === 'GET' && url.pathname === '/api/profile') {
    return handleLogtoGetProfile(env, ctx);
  }
  if (request.method === 'PUT' && url.pathname === '/api/profile') {
    return handleLogtoUpdateProfile(env, ctx, request);
  }
  if (request.method === 'PUT' && url.pathname === '/api/profile/password') {
    return handleLogtoUpdatePassword(env, ctx, request);
  }
  if (request.method === 'GET' && url.pathname === '/api/profile/mfa/factors') {
    return handleLogtoGetMfaFactors(env, ctx);
  }
  if (request.method === 'POST' && url.pathname === '/api/profile/mfa/totp') {
    return handleLogtoStartTotp(env, ctx);
  }
  if (request.method === 'POST' && url.pathname === '/api/profile/mfa/totp/verify') {
    return handleLogtoVerifyTotp();
  }
  if (request.method === 'DELETE' && url.pathname === '/api/profile/mfa/totp') {
    return handleLogtoRemoveTotp(env, ctx);
  }
  if (request.method === 'GET' && url.pathname === '/api/profile/sessions') {
    return handleLogtoListSessions(env, ctx);
  }
  if (request.method === 'POST' && url.pathname === '/api/profile/sessions/revoke-all') {
    return handleLogtoRevokeAllSessions(env, ctx);
  }
  const sessionMatch = url.pathname.match(/^\/api\/profile\/sessions\/([^/]+)$/);
  if (request.method === 'DELETE' && sessionMatch) {
    return handleLogtoRevokeSession(env, ctx, decodeURIComponent(sessionMatch[1]));
  }
  if (request.method === 'GET' && url.pathname === '/api/profile/activity') {
    return handleLogtoActivityLog(env, ctx);
  }
  if (url.pathname === '/api/profile' || url.pathname.startsWith('/api/profile/')) {
    return handleLogtoNotSupported();
  }

  return null;
}
