import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { Metric, ModelRelationship, ModelSummary } from '../api/types.ts';
import {
  computeModelLayout,
  estimateNodeHeight,
  inferCardinality,
  relationshipCardinalityLabels,
  visibleDimensions,
  visibleMeasures
} from './model-graph.ts';

function model(overrides: Partial<ModelSummary> = {}): ModelSummary {
  return {
    id: overrides.id ?? 'm1',
    orgId: 'org-1',
    dataConnectionId: overrides.dataConnectionId ?? 'dc-1',
    name: overrides.name ?? 'orders',
    baseTable: overrides.baseTable ?? 'public.orders',
    primaryKey: overrides.primaryKey ?? 'id',
    timeColumn: null,
    dimensions:
      overrides.dimensions ??
      Array.from({ length: 8 }, (_, index) => ({
        name: `c${index}`,
        column: `c${index}`,
        type: 'String'
      })),
    source: 'manual',
    createdBy: 'u1',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    scope: 'personal',
    sharedWithUsers: []
  };
}

function metric(overrides: Partial<Metric> = {}): Metric {
  return {
    id: overrides.id ?? 'met1',
    orgId: 'org-1',
    modelId: overrides.modelId ?? 'm1',
    name: overrides.name ?? 'revenue',
    aggregation: overrides.aggregation ?? 'sum',
    expression: overrides.expression ?? 'amount',
    formula: overrides.formula ?? null,
    source: 'manual',
    createdBy: 'u1',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z'
  };
}

function relationship(overrides: Partial<ModelRelationship> = {}): ModelRelationship {
  return {
    id: overrides.id ?? 'rel1',
    orgId: 'org-1',
    sourceModelId: overrides.sourceModelId ?? 'm1',
    sourceModelName: 'orders',
    targetModelId: overrides.targetModelId ?? 'm2',
    targetModelName: 'customers',
    sourceColumns: ['customer_id'],
    targetColumns: ['id'],
    cardinality: overrides.cardinality ?? 'many_to_one',
    crossFilterDirection: 'single',
    isActive: overrides.isActive ?? true,
    joinType: 'left',
    name: 'orders_customers',
    description: null,
    source: 'manual',
    canMutate: true,
    createdBy: 'u1',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z'
  };
}

describe('model canvas graph helpers', () => {
  test('collapsed cards cap columns and measures', () => {
    const orders = model();
    const metrics = Array.from({ length: 6 }, (_, index) =>
      metric({ id: `met${index}`, name: `m${index}` })
    );
    assert.equal(visibleDimensions(orders, false).length, 5);
    assert.equal(visibleDimensions(orders, true).length, 8);
    assert.equal(visibleMeasures(metrics, false).length, 3);
    assert.equal(visibleMeasures(metrics, true).length, 6);
  });

  test('node height grows with expanded content', () => {
    const orders = model();
    const metrics = [metric()];
    assert.ok(
      estimateNodeHeight(orders, metrics, true) > estimateNodeHeight(orders, metrics, false)
    );
  });

  test('cardinality inference follows primary keys', () => {
    const orders = model({ id: 'orders', name: 'orders', primaryKey: 'id' });
    const customers = model({ id: 'customers', name: 'customers', primaryKey: 'id' });
    assert.equal(inferCardinality(orders, customers, 'customer_id', 'id'), 'many_to_one');
    assert.equal(inferCardinality(orders, customers, 'id', 'customer_id'), 'one_to_many');
    assert.equal(inferCardinality(orders, customers, 'id', 'id'), 'one_to_one');
    assert.equal(inferCardinality(orders, customers, 'a', 'b'), 'many_to_one');
  });

  test('cardinality labels read source to target', () => {
    assert.deepEqual(relationshipCardinalityLabels('many_to_one'), { source: '*', target: '1' });
    assert.deepEqual(relationshipCardinalityLabels('one_to_many'), { source: '1', target: '*' });
    assert.deepEqual(relationshipCardinalityLabels('one_to_one'), { source: '1', target: '1' });
    assert.deepEqual(relationshipCardinalityLabels('many_to_many'), { source: '*', target: '*' });
  });

  test('dagre layout positions every model', () => {
    const models = [
      model({ id: 'orders', name: 'orders' }),
      model({ id: 'customers', name: 'customers' })
    ];
    const metricsByModel = new Map([
      ['orders', [metric()]],
      ['customers', []]
    ]);
    const positions = computeModelLayout(models, metricsByModel, [relationship()], 'LR');
    assert.ok(positions.has('orders'));
    assert.ok(positions.has('customers'));
    assert.notDeepEqual(positions.get('orders'), positions.get('customers'));
  });
});
