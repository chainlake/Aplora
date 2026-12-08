// dashboard scope-change hook. Keeps `dashboards.is_public` in sync with
// `resource_permissions.scope` for every scope transition (Batch 4).
//
// `is_public` predates the permission system: it is a 0/1 boolean meaning
// "visible org-wide". The frontend reads it for the "Shared"/"Private" badge
// and any public-dashboard render path. Now that scope is the source of truth,
// we reconcile the legacy field so those code paths never read a value that
// contradicts the permission model.
//
// Rules:
//   - scope = 'org' or 'platform'  → is_public = 1
//   - scope = 'personal'           → is_public = 0
//
// This module is the only place the two fields are reconciled. Callers should
// go through the generic `updateScope` (or `approvePromotionRequest`, which
// calls it) — never write to both tables by hand.

import type { Env } from '../types';
import { registerScopeChangeHook } from '../permissions/scope-change-hooks';
import type { ResourcePermission, Scope } from '../permissions/types';

function isPublicForScope(scope: Scope): number {
  return scope === 'org' || scope === 'platform' ? 1 : 0;
}

const dashboardHook = async (
  env: Env,
  resource: ResourcePermission,
  targetScope: Scope
): Promise<void> => {
  if (resource.resourceType !== 'dashboard') return;
  const now = new Date().toISOString();
  const result = await env.DB.prepare(
    `UPDATE dashboards
        SET is_public = ?, updated_at = ?
      WHERE id = ? AND org_id = ?`
  )
    .bind(isPublicForScope(targetScope), now, resource.resourceId, resource.orgId)
    .run();
  if (result.meta.changes === 0) {
    throw new Error(
      `dashboard hook: dashboards row missing for ${resource.resourceId}`
    );
  }
};

let registered = false;
export function ensureDashboardHookRegistered(): void {
  // Always re-register so tests that call `__resetScopeChangeHooksForTesting`
  // can run the hook again on a fresh DB. `registerScopeChangeHook` is
  // idempotent (it overwrites the existing entry).
  registered = true;
  registerScopeChangeHook('dashboard', dashboardHook);
}
