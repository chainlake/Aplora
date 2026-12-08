import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

// Vendor logo coverage mirrors the category map: every type the gallery
// can show must resolve to a real brand mark, never the lettermark
// fallback. Unknown/future types intentionally fall back.
import { hasBrandMark } from './vendor-logo-data.ts';

const SERVABLE_TYPES = [
  'postgresql',
  'mysql',
  'mariadb',
  'sqlite',
  'clickhouse',
  'duckdb',
  'pinot',
  'starrocks',
  'doris',
  'tidb',
  'oceanbase',
  'singlestore',
  'cockroachdb',
  'timescaledb',
  'greenplum',
  'yugabytedb',
  'risingwave',
  'bigquery',
  'snowflake',
  'databricks',
  'trino',
  'presto',
  'elasticsearch',
  'opensearch'
];

describe('hasBrandMark', () => {
  test('every servable type has a real brand mark', () => {
    for (const name of SERVABLE_TYPES) {
      assert.equal(hasBrandMark(name), true, name);
      assert.equal(hasBrandMark(name.toUpperCase()), true, `${name} (case)`);
    }
  });

  test('unmapped types fall back to the lettermark', () => {
    assert.equal(hasBrandMark('voltdb'), false);
    assert.equal(hasBrandMark(''), false);
  });
});
