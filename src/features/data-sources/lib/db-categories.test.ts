import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { DB_CATEGORIES, dbCategoryOf, filterGalleryTypes } from './db-categories.ts';

// Every type the connector registry can serve today must have an explicit
// category. If the registry gains a type, add it to the map — do not
// "fix" this test by deleting the entry.
const KNOWN_TYPES: Array<[string, 'relational' | 'olap' | 'search' | 'local']> = [
  ['postgresql', 'relational'],
  ['mysql', 'relational'],
  ['mariadb', 'relational'],
  ['mssql', 'relational'],
  ['oracle', 'relational'],
  ['tidb', 'relational'],
  ['oceanbase', 'relational'],
  ['cockroachdb', 'relational'],
  ['timescaledb', 'relational'],
  ['greenplum', 'relational'],
  ['yugabytedb', 'relational'],
  ['db2', 'relational'],
  ['sap_hana', 'relational'],
  ['firebird', 'relational'],
  ['sybase', 'relational'],
  ['singlestore', 'relational'],
  ['clickhouse', 'olap'],
  ['snowflake', 'olap'],
  ['bigquery', 'olap'],
  ['redshift', 'olap'],
  ['databricks', 'olap'],
  ['trino', 'olap'],
  ['presto', 'olap'],
  ['hive', 'olap'],
  ['spark', 'olap'],
  ['starrocks', 'olap'],
  ['doris', 'olap'],
  ['druid', 'olap'],
  ['pinot', 'olap'],
  ['risingwave', 'olap'],
  ['vertica', 'olap'],
  ['teradata', 'olap'],
  ['exasol', 'olap'],
  ['monetdb', 'olap'],
  ['cratedb', 'olap'],
  ['elasticsearch', 'search'],
  ['opensearch', 'search'],
  ['duckdb', 'local'],
  ['sqlite', 'local']
];

describe('dbCategoryOf', () => {
  test('every known registry type has its documented category', () => {
    for (const [name, category] of KNOWN_TYPES) {
      assert.equal(dbCategoryOf(name), category, name);
      assert.equal(dbCategoryOf(name.toUpperCase()), category, `${name} (case)`);
    }
  });

  test('unknown future types fall back to relational', () => {
    assert.equal(dbCategoryOf('kafka'), 'relational');
    assert.equal(dbCategoryOf(''), 'relational');
  });

  test('category list covers all four buckets exactly once', () => {
    assert.deepEqual(DB_CATEGORIES, ['relational', 'olap', 'search', 'local']);
  });
});

describe('filterGalleryTypes', () => {
  const types = [
    { name: 'postgresql', label: 'PostgreSQL' },
    { name: 'mysql', label: 'MySQL' },
    { name: 'clickhouse', label: 'ClickHouse' },
    { name: 'duckdb', label: 'DuckDB' }
  ];

  test('all + empty query returns everything', () => {
    assert.equal(filterGalleryTypes(types, { category: 'all', query: '' }).length, 4);
  });

  test('category narrows, query matches name or label case-insensitively', () => {
    assert.deepEqual(
      filterGalleryTypes(types, { category: 'relational', query: '' }).map((t) => t.name),
      ['postgresql', 'mysql']
    );
    assert.deepEqual(
      filterGalleryTypes(types, { category: 'all', query: '  HOUSE ' }).map((t) => t.name),
      ['clickhouse']
    );
    assert.deepEqual(
      filterGalleryTypes(types, { category: 'olap', query: 'duck' }).map((t) => t.name),
      []
    );
  });
});
