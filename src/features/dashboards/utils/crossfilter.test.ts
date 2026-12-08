import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import {
  extractClickCategory,
  isCrossfilterEligible,
  nextCrossfilterValue,
  pickCrossfilterTarget
} from './crossfilter.ts';
import type { DashboardVariable } from '../api/types.ts';

function variable(overrides: Partial<DashboardVariable> & { name: string }): DashboardVariable {
  return { id: overrides.name, type: 'dimension_filter', config: {}, ...overrides };
}

describe('extractClickCategory', () => {
  it('reads bar/line category clicks via params.name', () => {
    assert.equal(
      extractClickCategory({ componentType: 'series', seriesType: 'bar', name: 'Shenzhen' }),
      'Shenzhen'
    );
  });

  it('reads pie slice clicks via params.name', () => {
    assert.equal(
      extractClickCategory({ componentType: 'series', seriesType: 'pie', name: 'BTC' }),
      'BTC'
    );
  });

  it('ignores scatter value clicks', () => {
    assert.equal(
      extractClickCategory({ componentType: 'series', seriesType: 'scatter', name: 12.5 }),
      null
    );
  });

  it('ignores blank / legend / malformed clicks', () => {
    assert.equal(extractClickCategory(null), null);
    assert.equal(extractClickCategory({}), null);
    assert.equal(extractClickCategory({ name: '   ' }), null);
    assert.equal(extractClickCategory({ name: undefined }), null);
  });
});

describe('pickCrossfilterTarget', () => {
  it('returns null when no eligible variable exists', () => {
    assert.equal(pickCrossfilterTarget([variable({ name: 'd', type: 'date_range' })]), null);
    assert.equal(pickCrossfilterTarget([]), null);
  });

  it('prefers dimension_filter over text', () => {
    const text = variable({ name: 'q', type: 'text' });
    const dim = variable({ name: 'chain', type: 'dimension_filter' });
    assert.equal(pickCrossfilterTarget([text, dim]), dim);
    assert.equal(pickCrossfilterTarget([dim, text]), dim);
  });
});

describe('isCrossfilterEligible / nextCrossfilterValue', () => {
  it('only dimension and text variables are eligible', () => {
    assert.equal(isCrossfilterEligible(variable({ name: 'a' })), true);
    assert.equal(isCrossfilterEligible(variable({ name: 'b', type: 'text' })), true);
    assert.equal(isCrossfilterEligible(variable({ name: 'c', type: 'date_range' })), false);
  });

  it('toggles: clicking the applied value clears it', () => {
    assert.equal(nextCrossfilterValue('ETH', 'ETH'), '');
    assert.equal(nextCrossfilterValue('ETH', 'BTC'), 'BTC');
    assert.equal(nextCrossfilterValue('', 'BTC'), 'BTC');
    assert.equal(nextCrossfilterValue(undefined, 'BTC'), 'BTC');
  });
});
