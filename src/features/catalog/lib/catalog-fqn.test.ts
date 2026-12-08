import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { datasetFqn, metricFqn, modelFqn, tableFqn, volumeFqn } from './catalog-fqn.ts';

describe('catalog fqn builders', () => {
  test('foreign tables join connection, database, optional schema, and table', () => {
    assert.equal(
      tableFqn('Orders PG', 'analytics', undefined, 'orders'),
      'Orders PG.analytics.orders'
    );
    assert.equal(tableFqn('Orders PG', 'shop', 'public', 'orders'), 'Orders PG.shop.public.orders');
  });

  test('system catalogs use the chainlake namespace', () => {
    assert.equal(datasetFqn('Revenue'), 'chainlake.datasets.Revenue');
    assert.equal(modelFqn('Orders'), 'chainlake.metrics.Orders');
    assert.equal(metricFqn('Total revenue'), 'chainlake.metrics.Total revenue');
  });

  test('volume files address R2 paths with dotted names intact', () => {
    assert.equal(volumeFqn('docs/2024', 'report.pdf'), 'volume.docs/2024/report.pdf');
    assert.equal(volumeFqn(null, 'root.csv'), 'volume.root.csv');
  });
});
