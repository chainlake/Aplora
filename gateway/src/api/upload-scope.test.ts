import { describe, expect, test } from 'bun:test';

import { uploadOwnerOrgIds, uploadOwnerOrgFilter } from './upload-scope';

describe('uploadOwnerOrgIds', () => {
  test('workspace ctx also matches the personal namespace', () => {
    expect(uploadOwnerOrgIds({ orgId: 'org-1', sub: 'u-9' })).toEqual(['org-1', 'user:u-9']);
  });

  test('personal ctx does not duplicate the org', () => {
    expect(uploadOwnerOrgIds({ orgId: 'user:u-9', sub: 'u-9' })).toEqual(['user:u-9', 'user:u-9']);
  });

  test('filter fragment is a two-slot IN clause', () => {
    expect(uploadOwnerOrgFilter()).toBe('org_id IN (?, ?)');
  });
});
