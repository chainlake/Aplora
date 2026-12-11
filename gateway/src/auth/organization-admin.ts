// Identity-only authorization helpers used by API handlers. Functions fail
// closed by throwing -- callers should treat the throw as a 403.
//
// The platform tier was removed: org admins are the top of the hierarchy
// (org -> user). `requirePlatformAdmin` is gone; every former platform gate
// now requires `org:admin` of the caller's own active org.

import type { Identity } from '../types';

export function requireOrganizationAdmin(ctx: Identity): string {
  if (!ctx.organizationId || ctx.organizationRole !== 'org:admin') {
    throw new Error('Organization administrator access required.');
  }
  return ctx.organizationId;
}
