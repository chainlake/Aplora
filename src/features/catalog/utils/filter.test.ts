import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { buildCatalogOpenParams, filterCatalogNames } from './filter.ts';

describe('filterCatalogNames', () => {
  test('returns all items on empty query', () => {
    const items = [{ name: 'orders' }, { name: 'customers' }];
    assert.deepEqual(filterCatalogNames(items, '  '), items);
  });

  test('matches case-insensitively', () => {
    const items = [{ name: 'Orders' }, { name: 'customers' }];
    assert.deepEqual(filterCatalogNames(items, 'ord'), [{ name: 'Orders' }]);
  });

  test('returns empty when nothing matches', () => {
    assert.deepEqual(filterCatalogNames([{ name: 'a' }], 'zzz'), []);
  });
});

describe('buildCatalogOpenParams', () => {
  test('builds sql-editor deep-link params with connection', () => {
    const params = buildCatalogOpenParams({
      database: 'db',
      table: 'orders',
      connectionId: 'conn-1'
    });
    assert.equal(params.get('database'), 'db');
    assert.equal(params.get('table'), 'orders');
    assert.equal(params.get('conn'), 'conn-1');
  });

  test('omits empty fields', () => {
    const params = buildCatalogOpenParams({});
    assert.deepEqual([...params.keys()], []);
  });
});
