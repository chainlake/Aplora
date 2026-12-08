// canMutateResource -- the single mutate-authorization gate for every
// resource_permissions-backed resource type (dashboards, semantic models,
// saved queries; more can adopt this as they're built).
//
// Implements docs/chainlake-permission-model.md §3.4 ("team-shared means
// team-editable"): once a resource is `org`- or `platform`-scoped, any
// member of its owning org (admin OR member -- the two roles are equivalent
// on the content-edit surface, §1) may edit it, not just the resource's own
// owner or an org admin. Cross-org actors are always denied.
//
// The "what role is the caller" check is intentionally NOT done here --
// the only role that matters for `canMutate` is "are you in the owning
// org?". Organization-administration powers (members / security / audit
// / direct-promote-to-org) are checked elsewhere (see
// `requireOrganizationAdmin` in src/auth/platform-admin.ts, and the
// per-endpoint gates in src/api/org-admin.ts).

import type { Identity } from '../types';
import type { ResourcePermission } from './types';

export async function canMutateResource(ctx: Identity, rp: ResourcePermission): Promise<boolean> {
  // Cross-org actors never mutate a resource owned by a different org,
  // regardless of scope. canView already enforces this for read access;
  // re-stating it here keeps the two functions in lockstep (an actor
  // who cannot see a resource can also never edit it).
  //
  // Uses the SAME `ctx.organizationId ?? ctx.orgId` resolution the API
  // handlers use (see src/api/data-connections.ts's handleSharedWith,
  // src/api/dashboard.ts's loadVisibleDashboard, etc.) to pick the
  // "real org id" off the identity. This is important because
  // `Identity.orgId` is reserved for the personal-namespace string
  // (`user:${userId}`), the same shape that survived the Clerk -> Zitadel
  // migration; mixing it up with the organization id is a long-standing
  // footgun in this codebase (see the comment on
  // src/connectors/connector.test.ts's makeIdentity for an example of a
  // test fixture that distinguishes the two precisely to keep the bug
  // from re-emerging).
  const orgId = ctx.organizationId ?? ctx.orgId;
  if (rp.orgId !== orgId) return false;

  if (rp.ownerUserId === ctx.sub) return true;
  if (rp.scope === 'personal') return false;
  // §3.4: scope is 'org' or 'platform', actor is in the same org. The
  // distinction between `org:admin` and `org:member` does not enter this
  // function -- both roles have identical edit rights on a shared
  // resource, per docs §1 ("admin and member agree on content").
  return rp.scope === 'org' || rp.scope === 'platform';
}
