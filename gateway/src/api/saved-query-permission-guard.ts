// saved_query promotion-request guard. Enforces the derived-resource
// invariant from docs/chainlake-permission-model.md §3.2 / §6 invariant 1:
// a Saved Query's scope may never exceed the scope of the `data_connections`
// row it runs against — otherwise anyone who can see the query (a bare SQL
// text) gains an indirect execution entry point to the underlying data source.
//
// The guard is registered for `resource_type = 'saved_query'` and is invoked
// by the generic promotion-request flow (src/permissions/promotion-requests.ts)
// both when a request is created and when it is approved. If the target scope
// is higher than the associated data source's scope, the guard refuses.
//
// Association: `saved_queries.data_connection_id` → `data_connections.id` →
// `resource_permissions(resource_type='data_source', resource_id=...)`. A query
// with no associated connection cannot be checked and is refused for any
// scope bump (safest default — we can never prove the invariant holds).
//
// We intentionally do NOT register a scope-change hook for `saved_query`:
// Saved Query has no independent field that changes with scope.
// `data_connection_id` is a fixed association, not something that must be
// rewritten on a scope change. See the decision notes in the Batch 3 PR
// description.

import { registerPromotionRequestGuard } from '../permissions/promotion-request-guards';
import { canPromoteScope, getResourcePermission } from '../permissions';
import type { Env } from '../types';
import type { PromotionRequestGuard } from '../permissions/promotion-request-guards';
import type { ResourcePermission } from '../permissions/types';

const SCOPE_LABEL: Record<string, string> = {
  personal: 'Personal',
  project: 'Project',
  org: 'Org',
  platform: 'Platform'
};

/**
 * Resolve the `resource_permissions` record for the data source that a saved
 * query is associated with, if any. Returns null when the query has no
 * `data_connection_id` or no matching data-source permission row exists.
 */
export async function getSavedQueryDataSourcePermission(
  env: Env,
  savedQueryId: string
): Promise<ResourcePermission | null> {
  const row = await env.DB.prepare(
    'SELECT data_connection_id AS dataConnectionId FROM saved_queries WHERE id = ? LIMIT 1'
  )
    .bind(savedQueryId)
    .first<{ dataConnectionId: string | null }>();
  const connectionId = row?.dataConnectionId;
  if (!connectionId) return null;

  return getResourcePermission(env, 'data_source', connectionId);
}

const savedQueryGuard: PromotionRequestGuard = async (env, resource, targetScope) => {
  if (resource.resourceType !== 'saved_query') return { ok: true };

  const base = await getSavedQueryDataSourcePermission(env, resource.resourceId);
  if (!base) {
    return {
      ok: false,
      reason:
        'This saved query is not associated with a data source, so its scope cannot be raised. Open the query and save it against a data source first.'
    };
  }

  // `canPromoteScope` uses only the base's scope for the SCOPE_ORDER
  // comparison — it does not inspect the derived row's own fields, so
  // passing `resource` directly (which the guard received) is correct.
  if (!canPromoteScope(resource, base, targetScope)) {
    return {
      ok: false,
      reason: `This saved query is associated with a ${SCOPE_LABEL[base.scope] ?? base.scope.toLowerCase()} data source, so it cannot be set to ${SCOPE_LABEL[targetScope] ?? targetScope} scope. The query's visibility can never exceed its data source's.`
    };
  }
  return { ok: true };
};

let registered = false;
export function ensureSavedQueryGuardRegistered(): void {
  // Always re-register so tests that call
  // `__resetPromotionRequestGuardsForTesting` can run the guard again on a
  // fresh DB. `registerPromotionRequestGuard` is idempotent.
  registered = true;
  registerPromotionRequestGuard('saved_query', savedQueryGuard);
}
