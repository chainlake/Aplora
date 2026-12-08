// canPromote / canPromoteScope -- the "can this actor change a resource's
// scope, and if so, can the new target scope be valid" checks. Pure, sync,
// no DB access -- callers pass in everything they need (identity and the
// resource itself).
//
// These are decision functions, not enforcers. When `canPromote` returns
// false because the actor is a non-owner org member, the caller is expected
// to invoke `createPromotionRequest` to route the change through org-admin
// approval. The function itself does not throw.

import { SCOPE_ORDER, type ResourcePermission, type Scope } from './types';

interface PromoteIdentity {
  sub: string;
  organizationRole?: string;
  /**
   * Precomputed by the caller (read off `Identity.platformRole` per
   * `browser-identity.ts`'s `resolvePlatformRole`) rather than a raw role
   * string, so this function can stay pure/sync and doesn't need an Env to
   * look up the operator org itself. The two values match `Identity.platformRole`
   * one-for-one: `'platform_admin'` if the user holds the Zitadel Project
   * Role of the same name, `'user'` otherwise.
   *
   * Per docs §3.3 this flag is completely independent of `organizationRole`
   * -- a user can hold platform_admin without being any kind of org admin
   * (in which case there's nothing for them to promote), and an org admin
   * of some org can lack platform_admin (in which case they can promote
   * to org scope, but not to platform).
   */
  platformRole: 'platform_admin' | 'user';
}

/**
 * Decide whether `actor` may directly perform a scope change to
 * `targetScope` on `resource`. Returns true for "yes, do it now" and false
 * for "no, you cannot do this directly" -- false does NOT mean "the action
 * is impossible", it means "you need to go through a promotion request".
 *
 * Rules (see docs/chainlake-permission-model.md §1, §3.1, §3.3, §6):
 *   - target === 'platform': the actor must hold the `platform_admin`
 *     Zitadel Project Role (`platformRole === 'platform_admin'`). There
 *     is no approval path for anyone else to reach platform scope.
 *   - target === 'org':
 *       - `organizationRole === 'org:admin'` -> true (direct).
 *       - The resource owner -> true (direct, the owner is also an
 *         admin-equivalent for their own resource per docs §3.2).
 *       - Anyone else -> false (must request approval via
 *         `createPromotionRequest`, or cannot do it at all if they have
 *         no edit rights on the resource).
 */
export function canPromote(
  actor: PromoteIdentity,
  resource: ResourcePermission,
  targetScope: Scope
): boolean {
  if (targetScope === 'platform') {
    return actor.platformRole === 'platform_admin';
  }

  if (targetScope === 'org') {
    // Direct promotion to org scope is allowed for any org admin, and
    // also for the resource's own owner (who by §3.4 is treated like
    // an admin for their own resource on the content surface, and
    // §3.2 makes the same point about the personal->org promotion
    // path). Anyone else has no direct path -- they file a
    // `scope_promotion_request` instead, approved by an `org:admin`.
    if (actor.organizationRole === 'org:admin') return true;
    if (resource.ownerUserId === actor.sub) return true;
    return false;
  }

  // target === 'personal' is the default scope on creation; there is no
  // "promote to personal" -- owners already have personal by default.
  return false;
}

/**
 * Enforce "derived resource scope <= base resource scope" (permission-model
 * §3.2 / §6 invariant 1). Returns true iff `targetScope` is at most as broad
 * as `baseResource.scope`.
 *
 * Note: the function checks the *target* scope against the base; it does
 * not re-check `derivedResource.scope` against the base, because that
 * invariant is the caller's responsibility to maintain across edits. This
 * function is the gate against new violations.
 */
export function canPromoteScope(
  _derivedResource: ResourcePermission,
  baseResource: ResourcePermission,
  targetScope: Scope
): boolean {
  return SCOPE_ORDER[targetScope] <= SCOPE_ORDER[baseResource.scope];
}
