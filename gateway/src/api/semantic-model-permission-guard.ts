// semantic_model promotion-request guard. Enforces the derived-resource
// invariant from docs/chainlake-permission-model.md §3.2 / §6 invariant 1:
// a semantic_model's scope may never exceed the scope of the
// `data_connections` row it wraps — otherwise anyone who can see the model
// (a semantic declaration) gains an indirect entry point to the underlying
// data source at a broader scope than the source itself permits.
//
// This is the exact same invariant that `saved_query` enforces
// (src/api/saved-query-permission-guard.ts). We reuse the same mechanism:
// register a guard for `resource_type = 'semantic_model'`; the generic
// promotion-request flow (src/permissions/promotion-requests.ts) runs it at
// both request-creation and request-approval time.
//
// Association: `semantic_models.data_connection_id` →
// `data_connections.id` → `resource_permissions(resource_type='data_source',
// resource_id=...)`. A model always has a data_connection_id (NOT NULL), so
// the invariant is always checkable — unlike saved_query, which may be
// authored before its connection is known.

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
 * Resolve the `resource_permissions` record for the data source that a
 * semantic model wraps, if any. Returns null when the model has no
 * `data_connection_id` or no matching data-source permission row exists.
 */
export async function getSemanticModelDataSourcePermission(
  env: Env,
  modelId: string
): Promise<ResourcePermission | null> {
  const row = await env.DB.prepare(
    'SELECT data_connection_id AS dataConnectionId FROM semantic_models WHERE id = ? LIMIT 1'
  )
    .bind(modelId)
    .first<{ dataConnectionId: string | null }>();
  const connectionId = row?.dataConnectionId;
  if (!connectionId) return null;

  return getResourcePermission(env, 'data_source', connectionId);
}

const semanticModelGuard: PromotionRequestGuard = async (env, resource, targetScope) => {
  if (resource.resourceType !== 'semantic_model') return { ok: true };

  const base = await getSemanticModelDataSourcePermission(env, resource.resourceId);
  if (!base) {
    return {
      ok: false,
      reason:
        'This model is not associated with a data source, so its scope cannot be raised. Re-associate it with a data connection first.'
    };
  }

  // `canPromoteScope` compares the target scope against the base's scope only.
  if (!canPromoteScope(resource, base, targetScope)) {
    return {
      ok: false,
      reason: `This model wraps a ${SCOPE_LABEL[base.scope] ?? base.scope.toLowerCase()} data source, so it cannot be set to ${SCOPE_LABEL[targetScope] ?? targetScope} scope. A model's visibility can never exceed its data source's.`
    };
  }
  return { ok: true };
};

let registered = false;
export function ensureSemanticModelGuardRegistered(): void {
  // Always re-register so tests that call
  // `__resetPromotionRequestGuardsForTesting` can run the guard again on a
  // fresh DB. `registerPromotionRequestGuard` is idempotent.
  registered = true;
  registerPromotionRequestGuard('semantic_model', semanticModelGuard);
}
