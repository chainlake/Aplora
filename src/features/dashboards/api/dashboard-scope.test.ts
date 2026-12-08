// Batch 1: legacy scope normalization (personal | org | platform).
import assert from 'node:assert';
import { describe, it } from 'node:test';

import { normalizeDashboardScope } from './types.ts';

describe('normalizeDashboardScope', () => {
  it('keeps the unified scopes untouched', () => {
    assert.strictEqual(normalizeDashboardScope('personal'), 'personal');
    assert.strictEqual(normalizeDashboardScope('org'), 'org');
    assert.strictEqual(normalizeDashboardScope('platform'), 'platform');
  });

  it('maps the retired project scope (and junk) to org', () => {
    assert.strictEqual(normalizeDashboardScope('project'), 'org');
    assert.strictEqual(normalizeDashboardScope(undefined), 'org');
    assert.strictEqual(normalizeDashboardScope('shared'), 'org');
  });
});
