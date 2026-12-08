// canView: the metadata-level visibility check for the permission system.
//
// "Metadata visibility" means "is this actor allowed to know that this
// resource exists". It is deliberately separate from "can the actor execute
// queries against this resource" — that second question is row/column-level
// authorization and lives outside this module (see permission-model §0
// principle 4 and §3.1 final paragraph).
//
// The function is pure and synchronous. `ViewContext` carries only the
// identity fields the check reads.

import type { ResourcePermission, ViewContext } from './types';

/**
 * Returns true if the actor in `ctx` is allowed to see the resource
 * (its metadata / listing entry). Returns false otherwise.
 *
 * Rules (in order of evaluation):
 *   1. Point-to-point share via `shared_with_users` always wins, regardless
 *      of scope. This is the highest-priority exception (permission-model
 *      §2 / §3.1).
 *   2. `scope === 'platform'`: visible to every authenticated user.
 *   3. `scope === 'org'`: visible to every user in the same org.
 *   4. `scope === 'personal'`: visible only to the owner.
 */
export function canView(ctx: ViewContext, resource: ResourcePermission): boolean {
  // Rule 1: shared_with_users is the top-priority exception.
  if (resource.sharedWithUsers.includes(ctx.identity.sub)) return true;

  switch (resource.scope) {
    case 'platform':
      return true;
    case 'org':
      return resource.orgId === ctx.identity.orgId;
    case 'personal':
      return resource.ownerUserId === ctx.identity.sub;
    default:
      // Exhaustiveness guard — Scope is a closed union, so this should be
      // unreachable. But `resource.scope` is ultimately a string read out
      // of the database, and TypeScript's exhaustiveness check only
      // protects against code paths that construct a ResourcePermission
      // in-process — it says nothing about a stray legacy row (e.g. one
      // that predates a scope migration, or was written by a bug) still
      // holding a value like the retired 'project'. `never` is assignable
      // to any type including this function's `boolean` return, so a
      // naive `return resource.scope as never` here would silently return
      // the raw string at runtime — and a non-empty string is truthy,
      // which would make canView fail OPEN for exactly the malformed-data
      // case it most needs to fail closed for. Explicit `return false`
      // instead: deny, don't guess.
      return false;
  }
}
