import { gatewayFetch } from '@/lib/gateway-client';

/**
 * Client for chainlake-gateway's Part B org-management proxy
 * (src/api/org-admin.ts — Batch 5). Every call here is server-side
 * authorized against the caller's real org grants (never trust the
 * client), so a 403 from any of these is the gateway correctly refusing,
 * not a bug — see that file's header comment for the authorization model.
 */

interface GatewayEnvelope<T> {
  success: boolean;
  data: T;
  error?: { message?: string };
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await gatewayFetch(path, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...init?.headers }
  });
  const payload = (await response.json()) as GatewayEnvelope<T>;
  if (!response.ok || !payload.success) {
    throw new Error(payload.error?.message || 'Request failed.');
  }
  return payload.data;
}

// The two org-level roles from chainlake-gateway's permission model
// (docs/chainlake-permission-model.md §1). `org:admin` grants every
// org-administration power (invite/remove members, rename/delete the org);
// `org:member` is the strictly weaker default for everyone else. There is
// no owner hierarchy and no viewer tier -- `org:member` is the only
// non-admin role, and any member can edit org-shared content per docs §3.4.
export type OrgMemberRole = 'org:admin' | 'org:member';

export interface OrgMember {
  authorizationId?: string;
  userId?: string;
  loginName?: string;
  displayName?: string;
  avatarUrl?: string;
  role?: string;
}

export function createOrg(name: string): Promise<{ organizationId: string; name: string }> {
  return request('/api/orgs', { method: 'POST', body: JSON.stringify({ name }) });
}

export function renameOrg(orgId: string, name: string): Promise<unknown> {
  return request(`/api/orgs/${encodeURIComponent(orgId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ name })
  });
}

/**
 * Permanent, immediate deletion -- no grace period, matches
 * chainlake-gateway's handleDeleteOrg. See that file's header comment
 * for why organizations don't get the 30-day buffer account deletion
 * gets.
 */
export function deleteOrg(
  orgId: string
): Promise<{ organizationId: string; deletionDate?: string }> {
  return request(`/api/orgs/${encodeURIComponent(orgId)}`, { method: 'DELETE' });
}

export function listOrgMembers(orgId: string): Promise<{ members: OrgMember[] }> {
  return request(`/api/orgs/${encodeURIComponent(orgId)}/members`);
}

/**
 * Organization Settings → Security (org-wide force-MFA). See
 * chainlake-gateway's src/api/org-security.ts for the Zitadel Login
 * Policy details this proxies.
 */
export interface OrgSecuritySettings {
  forceMfa: boolean;
  isInherited: boolean;
}

export function getOrgSecurity(orgId: string): Promise<OrgSecuritySettings> {
  return request(`/api/orgs/${encodeURIComponent(orgId)}/security`);
}

export function updateOrgSecurity(
  orgId: string,
  forceMfa: boolean
): Promise<{ forceMfa: boolean }> {
  return request(`/api/orgs/${encodeURIComponent(orgId)}/security`, {
    method: 'PATCH',
    body: JSON.stringify({ forceMfa })
  });
}

/**
 * Org plan tier -- backed by Zitadel org metadata (key: 'chainlake_plan'),
 * not a real billing system yet. See chainlake-gateway's
 * src/api/org-plan.ts for the full rationale; short version: Mike can
 * flip a specific org to 'pro' from Zitadel's own console (the same
 * "Metadata" panel that already shows display_name) to test paid-tier
 * gates without a deploy.
 */
export function getOrgPlan(orgId: string): Promise<{ plan: 'free' | 'pro' | 'team' }> {
  return request(`/api/orgs/${encodeURIComponent(orgId)}/plan`);
}

/**
 * The REAL "does this member need to set up MFA before using this org"
 * check -- see chainlake-gateway's handleGetOrgMfaEnforcementStatus for
 * why the Security page's forceMfa toggle above never actually enforced
 * anything on its own (Zitadel's Login Policy is only evaluated during
 * authentication when the login request carries an org scope this app's
 * OIDC login never sends, and even that scope has a confirmed Zitadel
 * bug for invited/granted members specifically). This is what actually
 * gates access -- see the workspace provider (workspace-provider.tsx), which calls this for
 * every `/organizations/:orgId/*` route.
 */
export function getOrgMfaEnforcementStatus(
  orgId: string
): Promise<{ required: boolean; satisfied: boolean }> {
  return request(`/api/orgs/${encodeURIComponent(orgId)}/mfa-enforcement-status`);
}

/**
 * Invites an EXISTING Zitadel user by email. Inviting someone with no
 * account yet isn't supported (gateway returns 501 for that case, not a
 * silent no-op) -- see org-admin.ts's header comment for why.
 */
export function inviteOrgMember(
  orgId: string,
  email: string,
  role: OrgMemberRole
): Promise<unknown> {
  return request(`/api/orgs/${encodeURIComponent(orgId)}/members`, {
    method: 'POST',
    body: JSON.stringify({ email, role })
  });
}

export function updateOrgMemberRole(
  orgId: string,
  authorizationId: string,
  role: OrgMemberRole
): Promise<unknown> {
  return request(
    `/api/orgs/${encodeURIComponent(orgId)}/members/${encodeURIComponent(authorizationId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify({ role })
    }
  );
}

export function removeOrgMember(orgId: string, authorizationId: string): Promise<unknown> {
  return request(
    `/api/orgs/${encodeURIComponent(orgId)}/members/${encodeURIComponent(authorizationId)}`,
    {
      method: 'DELETE'
    }
  );
}

/**
 * Phase 3 Task 3 — org-level audit log, backed by chainlake-gateway's
 * GET /api/orgs/:id/audit-log (Zitadel Admin Event API). `scope` in the
 * response tells you which permission tier the server applied:
 * 'org' (org:admin — every event for the org) or
 * 'self' (org:member — only the caller's own actions). Never inferred
 * client-side; the gateway decides based on the caller's real role.
 */
export interface OrgAuditLogEntry {
  action: string;
  actionKey?: string;
  target?: string;
  targetId?: string;
  editorUserId?: string;
  editorDisplayName?: string;
  creationDate?: string;
  sequence?: string;
}

export function getOrgAuditLog(
  orgId: string,
  options?: { limit?: number; from?: string }
): Promise<{ entries: OrgAuditLogEntry[]; scope: 'org' | 'self' }> {
  const params = new URLSearchParams();
  if (options?.limit) params.set('limit', String(options.limit));
  if (options?.from) params.set('from', options.from);
  const qs = params.toString();
  return request(`/api/orgs/${encodeURIComponent(orgId)}/audit-log${qs ? `?${qs}` : ''}`);
}
