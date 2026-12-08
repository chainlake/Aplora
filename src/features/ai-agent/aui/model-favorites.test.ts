import assert from 'node:assert';
import { describe, it } from 'node:test';

import { MAX_RECENTS, toggleId, touchRecentId } from './model-favorites.ts';

describe('model-favorites pure helpers', () => {
  it('toggleId adds a missing id', () => {
    assert.deepStrictEqual(toggleId([], 'm1'), ['m1']);
    assert.deepStrictEqual(toggleId(['m1'], 'm2'), ['m1', 'm2']);
  });

  it('toggleId removes a present id', () => {
    assert.deepStrictEqual(toggleId(['m1', 'm2'], 'm1'), ['m2']);
  });

  it('touchRecentId moves to front, dedupes and caps', () => {
    assert.deepStrictEqual(touchRecentId([], 'm1'), ['m1']);
    assert.deepStrictEqual(touchRecentId(['m1', 'm2'], 'm2'), ['m2', 'm1']);
    assert.deepStrictEqual(touchRecentId(['m1', 'm2'], 'm1'), ['m1', 'm2']);
    const full = ['a', 'b', 'c', 'd', 'e'];
    assert.deepStrictEqual(touchRecentId(full, 'f').length, MAX_RECENTS);
    assert.deepStrictEqual(touchRecentId(full, 'f')[0], 'f');
    assert.deepStrictEqual(touchRecentId(full, 'c'), ['c', 'a', 'b', 'd', 'e']);
  });
});
