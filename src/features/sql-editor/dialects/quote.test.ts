import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { qualifiedTableName, quoteIdentifier, quoteStyleFor } from './quote.ts';

describe('quoteStyleFor', () => {
  it('picks double quotes for postgres-likes, duckdb and clickhouse', () => {
    for (const db of ['postgres', 'sqlite', 'duckdb', 'uploads', 'clickhouse', 'oracle', '']) {
      assert.equal(quoteStyleFor(db), 'double');
    }
  });

  it('picks backticks for mysql/bigquery and brackets for mssql', () => {
    assert.equal(quoteStyleFor('mysql'), 'backtick');
    assert.equal(quoteStyleFor('bigquery'), 'backtick');
    assert.equal(quoteStyleFor('mssql'), 'bracket');
  });
});

describe('quoteIdentifier', () => {
  it('leaves safe lowercase names verbatim', () => {
    assert.equal(quoteIdentifier('orders', 'clickhouse'), 'orders');
    assert.equal(quoteIdentifier('sales_2026_q3', 'duckdb'), 'sales_2026_q3');
  });

  it('quotes leading digits, spaces, mixed case and embedded quotes', () => {
    assert.equal(quoteIdentifier('2024sales', 'duckdb'), '"2024sales"');
    assert.equal(quoteIdentifier('Daily Study', 'duckdb'), '"Daily Study"');
    assert.equal(quoteIdentifier('Sheet1', 'duckdb'), '"Sheet1"');
    assert.equal(quoteIdentifier('we"ird', 'duckdb'), '"we""ird"');
    assert.equal(quoteIdentifier('we`ird', 'mysql'), '`we``ird`');
    assert.equal(quoteIdentifier('we]ird', 'mssql'), '[we]]ird]');
  });

  it('quotes reserved words from the dialect list', () => {
    assert.equal(quoteIdentifier('order', 'clickhouse', ['ORDER', 'SELECT']), '"order"');
    assert.equal(quoteIdentifier('user', 'clickhouse', ['ORDER', 'SELECT']), 'user');
  });
});

describe('qualifiedTableName', () => {
  it('joins quoted parts with dots', () => {
    assert.equal(
      qualifiedTableName({ database: 'analytics', table: 'orders' }, 'clickhouse'),
      'analytics.orders'
    );
    assert.equal(
      qualifiedTableName({ database: 'files', table: '2024sales' }, 'duckdb'),
      'files."2024sales"'
    );
    assert.equal(
      qualifiedTableName({ database: 'db', schema: 'My Schema', table: 't' }, 'postgres'),
      'db."My Schema".t'
    );
  });
});
