// Capabilities endpoint helper. There is no project layer anymore:
// the product hierarchy is user -> workspace (org) -> resource.

import type { Env, Identity } from '../types';

export interface ResolvedCapabilities {
  platformAdmin: boolean;
  organizationAdmin: boolean;
}

/**
 * Resolve the two capability booleans for a given identity.
 *
 * `platformAdmin` reflects the `platform_admin` Zitadel Project Role
 * (docs/chainlake-permission-model.md §3.3) -- true iff the user holds
 * that role, independent of any org membership. This is the Zitadel-side
 * custom role on the `chainlake-auth` Project, NOT Zitadel's own
 * instance/IAM admin (which governs Zitadel itself and has nothing to do
 * with SemaQuery's app-level authorization). The role check is purely
 * "does the user have it"; what it lets them do (promote a resource to
 * platform scope, manage platform-shared LLM models) is gated at each
 * endpoint, not in this helper.
 *
 * `organizationAdmin` reflects the `org:admin` role in the user's
 * *active* org (the org whose id is in `Identity.organizationId`).
 *
 * Batch 4 removed `projectAdmin` (was always an alias for
 * organizationAdmin since Batch 5 retired `project` as a permission
 * concept; the console no longer reads it).
 */
export async function resolveCapabilities(
  _env: Env,
  identity: Identity
): Promise<ResolvedCapabilities> {
  const platformAdmin = identity.platformRole === 'platform_admin';
  const organizationAdmin = Boolean(
    identity.organizationId && identity.organizationRole === 'org:admin'
  );

  return { platformAdmin, organizationAdmin };
}
