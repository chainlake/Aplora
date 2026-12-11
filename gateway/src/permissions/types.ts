// Shared types for the permission system. See
// docs/chainlake-permission-model.md for the design these types implement.

import type { Identity } from '../types';

export type Scope = 'personal' | 'org' | 'platform';

export const SCOPES: readonly Scope[] = ['personal', 'org', 'platform'] as const;

/**
 * Strict ordering for scope comparisons: personal < org < platform.
 * `canPromoteScope` uses this to enforce "derived resource scope ≤ base
 * resource scope" (permission-model §3.2 / §6 invariant 1).
 */
export const SCOPE_ORDER: Readonly<Record<Scope, number>> = {
  personal: 0,
  org: 1,
  platform: 2
};

export type ResourceType =
  | 'data_source'
  | 'saved_query'
  | 'dashboard'
  | 'chart'
  | 'agent_session'
  | 'knowledge_doc'
  | 'skill'
  | 'semantic_model'
  | 'dataset'
  | 'app';

export const RESOURCE_TYPES: readonly ResourceType[] = [
  'data_source',
  'saved_query',
  'dashboard',
  'chart',
  'agent_session',
  'knowledge_doc',
  'skill',
  'semantic_model',
  'dataset',
  'app'
] as const;

export type PromotionRequestStatus = 'pending' | 'approved' | 'rejected' | 'cancelled';

export type AuditAction =
  | 'scope_changed'
  | 'shared_with_changed'
  | 'promotion_requested'
  | 'promotion_approved'
  | 'promotion_rejected'
  | 'share_link_created'
  | 'share_link_revoked'
  | 'version_published'
  | 'version_rolled_back';

/**
 * Generic shareable-resource record. Every shareable resource in the system
 * (Data Source, Saved Query, Dashboard, Chart, Agent Session, Knowledge Doc,
 * Skill, Dataset) projects onto this row shape. Resource-type-specific tables do not
 * store these fields themselves — they live entirely in `resource_permissions`
 * to keep the model uniform.
 */
export interface ResourcePermission {
  id: string;
  resourceType: ResourceType;
  resourceId: string;
  orgId: string;
  ownerUserId: string;
  scope: Scope;
  sharedWithUsers: string[];
  promotedBy: string | null;
  promotedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ScopePromotionRequest {
  id: string;
  resourceType: ResourceType;
  resourceId: string;
  orgId: string;
  requestedBy: string;
  requestedScope: Scope;
  currentScope: Scope;
  reason: string | null;
  status: PromotionRequestStatus;
  reviewedBy: string | null;
  reviewedAt: string | null;
  reviewNote: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Pre-computed identity fields the caller hands to `canView`. Kept as a
 * parameter (rather than looking anything up inside the function) so the
 * permission check stays synchronous and trivially unit-testable.
 */
export interface ViewContext {
  identity: Pick<Identity, 'sub' | 'orgId' | 'organizationRole' | 'platformRole'>;
}
