import type { Env, Identity } from '../types';

/**
 * SemaQuery's domain-level identity model.
 *
 * Business handlers must only see these concepts. Provider-specific role
 * keys (`org:admin` for Zitadel, `org_admin` for Logto) are translated at
 * the adapter boundary and never leak into routes or the console.
 */
export type WorkspaceRole = 'owner' | 'admin' | 'member' | 'viewer';

export interface UserProfile {
  id: string;
  email: string | null;
  displayName: string | null;
  firstName: string | null;
  lastName: string | null;
  avatarUrl: string | null;
  emailVerified: boolean;
}

export interface WorkspaceMember {
  /** Provider-stable member id used by the member routes (userId today). */
  memberId: string;
  userId: string;
  loginName: string | null;
  displayName: string | null;
  avatarUrl: string | null;
  email: string | null;
  role: WorkspaceRole;
}

export interface CreateWorkspaceInput {
  name: string;
  creatorUserId: string;
  creatorRole?: WorkspaceRole;
  isPersonal?: boolean;
  personalEmail?: string | null;
}

export interface AddWorkspaceMemberInput {
  workspaceId: string;
  email: string;
  role: WorkspaceRole;
  /** inviterUserId is recorded by the caller when known. */
  inviterUserId?: string;
}

export class IdentityError extends Error {
  constructor(
    readonly code:
      | 'unauthenticated'
      | 'forbidden'
      | 'not_found'
      | 'conflict'
      | 'provider_unavailable'
      | 'not_supported',
    message: string,
    readonly cause?: unknown
  ) {
    super(message);
  }
}

export interface IdentityProvider {
  readonly kind: 'zitadel' | 'better-auth';

  /** Verify the caller's bearer token and resolve SemaQuery's Identity. */
  resolveIdentity(env: Env, request: Request): Promise<Identity>;

  getUser(env: Env, userId: string): Promise<UserProfile | null>;

  createWorkspace(env: Env, input: CreateWorkspaceInput): Promise<{ id: string; name: string }>;

  renameWorkspace(env: Env, workspaceId: string, name: string): Promise<void>;

  deleteWorkspace(env: Env, workspaceId: string): Promise<void>;

  listWorkspaceMembers(env: Env, workspaceId: string): Promise<WorkspaceMember[]>;

  addWorkspaceMember(env: Env, input: AddWorkspaceMemberInput): Promise<WorkspaceMember>;

  updateWorkspaceMemberRole(
    env: Env,
    workspaceId: string,
    memberId: string,
    role: WorkspaceRole
  ): Promise<void>;

  removeWorkspaceMember(env: Env, workspaceId: string, memberId: string): Promise<void>;

  listWorkspaceMemberUserIds(
    env: Env,
    workspaceId: string,
    roles?: WorkspaceRole[]
  ): Promise<string[]>;

  getPlatformRole(env: Env, userId: string): Promise<'user'>;

  /** Whether the user has at least one MFA factor enrolled. */
  hasMfa(env: Env, userId: string): Promise<boolean>;

  /** Permanently delete the provider-side user (account-deletion sweep). */
  deleteUser(env: Env, userId: string): Promise<void>;

  updateUserProfile(
    env: Env,
    userId: string,
    input: { displayName?: string; firstName?: string; lastName?: string; avatarUrl?: string }
  ): Promise<void>;

  verifyPassword(env: Env, userId: string, password: string): Promise<boolean>;

  updatePassword(env: Env, userId: string, password: string): Promise<void>;

  listSessions(env: Env, userId: string): Promise<ProviderSession[]>;

  revokeSession(env: Env, userId: string, sessionId: string): Promise<void>;

  listMfaVerifications(env: Env, userId: string): Promise<ProviderMfaVerification[]>;

  createTotp(env: Env, userId: string): Promise<{ secret: string; url?: string }>;

  deleteMfaVerification(env: Env, userId: string, verificationId: string): Promise<void>;

  listAuditLogs(
    env: Env,
    limit: number
  ): Promise<
    Array<{
      id: string;
      key: string;
      userId?: string;
      applicationId?: string;
      createdAt: string;
      payload?: unknown;
    }>
  >;

  getWorkspaceCustomData(env: Env, workspaceId: string): Promise<Record<string, unknown>>;

  setWorkspaceCustomData(
    env: Env,
    workspaceId: string,
    customData: Record<string, unknown>
  ): Promise<void>;
}

export interface ProviderMfaVerification {
  id: string;
  type: string;
  name?: string;
}

export interface ProviderSession {
  id: string;
  creationDate?: string;
  expirationDate?: string;
  ip?: string;
  userAgentDescription?: string;
  verifiedFactors: string[];
}

/** Map a provider role name to the only roles the product understands. */
export function mapWorkspaceRole(role: string | undefined | null): WorkspaceRole {
  const normalized = (role ?? '').trim().toLowerCase();
  if (!normalized) return 'member';
  if (normalized === 'owner' || normalized.endsWith(':owner')) return 'owner';
  if (normalized === 'admin' || normalized.endsWith(':admin') || normalized.includes('admin'))
    return 'admin';
  if (normalized === 'viewer' || normalized.includes('viewer') || normalized.includes('read_only'))
    return 'viewer';
  return 'member';
}
