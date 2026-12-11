// Helpers that gate resource-creation paths on admin roles. The resource
// type matters less than the role shape: any resource whose default
// creation scope is "org" needs the same gate. Keeping the check here
// lets future resource types reuse it without re-implementing the SQL.

import type { Env, Identity } from '../types';

/**
 * True when `identity` may directly create an *org-scoped* record of any
 * shareable resource type.
 *
 * Narrowed to *only* `org:admin` -- `org:member` cannot self-promote
 * into the org scope: even though they share the same edit rights on an
 * existing `org`-scoped resource (docs §3.4), they should not be able to
 * publish a credential-bearing resource to the whole org without an
 * `org:admin` signing off. This aligns with `canPromote` (see
 * src/permissions/can-promote.ts), which treats `org:member` as someone
 * who may *request* a scope bump but never *perform* one.
 *
 * Platform-scope promotion is a separate, gated flow (also `org:admin`).
 *
 * The `env` parameter is preserved so the signature stays stable for
 * callers (and so future widening that does need a DB lookup does not
 * require touching every call site).
 */
export async function userCanCreateOrgLevelResource(
  _env: Env,
  identity: Identity
): Promise<boolean> {
  return identity.organizationRole === 'org:admin';
}
