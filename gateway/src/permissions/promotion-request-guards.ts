// Resource-type-specific "can this scope promotion actually proceed" guards.
//
// Batch 1's generic `createPromotionRequest` / `approvePromotionRequest`
// (src/permissions/promotion-requests.ts) intentionally know nothing about
// any concrete resource type's dependencies — they are pure infrastructure.
// Batch 2 showed the right extension shape with `scope-change-hooks.ts`: the
// generic layer exposes a registry, and each resource type plugs in its own
// per-type behaviour without forking the generic code path.
//
// This module is that extension point for the *pre-flight* gate on promotion
// requests. A registered guard runs before a promotion request is created AND
// before a pending request is approved. For `saved_query` this enforces the
// derived-resource invariant (§3.2 / §6 invariant 1): a Saved Query's target
// scope may never exceed the scope of the `data_connections` row it runs
// against. The guard returns `{ ok: true }` to allow the transition or
// `{ ok: false, reason }` to reject it with a user-facing message.
//
// A guard that returns `{ ok: false }` for `create` means the request never
// lands in the approval queue; for `approve` it means a request that was valid
// at creation time can no longer be approved (e.g. the base data source was
// demoted after the request was opened) — the approval is refused so the
// resource never ends up with a scope above its data source.

import type { Env } from '../types';
import type { ResourcePermission, ResourceType, Scope } from './types';

export interface PromotionGuardResult {
  ok: boolean;
  reason?: string;
}

export type PromotionRequestGuard = (
  env: Env,
  resource: ResourcePermission,
  targetScope: Scope
) => Promise<PromotionGuardResult>;

const guards = new Map<ResourceType, PromotionRequestGuard>();

/**
 * Register a pre-flight guard for a resource type. Idempotent — a second
 * registration for the same type replaces the first.
 */
export function registerPromotionRequestGuard(
  resourceType: ResourceType,
  guard: PromotionRequestGuard
): void {
  guards.set(resourceType, guard);
}

/**
 * Test-only escape hatch: forget all registered guards so tests do not leak
 * state between cases.
 */
export function __resetPromotionRequestGuardsForTesting(): void {
  guards.clear();
}

/**
 * Run the registered guard for `resourceType`, if any. Returns the guard's
 * verdict when a guard exists; otherwise `{ ok: true }` (no per-type
 * constraint to enforce). Errors thrown by a guard propagate to the caller.
 */
export async function runPromotionRequestGuard(
  env: Env,
  resource: ResourcePermission,
  targetScope: Scope
): Promise<PromotionGuardResult> {
  const guard = guards.get(resource.resourceType);
  if (!guard) return { ok: true };
  return guard(env, resource, targetScope);
}
