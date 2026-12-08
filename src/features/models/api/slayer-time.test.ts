// Semantic-tab time bucketing: only the model's declared time column may
// be bucketed, and only with Gateway-supported grains. Anything else omits
// the field so old requests keep working.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  buildSlayerTimeDimensions,
  isSlayerTimeGrain,
  resolveModelTimeDimension,
  SLAYER_TIME_GRAINS
} from './slayer-time.ts';

const DIMS = [
  { name: 'day', column: 'd' },
  { name: 'created_on', column: 'created_at' }
];

describe('slayer time dimensions', () => {
  test('only the supported grain subset passes the guard', () => {
    for (const grain of SLAYER_TIME_GRAINS) assert.equal(isSlayerTimeGrain(grain), true);
    for (const bad of ['hour', 'minute', 'second', 'week_sunday', 'decade', '', null, undefined, 1]) {
      assert.equal(isSlayerTimeGrain(bad), false);
    }
  });

  test('time dimension resolves only via the declared time column', () => {
    assert.equal(resolveModelTimeDimension(DIMS, 'created_at'), 'created_on');
    assert.equal(resolveModelTimeDimension(DIMS, null), null);
    assert.equal(resolveModelTimeDimension(DIMS, ''), null);
    assert.equal(resolveModelTimeDimension(DIMS, 'missing'), null);
    assert.equal(resolveModelTimeDimension([], 'created_at'), null);
  });

  test('payload is omitted unless both a dimension and a grain are set', () => {
    assert.deepEqual(buildSlayerTimeDimensions('created_on', 'month'), [
      { dimension: 'created_on', granularity: 'month' }
    ]);
    assert.equal(buildSlayerTimeDimensions(null, 'month'), undefined);
    assert.equal(buildSlayerTimeDimensions('created_on', ''), undefined);
    assert.equal(buildSlayerTimeDimensions('created_on', 'none'), undefined);
    assert.equal(buildSlayerTimeDimensions('created_on', 'hour'), undefined);
  });
});
