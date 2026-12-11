// Capabilities endpoint helper. There is no project layer anymore, and the
// platform tier was removed too: the product hierarchy is user -> org.

import type { Env, Identity } from '../types';

export interface ResolvedCapabilities {
  organizationAdmin: boolean;
}

/**
 * Resolve the capability booleans for a given identity.
 *
 * Only `organizationAdmin` remains: it reflects the `org:admin` role in
 * the user's *active* org (the org whose id is in
 * `Identity.organizationId`). Org admins are the top of the hierarchy.
 */
export async function resolveCapabilities(
  _env: Env,
  identity: Identity
): Promise<ResolvedCapabilities> {
  const organizationAdmin = Boolean(
    identity.organizationId && identity.organizationRole === 'org:admin'
  );

  return { organizationAdmin };
}
