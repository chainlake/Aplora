import type { Env, Identity } from '../types';
import { verifyBrowserIdentity } from '../auth/browser-identity';
import {
  callZitadelAsService,
  callZitadelAuthorizationV2,
  createOrgAndGrantAdmin,
  listOrgMemberUserIds
} from '../api/org-admin';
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

interface ZitadelUserResponse {
  userId?: string;
  user?: ZitadelUser;
}

interface ZitadelUser {
  id?: string;
  preferredLoginName?: string;
  human?: {
    profile?: { displayName?: string; givenName?: string; familyName?: string };
    email?: { email?: string; isVerified?: boolean };
    avatarUrl?: string;
  };
}

interface ZitadelAuthorization {
  id?: string;
  organization?: { id?: string };
  project?: { id?: string };
  user?: { id?: string; preferredLoginName?: string; displayName?: string; avatarUrl?: string };
  roles?: Array<{ key?: string }>;
}

function requireProjectId(env: Env): string {
  if (!env.ZITADEL_AUTH_PROJECT_ID) {
    throw new IdentityError('provider_unavailable', 'ZITADEL_AUTH_PROJECT_ID is not configured.');
  }
  return env.ZITADEL_AUTH_PROJECT_ID;
}

function zitadelRole(role: WorkspaceRole): 'org:admin' | 'org:member' {
  return role === 'admin' || role === 'owner' ? 'org:admin' : 'org:member';
}

function reshapeAuthorization(authorization: ZitadelAuthorization): WorkspaceMember {
  const roleKeys = (authorization.roles ?? []).map((role) => role.key).filter(Boolean);
  const role = roleKeys.includes('org:admin') ? 'admin' : 'member';
  return {
    memberId: authorization.id ?? authorization.user?.id ?? '',
    userId: authorization.user?.id ?? '',
    loginName: authorization.user?.preferredLoginName ?? null,
    displayName: authorization.user?.displayName ?? null,
    avatarUrl: authorization.user?.avatarUrl ?? null,
    email: authorization.user?.preferredLoginName ?? null,
    role
  };
}

async function listAuthorizations(env: Env, orgId: string): Promise<ZitadelAuthorization[]> {
  const projectId = requireProjectId(env);
  const result = await callZitadelAuthorizationV2(env, 'ListAuthorizations', {
    pagination: { limit: 1000 }
  });
  if (!result.ok) {
    throw new IdentityError(
      'provider_unavailable',
      'Unable to list organization members.',
      result.response
    );
  }
  const body = result.data as { authorizations?: ZitadelAuthorization[] };
  return (body.authorizations ?? []).filter(
    (authorization) =>
      authorization.organization?.id === orgId && authorization.project?.id === projectId
  );
}

export class ZitadelIdentityProvider implements IdentityProvider {
  readonly kind = 'zitadel' as const;

  resolveIdentity(env: Env, request: Request): Promise<Identity> {
    return verifyBrowserIdentity(request, env);
  }

  async getUser(env: Env, userId: string): Promise<UserProfile | null> {
    const result = await callZitadelAsService(
      env,
      `/v2/users/${encodeURIComponent(userId)}`,
      'GET'
    );
    if (!result.ok) return null;
    const body = result.data as ZitadelUserResponse;
    const user = body.user;
    const human = user?.human;
    return {
      id: user?.id ?? body.userId ?? userId,
      email: human?.email?.email ?? null,
      displayName:
        human?.profile?.displayName ??
        ([human?.profile?.givenName, human?.profile?.familyName].filter(Boolean).join(' ') || null),
      firstName: human?.profile?.givenName ?? null,
      lastName: human?.profile?.familyName ?? null,
      avatarUrl: human?.avatarUrl ?? null,
      emailVerified: Boolean(human?.email?.isVerified)
    };
  }

  async createWorkspace(
    env: Env,
    input: CreateWorkspaceInput
  ): Promise<{ id: string; name: string }> {
    const result = await createOrgAndGrantAdmin(env, input.creatorUserId, input.name, {
      isPersonal: input.isPersonal,
      personalEmail: input.personalEmail
    });
    if (!result.ok) {
      throw new IdentityError(
        'provider_unavailable',
        'Unable to create the workspace.',
        result.response
      );
    }
    return { id: result.organizationId, name: result.name };
  }

  async renameWorkspace(env: Env, workspaceId: string, name: string): Promise<void> {
    const result = await callZitadelAsService(
      env,
      `/v2/organizations/${encodeURIComponent(workspaceId)}`,
      'POST',
      { name }
    );
    if (!result.ok) {
      throw new IdentityError(
        'provider_unavailable',
        'Unable to rename the workspace.',
        result.response
      );
    }
  }

  async deleteWorkspace(env: Env, workspaceId: string): Promise<void> {
    const result = await callZitadelAsService(
      env,
      `/v2/organizations/${encodeURIComponent(workspaceId)}`,
      'DELETE'
    );
    if (!result.ok) {
      throw new IdentityError(
        'provider_unavailable',
        'Unable to delete the workspace.',
        result.response
      );
    }
  }

  async listWorkspaceMembers(env: Env, workspaceId: string): Promise<WorkspaceMember[]> {
    return (await listAuthorizations(env, workspaceId)).map(reshapeAuthorization);
  }

  async addWorkspaceMember(env: Env, input: AddWorkspaceMemberInput): Promise<WorkspaceMember> {
    const search = await callZitadelAsService(env, '/v2/users', 'POST', {
      queries: [{ emailQuery: { emailAddress: input.email, method: 'TEXT_QUERY_METHOD_EQUALS' } }]
    });
    if (!search.ok)
      throw new IdentityError('provider_unavailable', 'Unable to search users.', search.response);
    const body = search.data as { result?: ZitadelUserResponse[] };
    const matched = body.result?.[0];
    const userId = matched?.user?.id ?? matched?.userId;
    if (!userId) throw new IdentityError('not_found', 'No existing account found for that email.');

    const projectId = requireProjectId(env);
    const grant = await callZitadelAuthorizationV2(env, 'CreateAuthorization', {
      userId,
      projectId,
      organizationId: input.workspaceId,
      roleKeys: [zitadelRole(input.role)]
    });
    if (!grant.ok)
      throw new IdentityError('provider_unavailable', 'Unable to add the member.', grant.response);

    const user = await this.getUser(env, userId);
    return {
      // Zitadel member routes use the authorization id; resolve it after the
      // grant so the caller can immediately address the new member.
      memberId: userId,
      userId,
      loginName: user?.email ?? input.email,
      displayName: user?.displayName ?? input.email,
      avatarUrl: user?.avatarUrl ?? null,
      email: user?.email ?? input.email,
      role: input.role
    };
  }

  async updateWorkspaceMemberRole(
    env: Env,
    _workspaceId: string,
    memberId: string,
    role: WorkspaceRole
  ): Promise<void> {
    const result = await callZitadelAuthorizationV2(env, 'UpdateAuthorization', {
      id: memberId,
      roleKeys: [zitadelRole(role)]
    });
    if (!result.ok)
      throw new IdentityError(
        'provider_unavailable',
        'Unable to update the member role.',
        result.response
      );
  }

  async removeWorkspaceMember(env: Env, _workspaceId: string, memberId: string): Promise<void> {
    const result = await callZitadelAuthorizationV2(env, 'DeleteAuthorization', { id: memberId });
    if (!result.ok)
      throw new IdentityError(
        'provider_unavailable',
        'Unable to remove the member.',
        result.response
      );
  }

  async listWorkspaceMemberUserIds(
    env: Env,
    workspaceId: string,
    roles?: WorkspaceRole[]
  ): Promise<string[]> {
    const roleFilter = roles?.includes('admin')
      ? ['org:admin']
      : roles?.includes('member')
        ? undefined
        : undefined;
    return listOrgMemberUserIds(env, workspaceId, roleFilter);
  }

  async hasMfa(_env: Env, _userId: string): Promise<boolean> {
    // The Zitadel path checks factors with the caller's own token in
    // auth/mfa-enforcement.ts. This adapter method (shared by the
    // provider-neutral paths) has no enrolled factors to report.
    return false;
  }

  async deleteUser(env: Env, userId: string): Promise<void> {
    const result = await callZitadelAsService(
      env,
      `/v2/users/${encodeURIComponent(userId)}`,
      'DELETE'
    );
    if (!result.ok)
      throw new IdentityError(
        'provider_unavailable',
        'Unable to delete the user.',
        result.response
      );
  }

  async updateUserProfile(): Promise<void> {
    throw new IdentityError('not_supported', 'Use the Zitadel self-service endpoints.');
  }

  async verifyPassword(): Promise<boolean> {
    throw new IdentityError('not_supported', 'Use the Zitadel self-service endpoints.');
  }

  async updatePassword(): Promise<void> {
    throw new IdentityError('not_supported', 'Use the Zitadel self-service endpoints.');
  }

  async listSessions(): Promise<never> {
    throw new IdentityError('not_supported', 'Use the Zitadel self-service endpoints.');
  }

  async revokeSession(): Promise<void> {
    throw new IdentityError('not_supported', 'Use the Zitadel self-service endpoints.');
  }

  async listMfaVerifications(): Promise<never> {
    throw new IdentityError('not_supported', 'Use the Zitadel self-service endpoints.');
  }

  async createTotp(): Promise<never> {
    throw new IdentityError('not_supported', 'Use the Zitadel self-service endpoints.');
  }

  async deleteMfaVerification(): Promise<void> {
    throw new IdentityError('not_supported', 'Use the Zitadel self-service endpoints.');
  }

  async listAuditLogs(): Promise<never> {
    throw new IdentityError('not_supported', 'Use the Zitadel audit-log endpoint.');
  }

  async getWorkspaceCustomData(): Promise<Record<string, unknown>> {
    // Zitadel orgs carry the plan in org metadata (`chainlake_plan`);
    // gateway-native providers store custom data on the organizations row.
    return {};
  }

  async setWorkspaceCustomData(): Promise<void> {
    throw new IdentityError('not_supported', 'Use Zitadel org metadata for plan storage.');
  }

  async getPlatformRole(_env: Env, _userId: string): Promise<'user'> {
    // The Zitadel path resolves platform roles inside verifyBrowserIdentity,
    // where the caller's own grants are already available. There is no
    // reliable instance-wide service-account lookup for an arbitrary user
    // here, so default to the safe value.
    return 'user';
  }
}

export function workspaceRoleFromZitadel(roleKeys: string[] | undefined): WorkspaceRole {
  return mapWorkspaceRole(roleKeys?.includes('org:admin') ? 'org:admin' : 'org:member');
}
