// Batch 1: chart config read-time upgrade.
import assert from 'node:assert';
import { describe, it } from 'node:test';

import { upgradeChartConfig } from './chart-spec-upgrade.ts';

describe('upgradeChartConfig', () => {
  it('derives a metric QuerySpec + viz from a legacy metric-backed config', () => {
    const upgraded = upgradeChartConfig({
      chartType: 'bar',
      xAxis: 'region',
      yAxis: 'metric_value',
      rows: [],
      sourceMetric: { metricId: 'm1', metricName: 'Revenue', groupBy: ['region'], filters: [] }
    });
    assert.strictEqual(upgraded.version, 2);
    assert.deepStrictEqual(upgraded.query, {
      kind: 'metric',
      metrics: ['m1'],
      groupBy: ['region'],
      filters: [],
      orderBy: []
    });
    assert.deepStrictEqual(upgraded.viz, {
      type: 'bar',
      mapping: { x: 'region', y: 'metric_value' },
      options: {}
    });
    // Legacy render fields survive untouched.
    assert.strictEqual(upgraded.chartType, 'bar');
  });

  it('derives a sql QuerySpec from a legacy query-backed config', () => {
    const upgraded = upgradeChartConfig({
      chartType: 'line',
      xAxis: 'day',
      yAxis: ['a', 'b'],
      rows: [],
      sourceSql: 'SELECT 1'
    });
    assert.deepStrictEqual(upgraded.query, { kind: 'sql', sql: 'SELECT 1' });
    assert.deepStrictEqual(upgraded.viz?.mapping, { x: 'day', y: ['a', 'b'] });
  });

  it('derives a multi-metric QuerySpec preserving modifiers', () => {
    const upgraded = upgradeChartConfig({
      chartType: 'stacked_bar',
      xAxis: 'region',
      yAxis: ['metric_value_0', 'metric_value_1'],
      rows: [],
      sourceMetric: {
        metricIds: ['m1', 'm2'],
        groupBy: ['region'],
        timeGrain: 'month',
        orderBy: [{ field: 'metric_value_0', direction: 'desc' }],
        limit: 50
      }
    });
    assert.deepStrictEqual(upgraded.query, {
      kind: 'metric',
      metrics: ['m1', 'm2'],
      groupBy: ['region'],
      filters: [],
      orderBy: [{ field: 'metric_value_0', direction: 'desc' }],
      timeGrain: 'month',
      limit: 50
    });
    assert.strictEqual(upgraded.viz?.type, 'stacked_bar');
  });

  it('passes v2 configs through untouched and falls back on unknown types', () => {
    const input = {
      chartType: 'line',
      xAxis: 'd',
      yAxis: 'm',
      rows: [] as Array<Record<string, unknown>>,
      version: 2,
      query: { kind: 'sql', sql: 'SELECT 1' },
      viz: { type: 'line', mapping: {}, options: {} }
    } as const;
    const copy = { ...input };
    assert.strictEqual(upgradeChartConfig(copy), copy);
    const unknown = upgradeChartConfig({
      chartType: 'waterfall',
      xAxis: 'd',
      yAxis: 'm',
      rows: []
    });
    assert.strictEqual(unknown.viz?.type, 'bar');
    assert.strictEqual(unknown.query, undefined);
  });
});
