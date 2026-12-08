/**
 * ECharts rendering registry (Batch 1 unified spec).
 *
 * The nine chart types the console already renders are registered here with
 * their field requirements, per-type option schemas (driven by the Batch 3a
 * builder form), and a `compile` that wraps the existing `specToEChartsOption`
 * WITHOUT reimplementing it: a VizSpec + rows is translated to the legacy
 * AgentChartSpec shape and delegated, so pixel output is identical by
 * construction (pinned by the equivalence tests below).
 *
 * `table` is a v2 card type but not an ECharts type — it renders as an HTML
 * table and is intentionally absent from this registry.
 */
import { z } from 'zod';

import { specToEChartsOption, type EditorOptions } from '../utils/echarts-adapter.ts';
import type { AgentChartSpec } from '../utils/types.ts';
import type { VizSpec } from './spec-v2.ts';

export type EChartsOption = Record<string, unknown>;

export interface ChartFieldSet {
  dimensions: string[];
  measures: string[];
}

export interface ChartTypeEntry {
  type: string;
  /** Minimum fields needed to render something meaningful. */
  requiredRoles: { minDimensions: number; minMeasures: number };
  /** Per-type options shown by the builder; keys mirror EditorOptions. */
  optionSchema: z.ZodType<Partial<EditorOptions>>;
  compile: (viz: VizSpec, rows: Record<string, unknown>[], dark: boolean) => EChartsOption | null;
}

const legendBase = {
  showLegend: z.boolean().optional(),
  legendPosition: z.enum(['top', 'bottom', 'left', 'right']).optional()
};

const gridBase = {
  showGridX: z.boolean().optional(),
  showGridY: z.boolean().optional(),
  gridDashed: z.boolean().optional(),
  showLabels: z.boolean().optional(),
  xAxisRotate: z.number().nullable().optional()
};

const barOptions = z.object({
  ...legendBase,
  ...gridBase,
  barRadius: z.number().min(0).max(24).optional(),
  barWidth: z.number().min(4).max(128).optional()
});

const lineOptions = z.object({
  ...legendBase,
  ...gridBase,
  smoothLine: z.boolean().optional(),
  showPoints: z.boolean().optional(),
  pointSize: z.number().min(1).max(32).optional(),
  lineWidth: z.number().min(0).max(12).optional()
});

const areaOptions = z.object({
  ...lineOptions.shape,
  areaOpacity: z.number().min(0).max(100).optional()
});

const pieOptions = z.object({
  showLegend: z.boolean().optional(),
  pieInnerRadius: z.number().min(0).max(95).optional(),
  pieOuterRadius: z.number().min(10).max(100).optional(),
  piePadAngle: z.number().min(0).max(12).optional(),
  showLabels: z.boolean().optional()
});

const scatterOptions = z.object({
  ...legendBase,
  showGridX: z.boolean().optional(),
  showGridY: z.boolean().optional(),
  gridDashed: z.boolean().optional(),
  pointSize: z.number().min(1).max(32).optional()
});

/**
 * Positional fallback shared by every compile path: explicit mapping wins
 * when it names real columns, otherwise x = first column and y = the rest.
 * Mirrors the legacy positional mapping (dashboard-api mapRowsToChartData).
 */
export function resolveMapping(
  mapping: VizSpec['mapping'],
  columnNames: string[]
): { xAxis?: string; yAxis: string[] } {
  if (!columnNames.length) return { xAxis: undefined, yAxis: [] };
  const xAxis = mapping.x && columnNames.includes(mapping.x) ? mapping.x : columnNames[0];
  const wanted = mapping.y === undefined ? [] : Array.isArray(mapping.y) ? mapping.y : [mapping.y];
  const present = wanted.filter((name) => name !== xAxis && columnNames.includes(name));
  const yAxis = present.length > 0 ? present : columnNames.filter((name) => name !== xAxis);
  return { xAxis, yAxis };
}

function compileCartesian(
  chartType: string,
  optionSchema: z.ZodType<Partial<EditorOptions>>
): ChartTypeEntry['compile'] {
  return (viz, rows, dark) => {
    if (!rows.length) return null;
    const columns = Object.keys(rows[0] as Record<string, unknown>);
    const { xAxis, yAxis } = resolveMapping(viz.mapping, columns);
    if (!xAxis || !yAxis.length) return null;
    const options = optionSchema.safeParse(viz.options ?? {});
    const spec: AgentChartSpec = {
      chartType,
      xAxis,
      yAxis: yAxis.length === 1 ? yAxis[0] : yAxis,
      rows,
      ...(viz.mapping.series ? { colorScheme: viz.mapping.series } : {})
    };
    return specToEChartsOption(spec, dark, options.success ? options.data : undefined);
  };
}

function compilePie(
  chartType: 'pie' | 'donut',
  optionSchema: z.ZodType<Partial<EditorOptions>>
): ChartTypeEntry['compile'] {
  return (viz, rows, dark) => {
    if (!rows.length) return null;
    const columns = Object.keys(rows[0] as Record<string, unknown>);
    const { xAxis, yAxis } = resolveMapping(viz.mapping, columns);
    // Pie renders the first measure only; extra measures are ignored by
    // specToEChartsOption, same as the legacy path.
    if (!xAxis || !yAxis.length) return null;
    const options = optionSchema.safeParse(viz.options ?? {});
    const spec: AgentChartSpec = { chartType, xAxis, yAxis: yAxis[0], rows };
    return specToEChartsOption(spec, dark, options.success ? options.data : undefined);
  };
}

function compileScatter(
  optionSchema: z.ZodType<Partial<EditorOptions>>
): ChartTypeEntry['compile'] {
  return (viz, rows, dark) => {
    if (!rows.length) return null;
    const columns = Object.keys(rows[0] as Record<string, unknown>);
    const { xAxis, yAxis } = resolveMapping(viz.mapping, columns);
    // Scatter needs two numeric fields (x + y); single-measure data cannot
    // render and returns null instead of a broken chart.
    if (!xAxis || yAxis.length < 1) return null;
    const options = optionSchema.safeParse(viz.options ?? {});
    const spec: AgentChartSpec = { chartType: 'scatter', xAxis, yAxis: yAxis[0], rows };
    return specToEChartsOption(spec, dark, options.success ? options.data : undefined);
  };
}

export const CHART_REGISTRY: Record<string, ChartTypeEntry> = {
  bar: {
    type: 'bar',
    requiredRoles: { minDimensions: 1, minMeasures: 1 },
    optionSchema: barOptions,
    compile: compileCartesian('bar', barOptions)
  },
  horizontal_bar: {
    type: 'horizontal_bar',
    requiredRoles: { minDimensions: 1, minMeasures: 1 },
    optionSchema: barOptions,
    compile: compileCartesian('horizontal_bar', barOptions)
  },
  stacked_bar: {
    type: 'stacked_bar',
    requiredRoles: { minDimensions: 1, minMeasures: 2 },
    optionSchema: barOptions,
    compile: compileCartesian('stacked_bar', barOptions)
  },
  line: {
    type: 'line',
    requiredRoles: { minDimensions: 1, minMeasures: 1 },
    optionSchema: lineOptions,
    compile: compileCartesian('line', lineOptions)
  },
  area: {
    type: 'area',
    requiredRoles: { minDimensions: 1, minMeasures: 1 },
    optionSchema: areaOptions,
    compile: compileCartesian('area', areaOptions)
  },
  stacked_area: {
    type: 'stacked_area',
    requiredRoles: { minDimensions: 1, minMeasures: 2 },
    optionSchema: areaOptions,
    compile: compileCartesian('stacked_area', areaOptions)
  },
  pie: {
    type: 'pie',
    requiredRoles: { minDimensions: 1, minMeasures: 1 },
    optionSchema: pieOptions,
    compile: compilePie('pie', pieOptions)
  },
  donut: {
    type: 'donut',
    requiredRoles: { minDimensions: 1, minMeasures: 1 },
    optionSchema: pieOptions,
    compile: compilePie('donut', pieOptions)
  },
  scatter: {
    type: 'scatter',
    requiredRoles: { minDimensions: 0, minMeasures: 2 },
    optionSchema: scatterOptions,
    compile: compileScatter(scatterOptions)
  }
};

export const REGISTRY_CHART_TYPES = Object.keys(CHART_REGISTRY);

/**
 * Pure function for the builder + type switching (Batch 3a): given the
 * available fields, which chart types can render. Stacked variants need two
 * measures to be meaningful; scatter needs two numeric fields.
 */
export function compatibleChartTypes(fields: ChartFieldSet): string[] {
  return REGISTRY_CHART_TYPES.filter((type) => {
    const entry = CHART_REGISTRY[type];
    return (
      fields.dimensions.length >= entry.requiredRoles.minDimensions &&
      fields.measures.length >= entry.requiredRoles.minMeasures
    );
  });
}
