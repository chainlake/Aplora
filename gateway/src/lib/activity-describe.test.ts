import { describe, expect, test } from 'bun:test';

import { describeActivityKey, extractPayloadChanges } from '../lib/activity-describe';

describe('describeActivityKey', () => {
  test('Logto CamelCase keys', () => {
    expect(describeActivityKey('CreateUser')).toEqual({
      action: 'created',
      actionLabel: 'Created',
      resourceName: 'User',
      resourceType: undefined
    });
    expect(describeActivityKey('UpdateApplicationMfa')).toEqual({
      action: 'updated',
      actionLabel: 'Updated',
      resourceName: 'Application MFA',
      resourceType: 'Application'
    });
    expect(describeActivityKey('DeleteOrganization')).toEqual({
      action: 'deleted',
      actionLabel: 'Deleted',
      resourceName: 'Organization',
      resourceType: undefined
    });
  });

  test('Zitadel dotted keys', () => {
    expect(describeActivityKey('user.human.password.changed')).toEqual({
      action: 'updated',
      actionLabel: 'Updated',
      resourceName: 'Password',
      resourceType: undefined
    });
    expect(describeActivityKey('user.human.email.verified')).toEqual({
      action: 'other',
      actionLabel: 'Verified',
      resourceName: 'Email',
      resourceType: undefined
    });
  });

  test('missing and unknown keys', () => {
    expect(describeActivityKey(undefined).action).toBe('other');
    const described = describeActivityKey('FrobnicateWidget');
    expect(described.action).toBe('other');
    expect(described.actionLabel).toBe('Frobnicate');
    expect(described.resourceName).toBe('Widget');
  });
});

describe('extractPayloadChanges', () => {
  test('before/after diff', () => {
    expect(
      extractPayloadChanges({ before: { plan: 'free', seats: 1 }, after: { plan: 'pro', seats: 1 } })
    ).toEqual([{ path: 'Plan', before: 'free', after: 'pro' }]);
  });

  test('scalar fields, id-ish keys skipped, capped', () => {
    const payload = { userId: 'u1', displayName: 'Mike', logKey: 'x', enabled: true };
    expect(extractPayloadChanges(payload)).toEqual([
      { path: 'Display › Name', after: 'Mike' },
      { path: 'Enabled', after: 'true' }
    ]);
  });

  test('non-objects yield nothing', () => {
    expect(extractPayloadChanges(null)).toEqual([]);
    expect(extractPayloadChanges('nope')).toEqual([]);
    expect(extractPayloadChanges([1, 2])).toEqual([]);
    expect(extractPayloadChanges({})).toEqual([]);
  });
});
