import { describe, expect, test } from 'bun:test';
import { canPromote, canPromoteScope } from './can-promote';
import type { ResourcePermission } from './types';

const baseResource = (overrides: Partial<ResourcePermission> = {}): ResourcePermission => ({
  id: 'rp-1',
  resourceType: 'data_source',
  resourceId: 'ds-1',
  orgId: 'org-1',
  ownerUserId: 'u-owner',
  ownerProjectId: 'p-1',
  scope: 'personal',
  sharedWithProjects: [],
  sharedWithUsers: [],
  promotedBy: null,
  promotedAt: null,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  ...overrides
});

// docs §1: `org:admin` and `org:member` are the only two org-scoped roles.
// docs §3.3: `platform_admin` is a separate, orthogonal Zitadel Project
// Role, checked via `platformRole: 'platform_admin' | 'user'`.
const orgAdmin = { sub: 'u-admin', organizationRole: 'org:admin', platformRole: 'user' as const };
const orgMember = { sub: 'u-member', organizationRole: 'org:member', platformRole: 'user' as const };
const platformAdmin = { sub: 'u-platform', organizationRole: 'org:member', platformRole: 'platform_admin' as const };
const platformAdminAlsoOrgAdmin = { sub: 'u-both', organizationRole: 'org:admin', platformRole: 'platform_admin' as const };
const outsider = { sub: 'u-out', organizationRole: 'org:member', platformRole: 'user' as const };
const nonMemberOwner = { sub: 'u-owner', organizationRole: 'org:member', platformRole: 'user' as const };

describe('canPromote — promote to org', () => {
  test('org admin can directly promote to org', () => {
    expect(canPromote(orgAdmin, baseResource(), 'org')).toBe(true);
  });

  test('the resource owner can directly promote their own resource to org (§3.2)', () => {
    // §3.2: the owner is treated like an admin for promoting their own
    // personal->org resource; this is the one direct-promote path
    // available to non-admins.
    expect(canPromote(nonMemberOwner, baseResource(), 'org')).toBe(true);
  });

  test('an org member who is not the resource owner cannot directly promote to org (must request approval)', () => {
    // The owner's own `sub` does not match this actor's, so the only
    // direct path is via `org:admin` -- which this actor doesn't have.
    expect(canPromote(orgMember, baseResource(), 'org')).toBe(false);
  });

  test('outsider (org:member of a different org, or no admin role) cannot promote to org', () => {
    expect(canPromote(outsider, baseResource(), 'org')).toBe(false);
  });
});

describe('canPromote — promote to platform', () => {
  test('a user with the platform_admin Project Role can promote to platform (§3.3)', () => {
    // This user is a plain `org:member` of no particular org -- the
    // `platform_admin` role is sufficient on its own.
    expect(canPromote(platformAdmin, baseResource(), 'platform')).toBe(true);
  });

  test('a user who is both platform_admin AND org:admin can promote to platform', () => {
    // docs §6.4 invariant: the two roles are checked independently;
    // holding both should compose, not be a contradiction.
    expect(canPromote(platformAdminAlsoOrgAdmin, baseResource(), 'platform')).toBe(true);
  });

  test('an ordinary org admin (no platform_admin) cannot promote to platform', () => {
    expect(canPromote(orgAdmin, baseResource(), 'platform')).toBe(false);
  });

  test('an org member (no platform_admin) cannot promote to platform', () => {
    expect(canPromote(orgMember, baseResource(), 'platform')).toBe(false);
  });

  test('the resource owner (no platform_admin) cannot promote to platform', () => {
    // Even owning the resource does not grant platform-scope rights;
    // only `platform_admin` does.
    expect(canPromote(nonMemberOwner, baseResource(), 'platform')).toBe(false);
  });
});

describe('canPromoteScope', () => {
  const derived = baseResource({ scope: 'personal' });
  const basePersonal = baseResource({ scope: 'personal' });
  const baseOrg = baseResource({ scope: 'org' });
  const basePlatform = baseResource({ scope: 'platform' });

  test('target <= base is allowed', () => {
    expect(canPromoteScope(derived, baseOrg, 'org')).toBe(true);
    expect(canPromoteScope(derived, baseOrg, 'personal')).toBe(true);
  });

  test('target > base is rejected', () => {
    expect(canPromoteScope(derived, basePersonal, 'org')).toBe(false);
    expect(canPromoteScope(derived, basePersonal, 'platform')).toBe(false);
  });

  test('personal base allows only personal target', () => {
    expect(canPromoteScope(derived, basePersonal, 'personal')).toBe(true);
    expect(canPromoteScope(derived, basePersonal, 'org')).toBe(false);
  });

  test('org base allows personal/org, rejects platform', () => {
    expect(canPromoteScope(derived, baseOrg, 'personal')).toBe(true);
    expect(canPromoteScope(derived, baseOrg, 'org')).toBe(true);
    expect(canPromoteScope(derived, baseOrg, 'platform')).toBe(false);
  });

  test('platform base allows every target', () => {
    expect(canPromoteScope(derived, basePlatform, 'personal')).toBe(true);
    expect(canPromoteScope(derived, basePlatform, 'org')).toBe(true);
    expect(canPromoteScope(derived, basePlatform, 'platform')).toBe(true);
  });
});
