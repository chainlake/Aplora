// Resource-type-specific scope-change hooks. Whenever `updateScope` (or the
// promotion-request flow that calls it) changes a row in
// `resource_permissions`, the matching hook — if registered — runs to keep
// the resource-type-specific table in sync. This is the extension point
// Batch 2 / Part 2.2 introduces so future resource types (Saved Query,
// Dashboard, …) can plug in their own "scope changed — also update my
// table" behaviour without forking the generic update path.

import type { Env } from '../types';
import type { ResourcePermission, ResourceType, Scope } from './types';

export type ScopeChangeHook = (
  env: Env,
  resource: ResourcePermission,
  targetScope: Scope
) => Promise<void>;

const hooks = new Map<ResourceType, ScopeChangeHook>();

/**
 * Register a hook for a resource type. Idempotent — a second registration
 * for the same type replaces the first. Module loaders should call this
 * exactly once per type.
 */
export function registerScopeChangeHook(
  resourceType: ResourceType,
  hook: ScopeChangeHook
): void {
  hooks.set(resourceType, hook);
}

/**
 * Test-only escape hatch: forget a registered hook. Production code never
 * needs this; tests do, to keep hooks from leaking between cases.
 */
export function __resetScopeChangeHooksForTesting(): void {
  hooks.clear();
}

/**
 * Invoke the registered hook for `resourceType`, if any. Errors propagate to
 * the caller — `updateScope` will log + re-throw so the API surface can
 * surface the failure, even though the resource_permissions row has already
 * been updated (Batch 2 / Part 2.2 calls this a "best-effort hook with loud
 * failure" — the alternative is silent partial updates, which the spec
 * explicitly rejects).
 */
export async function invokeScopeChangeHook(
  env: Env,
  resource: ResourcePermission,
  targetScope: Scope
): Promise<void> {
  const hook = hooks.get(resource.resourceType);
  if (!hook) return;
  await hook(env, resource, targetScope);
}
