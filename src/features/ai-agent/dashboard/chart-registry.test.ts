// Batch 1: the registry must render byte-identical options to the legacy
// adapter path for every chart type, and the availability function must
// follow the required-roles rules.
import assert from 'node:assert';
import { describe, it } from 'node:test';

import { specToEChartsOption } from '../utils/echarts-adapter.ts';
import type { AgentChartSpec } from '../utils/types.ts';
import {
  CHART_REGISTRY,
  compatibleChartTypes,
  REGISTRY_CHART_TYPES,
  resolveMapping
} from './chart-registry.ts';
import type { VizSpec } from './spec-v2.ts';

const rows = [
  { region: 'EMEA', revenue: 10, orders: 3 },
  { region: 'APAC', revenue: 20, orders: 7 }
];

const vizFor: Record<string, VizSpec> = {
  bar: { type: 'bar', mapping: { x: 'region', y: ['revenue', 'orders'] }, options: {} },
  horizontal_bar: { type: 'horizontal_bar', mapping: { x: 'region', y: ['revenue'] }, options: {} },
  stacked_bar: {
    type: 'stacked_bar',
    mapping: { x: 'region', y: ['revenue', 'orders'] },
    options: {}
  },
  line: { type: 'line', mapping: { x: 'region', y: ['revenue'] }, options: {} },
  area: { type: 'area', mapping: { x: 'region', y: ['revenue'] }, options: {} },
  stacked_area: {
    type: 'stacked_area',
    mapping: { x: 'region', y: ['revenue', 'orders'] },
    options: {}
  },
  pie: { type: 'pie', mapping: { x: 'region', y: 'revenue' }, options: {} },
  donut: { type: 'donut', mapping: { x: 'region', y: 'revenue' }, options: {} },
  scatter: { type: 'scatter', mapping: { x: 'revenue', y: 'orders' }, options: {} }
};

const legacySpecFor: Record<string, AgentChartSpec> = {
  bar: { chartType: 'bar', xAxis: 'region', yAxis: ['revenue', 'orders'], rows },
  horizontal_bar: { chartType: 'horizontal_bar', xAxis: 'region', yAxis: 'revenue', rows },
  stacked_bar: { chartType: 'stacked_bar', xAxis: 'region', yAxis: ['revenue', 'orders'], rows },
  line: { chartType: 'line', xAxis: 'region', yAxis: 'revenue', rows },
  area: { chartType: 'area', xAxis: 'region', yAxis: 'revenue', rows },
  stacked_area: { chartType: 'stacked_area', xAxis: 'region', yAxis: ['revenue', 'orders'], rows },
  pie: { chartType: 'pie', xAxis: 'region', yAxis: 'revenue', rows },
  donut: { chartType: 'donut', xAxis: 'region', yAxis: 'revenue', rows },
  scatter: { chartType: 'scatter', xAxis: 'revenue', yAxis: 'orders', rows }
};

describe('chart registry', () => {
  it('registers exactly the nine legacy ECharts types (no table)', () => {
    assert.strictEqual(REGISTRY_CHART_TYPES.length, 9);
    assert.deepStrictEqual(new Set(REGISTRY_CHART_TYPES), new Set(Object.keys(legacySpecFor)));
    assert.ok(!('table' in CHART_REGISTRY));
  });

  it('compile() is identical to specToEChartsOption on equivalent specs (light + dark)', () => {
    for (const type of REGISTRY_CHART_TYPES) {
      for (const dark of [false, true]) {
        const viaRegistry = CHART_REGISTRY[type].compile(vizFor[type], rows, dark);
        const viaLegacy = specToEChartsOption(legacySpecFor[type], dark, undefined);
        assert.deepStrictEqual(
          viaRegistry,
          viaLegacy,
          `registry output diverged for ${type} (dark=${dark})`
        );
      }
    }
  });

  it('compile() honors options and degrades on empty rows', () => {
    const withOpts = CHART_REGISTRY.bar.compile(
      { type: 'bar', mapping: { x: 'region', y: ['revenue'] }, options: { showLegend: false } },
      rows,
      false
    );
    assert.deepStrictEqual((withOpts?.legend as { show?: boolean })?.show, false);
    assert.strictEqual(CHART_REGISTRY.bar.compile(vizFor.bar, [], false), null);
    assert.strictEqual(
      CHART_REGISTRY.pie.compile({ type: 'pie', mapping: {}, options: {} }, [], false),
      null
    );
  });

  it('resolveMapping falls back positionally for unknown or empty roles', () => {
    assert.deepStrictEqual(resolveMapping({}, ['a', 'b', 'c']), { xAxis: 'a', yAxis: ['b', 'c'] });
    assert.deepStrictEqual(resolveMapping({ x: 'nope', y: ['also-nope'] }, ['a', 'b']), {
      xAxis: 'a',
      yAxis: ['b']
    });
    assert.deepStrictEqual(resolveMapping({ x: 'b', y: ['b', 'c'] }, ['a', 'b', 'c']), {
      xAxis: 'b',
      yAxis: ['c']
    });
    assert.deepStrictEqual(resolveMapping({}, []), { xAxis: undefined, yAxis: [] });
  });

  it('compatibleChartTypes follows required roles', () => {
    const oneEach = compatibleChartTypes({ dimensions: ['region'], measures: ['revenue'] });
    assert.ok(oneEach.includes('bar'));
    assert.ok(oneEach.includes('pie'));
    assert.ok(!oneEach.includes('stacked_bar'));
    assert.ok(!oneEach.includes('stacked_area'));
    assert.ok(!oneEach.includes('scatter'));
    const rich = compatibleChartTypes({ dimensions: ['region'], measures: ['revenue', 'orders'] });
    for (const type of REGISTRY_CHART_TYPES) assert.ok(rich.includes(type), type);
    const none = compatibleChartTypes({ dimensions: [], measures: [] });
    assert.deepStrictEqual(none, []);
  });

  it('optionSchema rejects out-of-range values, compile ignores them safely', () => {
    const parsed = CHART_REGISTRY.bar.optionSchema.safeParse({ barRadius: 999 });
    assert.strictEqual(parsed.success, false);
    // Invalid options must not crash compile — they fall back to adapter defaults.
    const option = CHART_REGISTRY.bar.compile(
      { type: 'bar', mapping: { x: 'region', y: ['revenue'] }, options: { barRadius: 999 } },
      rows,
      false
    );
    assert.ok(option !== null);
  });
});
