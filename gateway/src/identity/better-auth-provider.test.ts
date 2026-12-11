// Regression test for the provider-creation 403:
// organizationRole must be the API role ('org:admin' | 'org:member'),
// never the raw workspace role ('owner' | 'admin' | ...). A raw 'admin'
// failed the `!== 'org:admin'` gates and locked real org admins out.

import { describe, expect, test } from 'bun:test';

import { resolveOrgApiRole } from './better-auth-provider';

describe('resolveOrgApiRole', () => {
  test('workspace admin/owner map to org:admin', () => {
    expect(resolveOrgApiRole('admin')).toBe('org:admin');
    expect(resolveOrgApiRole('owner')).toBe('org:admin');
    expect(resolveOrgApiRole('org:admin')).toBe('org:admin');
  });

  test('everything else maps to org:member', () => {
    expect(resolveOrgApiRole('member')).toBe('org:member');
    expect(resolveOrgApiRole('viewer')).toBe('org:member');
    expect(resolveOrgApiRole(undefined)).toBe('org:member');
    expect(resolveOrgApiRole('')).toBe('org:member');
  });
});
