import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { adjacentVersionNo } from './app-version-nav.ts';

describe('adjacentVersionNo', () => {
  it('steps to the older and newer versions regardless of input order', () => {
    assert.equal(adjacentVersionNo([3, 1, 2], 2, -1), 1);
    assert.equal(adjacentVersionNo([3, 1, 2], 2, 1), 3);
  });

  it('returns null at the first and last version', () => {
    assert.equal(adjacentVersionNo([1, 2, 3], 1, -1), null);
    assert.equal(adjacentVersionNo([1, 2, 3], 3, 1), null);
  });

  it('returns null when the current version is unknown', () => {
    assert.equal(adjacentVersionNo([1, 2], 9, -1), null);
    assert.equal(adjacentVersionNo([], 1, 1), null);
  });
});
