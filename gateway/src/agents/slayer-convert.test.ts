// Tests for the ChainLake → SLayer converter (Phase 2a).
// Naming cases mirror D0-2 (incl. the `user:<sub>` personal namespace);
// dialect/type cases mirror SLayer v1.5.0 (`slayer/sql/dialects/*` aliases,
// `DataType` enum, `ModelMeasure{formula}`).

import { describe, expect, test } from 'bun:test';

import {
  buildSlayerNameMaps,
  metricToMeasureFormula,
  SLAYER_NAME_RE,
  sanitizeSlayerSegment,
  slayerColumnType,
  slayerDatasourceName,
  slayerDatasourceType,
  slayerModelName,
  slayerOrgPrefix,
  slayerRealOrgId,
  toSlayerDatasourceStub,
  toSlayerModel
} from './slayer-convert';

describe('D0-2 SLayer naming', () => {
  test('real org wins over the synthetic personal namespace', () => {
    expect(slayerRealOrgId('org-123', 'user:sub-1')).toBe('org-123');
    expect(slayerRealOrgId(null, 'user:sub-1')).toBe('user:sub-1');
    expect(slayerRealOrgId(undefined, 'org-123')).toBe('org-123');
  });

  test('forbidden characters become underscores, reserved prefix is defused', () => {
    expect(sanitizeSlayerSegment('user:sub-1')).toBe('user_sub_1');
    expect(sanitizeSlayerSegment('a.b/c')).toBe('a_b_c');
    expect(sanitizeSlayerSegment('__slayer_x')).toBe('__slayer_x_');
    expect(sanitizeSlayerSegment('9lives')).toBe('_9lives');
    expect(sanitizeSlayerSegment('')).toBe('_');
  });

  test('prefixed names satisfy the gateway enforcement regex', () => {
    expect(slayerOrgPrefix('org-123')).toBe('org_org_123');
    expect(slayerDatasourceName('org-123', 'Warehouse')).toBe('org_org_123__Warehouse');
    expect(slayerModelName('user:sub-1', 'orders')).toBe('org_user_sub_1__orders');
    for (const name of [
      slayerDatasourceName('org-123', 'Warehouse'),
      slayerModelName('org-123', 'bsc_dex_swap')
    ]) {
      expect(SLAYER_NAME_RE.test(name)).toBe(true);
    }
    expect(SLAYER_NAME_RE.test('org_o__x.y')).toBe(false);
    expect(SLAYER_NAME_RE.test('orders')).toBe(false);
  });
});

describe('datasource type mapping (v1.5.0 aliases)', () => {
  test('known engines map to their SLayer ds type', () => {
    expect(slayerDatasourceType('clickhouse')).toBe('clickhouse');
    expect(slayerDatasourceType('PostgreSQL')).toBe('postgres');
    expect(slayerDatasourceType('mysql')).toBe('mysql');
    expect(slayerDatasourceType('SQLServer')).toBe('mssql');
    expect(slayerDatasourceType('trino')).toBe('trino');
  });

  test('unknown engines return null so the caller skips loudly', () => {
    expect(slayerDatasourceType('fakedb')).toBeNull();
    expect(slayerDatasourceType('')).toBeNull();
  });
});

describe('column type mapping', () => {
  test('common physical types fold to SLayer DataType', () => {
    expect(slayerColumnType('bigint')).toBe('INT');
    expect(slayerColumnType('DECIMAL(18, 2)')).toBe('DOUBLE');
    expect(slayerColumnType('boolean')).toBe('BOOLEAN');
    expect(slayerColumnType('date')).toBe('DATE');
    expect(slayerColumnType('timestamp with time zone')).toBe('TIMESTAMP');
  });

  test('blank and unknown stay groupable TEXT, never opaque', () => {
    expect(slayerColumnType(undefined)).toBe('TEXT');
    expect(slayerColumnType('')).toBe('TEXT');
    expect(slayerColumnType('point')).toBe('TEXT');
  });
});

describe('metric to measure formula', () => {
  test('stored formula wins over the legacy triple', () => {
    expect(
      metricToMeasureFormula({
        name: 'aov',
        aggregation: 'avg',
        expression: 'amount',
        formula: 'sum(revenue) / count(*)'
      })
    ).toBe('sum(revenue) / count(*)');
  });

  test('legacy triple renders as agg(expr), bare count star', () => {
    expect(metricToMeasureFormula({ name: 'n', aggregation: 'count' })).toBe('count(*)');
    expect(
      metricToMeasureFormula({ name: 'rev', aggregation: 'sum', expression: 'amount' })
    ).toBe('sum(amount)');
    expect(
      metricToMeasureFormula({ name: 'u', aggregation: 'count_distinct', expression: 'uid' })
    ).toBe('count_distinct(uid)');
  });
});

describe('model document', () => {
  const dimensions = [
    { name: 'status', column: 'status', type: 'varchar' },
    { name: 'amount', column: 'amount', type: 'decimal(10,2)' }
  ];

  test('plain table refs compile to sql_table with pk flags', () => {
    const doc = toSlayerModel(
      { name: 'orders', baseTable: 'public.orders', primaryKey: 'id', dimensions },
      [{ name: 'rev', aggregation: 'sum', expression: 'amount' }],
      { orgId: 'org-123', datasourceName: 'org_org_123__wh' }
    );
    expect(doc.name).toBe('org_org_123__orders');
    expect(doc.sql_table).toBe('public.orders');
    expect(doc.sql).toBeUndefined();
    expect(doc.columns).toHaveLength(2);
    expect(doc.columns[0]).toMatchObject({ name: 'status', sql: 'status', type: 'TEXT' });
    expect(doc.measures).toEqual([{ name: 'rev', formula: 'sum(amount)' }]);
  });

  test('SELECT base tables compile to the sql subquery source', () => {
    const doc = toSlayerModel(
      {
        name: 'filtered',
        baseTable: 'SELECT * FROM public.orders WHERE status = 1',
        dimensions
      },
      [],
      { orgId: 'org-123', datasourceName: 'org_org_123__wh' }
    );
    expect(doc.sql_table).toBeUndefined();
    expect(doc.sql).toBe('SELECT * FROM public.orders WHERE status = 1');
  });

  test('active outgoing relationships become joins; inactive and incoming edges do not', () => {
    const doc = toSlayerModel(
      {
        id: 'm-orders',
        name: 'orders',
        baseTable: 'public.orders',
        primaryKey: 'id',
        dimensions: [
          { name: 'id', column: 'id', type: 'bigint' },
          { name: 'customer_id', column: 'customer_id', type: 'bigint' },
          { name: 'product_id', column: 'product_id', type: 'bigint' }
        ]
      },
      [{ name: 'revenue', aggregation: 'sum', expression: 'amount' }],
      {
        orgId: 'org-123',
        datasourceName: 'org_org_123__wh',
        relationships: [
          {
            sourceModelId: 'm-orders',
            sourceModelName: 'orders',
            targetModelId: 'm-customers',
            targetModelName: 'customers',
            sourceColumns: ['customer_id'],
            targetColumns: ['id'],
            cardinality: 'many_to_one',
            joinType: 'left',
            isActive: true,
            name: 'orders_customers',
            description: 'Order buyer'
          },
          {
            sourceModelId: 'm-orders',
            sourceModelName: 'orders',
            targetModelId: 'm-products',
            targetModelName: 'products',
            sourceColumns: ['product_id'],
            targetColumns: ['id'],
            cardinality: 'many_to_one',
            isActive: false,
            name: 'orders_products'
          },
          {
            sourceModelId: 'm-customers',
            sourceModelName: 'customers',
            targetModelId: 'm-orders',
            targetModelName: 'orders',
            sourceColumns: ['id'],
            targetColumns: ['customer_id'],
            cardinality: 'one_to_many',
            isActive: true,
            name: 'customers_orders'
          }
        ]
      }
    );

    expect(doc.joins).toEqual([
      {
        target_model: 'org_org_123__customers',
        join_pairs: [['customer_id', 'id']],
        join_type: 'left',
        cardinality: 'many_to_one',
        name: 'orders_customers',
        description: 'Order buyer'
      }
    ]);
  });

  test('no relationships leaves the joins key absent', () => {
    const doc = toSlayerModel(
      { id: 'm-1', name: 'orders', baseTable: 'public.orders', dimensions },
      [],
      { orgId: 'org-123', datasourceName: 'org_org_123__wh' }
    );
    expect(doc.joins).toBeUndefined();
  });

  test('human display names become stable SLayer-safe identifiers with labels', () => {
    const doc = toSlayerModel(
      {
        name: 'orders',
        baseTable: 'public.orders',
        primaryKey: 'id',
        dimensions: [
          { name: 'Customer ID', column: 'customer_id', type: 'bigint' },
          { name: 'customer id', column: 'customer_id_2', type: 'bigint' }
        ]
      },
      [
        { name: 'Total Revenue', aggregation: 'sum', expression: 'amount' },
        { name: 'Total Revenue', aggregation: 'count', expression: null }
      ],
      { orgId: 'org-123', datasourceName: 'org_org_123__wh' }
    );
    expect(doc.columns.map((column) => column.name)).toEqual(['Customer_ID', 'customer_id_2']);
    expect(doc.columns[0].label).toBe('Customer ID');
    expect(doc.measures.map((measure) => measure.name)).toEqual([
      'Total_Revenue',
      'Total_Revenue_2'
    ]);
    expect(doc.measures[0].label).toBe('Total Revenue');
    expect(buildSlayerNameMaps(
      { name: 'x', baseTable: 't', dimensions: [{ name: 'A B', column: 'a' }] },
      [{ name: 'A B', aggregation: 'count' }]
    ).measures.get('A B')).toBe('A_B_2');
  });

  test('relationship join pairs use the supplied SLayer column spellings', () => {
    const doc = toSlayerModel(
      {
        id: 'm-orders',
        name: 'orders',
        baseTable: 'public.orders',
        dimensions: [{ name: 'Customer ID', column: 'customer_id', type: 'bigint' }]
      },
      [],
      {
        orgId: 'org-123',
        datasourceName: 'org_org_123__wh',
        relationships: [
          {
            sourceModelId: 'm-orders',
            sourceModelName: 'orders',
            targetModelId: 'm-customers',
            targetModelName: 'customers',
            sourceColumns: ['Customer ID'],
            targetColumns: ['Customer ID'],
            sourceSlayerColumns: ['Customer_ID'],
            targetSlayerColumns: ['Customer_ID'],
            cardinality: 'many_to_one',
            isActive: true,
            name: 'orders_customers'
          }
        ]
      }
    );
    expect(doc.joins?.[0].join_pairs).toEqual([['Customer_ID', 'Customer_ID']]);
  });

  test('datasource stub carries type only, never credentials', () => {
    expect(toSlayerDatasourceStub('org_o__wh', 'clickhouse')).toEqual({
      name: 'org_o__wh',
      type: 'clickhouse'
    });
  });
});
