import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { assembleGroundingBundle, bundleIsEmpty, extractTableRefs } from './recall-context.ts';

describe('extractTableRefs', () => {
  test('finds db.table refs in FROM and JOIN', () => {
    assert.deepEqual(
      extractTableRefs(
        'SELECT * FROM analytics.orders o JOIN analytics.customers c ON c.id = o.cid'
      ),
      [
        { database: 'analytics', table: 'orders' },
        { database: 'analytics', table: 'customers' }
      ]
    );
  });

  test('finds db.schema.table refs without duplicating the prefix', () => {
    assert.deepEqual(extractTableRefs('SELECT * FROM pg.public.orders'), [
      { database: 'pg', schema: 'public', table: 'orders' }
    ]);
  });

  test('ignores identifiers in comments and string literals', () => {
    assert.deepEqual(
      extractTableRefs("-- FROM analytics.fake\nSELECT 'FROM analytics.nope' AS x"),
      []
    );
  });

  test('dedupes case-insensitively', () => {
    assert.deepEqual(extractTableRefs('SELECT * FROM DB.Orders JOIN db.orders ON true'), [
      { database: 'DB', table: 'Orders' }
    ]);
  });
});

describe('assembleGroundingBundle', () => {
  test('combines columns, related models/metrics, keeps source local', () => {
    const bundle = assembleGroundingBundle({
      refs: [
        { database: 'analytics', table: 'orders' },
        { database: 'analytics', table: 'pageviews' }
      ],
      tableColumns: { 'analytics..orders': [{ name: 'order_id', type: 'BIGINT' }] },
      models: [
        { id: 'm-1', name: 'Orders model', baseTable: 'analytics.orders' },
        { id: 'm-2', name: 'Events model', baseTable: 'analytics.events' }
      ],
      metrics: [
        { name: 'revenue', formula: 'SUM(amount)', modelId: 'm-1' },
        { name: 'visits', formula: 'COUNT(*)', modelId: 'm-2' },
        { name: 'orphan', formula: '1' }
      ]
    });
    assert.equal(bundle.v, 1);
    assert.equal(bundle.source, 'local');
    assert.deepEqual(bundle.tables[0], {
      name: 'orders',
      database: 'analytics',
      schema: undefined,
      columns: [{ name: 'order_id', type: 'BIGINT' }]
    });
    assert.deepEqual(bundle.tables[1].columns, []);
    // Metrics bound to related models survive; model-scoped leftovers are
    // dropped, but modeless (org-wide) metrics are kept — never silently
    // drop a user-defined caliber.
    assert.deepEqual(
      bundle.metrics.map((m) => m.name),
      ['revenue', 'orphan']
    );
    assert.equal(bundleIsEmpty(bundle), false);
  });

  test('empty bundle reports empty', () => {
    const bundle = assembleGroundingBundle({ refs: [], tableColumns: {} });
    assert.equal(bundleIsEmpty(bundle), true);
  });
});
