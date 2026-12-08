import { describe, expect, test } from 'bun:test';
import { canView } from './can-view';
import type { ResourcePermission, ViewContext } from './types';

const baseResource = (overrides: Partial<ResourcePermission> = {}): ResourcePermission => ({
  id: 'rp-1',
  resourceType: 'data_source',
  resourceId: 'ds-1',
  orgId: 'org-1',
  ownerUserId: 'u-owner',
  ownerProjectId: 'p-1',
  scope: 'org',
  sharedWithProjects: [],
  sharedWithUsers: [],
  promotedBy: null,
  promotedAt: null,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  ...overrides
});

const baseContext = (overrides: Partial<ViewContext> = {}): ViewContext => ({
  identity: {
    sub: 'u-actor',
    orgId: 'org-1',
    organizationRole: 'org:member',
    platformRole: 'user'
  },
  ...overrides
});

describe('canView — personal scope', () => {
  test('owner can see their own personal resource', () => {
    const ctx = baseContext({ identity: { sub: 'u-owner', orgId: 'org-1', organizationRole: 'org:member', platformRole: 'user' } });
    const resource = baseResource({ scope: 'personal', ownerUserId: 'u-owner' });
    expect(canView(ctx, resource)).toBe(true);
  });

  test('non-owner cannot see someone else\'s personal resource', () => {
    const resource = baseResource({ scope: 'personal', ownerUserId: 'u-someone-else' });
    expect(canView(baseContext(), resource)).toBe(false);
  });

  test('shared_with_users overrides personal scope', () => {
    const resource = baseResource({ scope: 'personal', ownerUserId: 'u-someone-else', sharedWithUsers: ['u-actor'] });
    expect(canView(baseContext(), resource)).toBe(true);
  });
});

describe('canView — org scope', () => {
  test('member of same org can see org-scoped resource', () => {
    const resource = baseResource({ scope: 'org', ownerProjectId: null });
    const ctx = baseContext({ identity: { sub: 'u-actor', orgId: 'org-1', organizationRole: 'org:member', platformRole: 'user' } });
    expect(canView(ctx, resource)).toBe(true);
  });

  test('user from a different org cannot see org-scoped resource', () => {
    const resource = baseResource({ scope: 'org', orgId: 'org-1' });
    const ctx = baseContext({ identity: { sub: 'u-actor', orgId: 'org-2', organizationRole: 'org:member', platformRole: 'user' } });
    expect(canView(ctx, resource)).toBe(false);
  });

  test('shared_with_users wins over org mismatch', () => {
    const resource = baseResource({ scope: 'org', orgId: 'org-1', sharedWithUsers: ['u-actor'] });
    const ctx = baseContext({ identity: { sub: 'u-actor', orgId: 'org-2', organizationRole: 'org:member', platformRole: 'user' } });
    expect(canView(ctx, resource)).toBe(true);
  });

  test('a project (owner_project_id) has no bearing on visibility -- it is organizational furniture, not a permission boundary (docs §2/§3.1)', () => {
    const resource = baseResource({ scope: 'org', ownerProjectId: 'p-1' });
    // No project-membership concept exists anymore at all -- canView takes
    // no such input -- so any same-org member sees an org-scoped resource
    // regardless of which project folder it happens to be filed under.
    const ctx = baseContext({ identity: { sub: 'u-actor', orgId: 'org-1', organizationRole: 'org:member', platformRole: 'user' } });
    expect(canView(ctx, resource)).toBe(true);
  });
});

describe('canView — platform scope', () => {
  test('any authenticated user can see platform-scoped resource', () => {
    const resource = baseResource({ scope: 'platform', orgId: 'org-1', ownerProjectId: null });
    const ctx = baseContext({ identity: { sub: 'u-actor', orgId: 'org-2', organizationRole: 'org:member', platformRole: 'user' } });
    expect(canView(ctx, resource)).toBe(true);
  });

  test('platform-scope resource is visible with no special context', () => {
    const resource = baseResource({ scope: 'platform' });
    expect(canView(baseContext(), resource)).toBe(true);
  });
});
