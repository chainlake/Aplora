// Identity-only authorization helpers used by API handlers. Both functions
// fail closed by throwing -- callers should treat the throw as a 403.
// Documented behavior:
//   - `requirePlatformAdmin`: true iff the caller holds the `platform_admin`
//     Zitadel Project Role (a flag carried on `Identity.platformRole`,
//     independent of any org membership). Nothing more.
//   - `requireOrganizationAdmin`: true iff the caller is `org:admin` of
//     their own active org. The org role is checked independently of
//     `platformRole` -- a `platform_admin` with no org role, or an
//     `org:admin` with no `platform_admin` role, each only pass the gate
//     that's meant for them, never both.

import type { Identity } from '../types';

export function requirePlatformAdmin(ctx: Identity): void {
  if (ctx.platformRole !== 'platform_admin') {
    throw new Error('Platform administrator access required.');
  }
}

export function requireOrganizationAdmin(ctx: Identity): string {
  if (!ctx.organizationId || ctx.organizationRole !== 'org:admin') {
    throw new Error('Organization administrator access required.');
  }
  return ctx.organizationId;
}
