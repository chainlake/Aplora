// Batch 3a: pure draft validation + QuerySpec assembly.
import assert from 'node:assert';
import { describe, it } from 'node:test';

import {
  defaultMapping,
  draftToQuerySpec,
  emptyDraft,
  metricAliases,
  validateDraft
} from './metric-query-draft.ts';
import type { DraftModelShape } from './metric-query-draft.ts';

const MODEL: DraftModelShape = {
  id: 'model-1',
  timeColumn: 'ordered_at',
  dimensions: [
    { name: 'region', column: 'region' },
    { name: 'day', column: 'ordered_at' }
  ],
  metrics: [{ id: 'm-revenue', name: 'Revenue' }]
};

describe('metric query draft', () => {
  it('requires a model and at least one metric', () => {
    assert.deepStrictEqual(validateDraft(emptyDraft(), MODEL), ['model']);
    assert.deepStrictEqual(validateDraft({ ...emptyDraft('m'), metricIds: [] }, MODEL), [
      'metrics'
    ]);
  });

  it('rejects undeclared dimensions and bad limits', () => {
    const draft = {
      ...emptyDraft('model-1'),
      metricIds: ['m-revenue'],
      groupBy: ['nope'],
      filters: [{ dimension: 'also-nope', op: '=' as const, value: 'x' }],
      orderBy: [],
      limit: 0
    };
    assert.deepStrictEqual(validateDraft(draft, MODEL), [
      'groupBy:nope',
      'filter:also-nope',
      'limit'
    ]);
  });

  it('requires a model time column for timeGrain', () => {
    const draft = {
      ...emptyDraft('model-1'),
      metricIds: ['m'],
      groupBy: ['region'],
      filters: [],
      orderBy: [],
      timeGrain: 'month' as const
    };
    assert.deepStrictEqual(validateDraft(draft, { ...MODEL, timeColumn: null }), ['timeGrain']);
    assert.deepStrictEqual(validateDraft(draft, MODEL), []);
  });

  it('assembles a QuerySpec with single vs multi metric aliases', () => {
    const single = draftToQuerySpec({
      ...emptyDraft('model-1'),
      metricIds: ['m-revenue'],
      groupBy: ['region'],
      filters: [{ dimension: 'region', op: '=', value: 'EMEA' }],
      orderBy: [{ field: 'metric_value', direction: 'desc' }],
      limit: 50
    });
    assert.deepStrictEqual(single, {
      kind: 'metric',
      modelId: 'model-1',
      metrics: ['m-revenue'],
      groupBy: ['region'],
      filters: [{ dimension: 'region', op: '=', value: 'EMEA' }],
      orderBy: [{ field: 'metric_value', direction: 'desc' }],
      limit: 50
    });
    assert.deepStrictEqual(metricAliases(['a']), ['metric_value']);
    assert.deepStrictEqual(metricAliases(['a', 'b']), ['metric_value_0', 'metric_value_1']);
    assert.deepStrictEqual(defaultMapping(['region'], ['metric_value']), {
      x: 'region',
      y: ['metric_value']
    });
    assert.deepStrictEqual(defaultMapping([], ['a']), { y: ['a'] });
  });
});
