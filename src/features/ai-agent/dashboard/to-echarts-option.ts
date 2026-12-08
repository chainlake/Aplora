import type {
  BarSeriesOption,
  EChartsOption,
  LineSeriesOption,
  ScatterSeriesOption
} from 'echarts';

import { readChartToken } from '../utils/echarts-adapter';
import type { ChartSection } from './dsl';

/**
 * DSL chart section → ECharts option.
 *
 * Light mode uses the fixed constants below. Dark mode resolves the same
 * theme tokens `echarts-adapter.ts` uses (raw `var(--…)` / oklch() strings
 * are NOT passed through — zrender's colour parser only understands
 * #hex / rgb() / hsl(), anything else paints black as soon as a colour
 * needs blending).
 *
 * Only option fields covered by the shared `EChartView` registration
 * (bar/line/pie/scatter + grid/tooltip/legend) are used — no dataZoom,
 * no graphic-layer extras.
 */

const PALETTE = ['#3a8ef5', '#22a06b', '#f07040', '#9b5de5', '#f5b83d', '#ec4899'];

const CHART_TOKENS = ['--chart-1', '--chart-2', '--chart-3', '--chart-4', '--chart-5'];

const FORMAT_FNS: Record<string, (v: number | string) => string> = {
  currency: (v) => `$${Number(v).toLocaleString()}`,
  percent: (v) => `${v}%`,
  number: (v) => Number(v).toLocaleString()
};

export function toEChartsOption(section: ChartSection, dark = false): EChartsOption {
  const fmt = FORMAT_FNS[section.axis?.y_format ?? 'number'];
  // UI-005 option A: series colors always come from --chart-* (resolved to
  // canvas-safe rgba via readChartToken); the hex PALETTE below is only the
  // no-DOM/test fallback, never a light-mode branch of its own.
  const palette = CHART_TOKENS.map((token, i) =>
    readChartToken(token, PALETTE[i % PALETTE.length])
  );
  // Dark chrome resolved once per build (caller rebuilds on theme flip).
  const axisText = dark ? readChartToken('--muted-foreground', '#9ca3af') : undefined;
  const gridColor = dark ? readChartToken('--border', '#374151') : '#f3f4f6';
  const axisLineColor = dark ? readChartToken('--border', '#374151') : '#e5e7eb';
  const tooltipStyle = dark
    ? {
        backgroundColor: readChartToken('--popover', '#2a2a2a'),
        borderColor: readChartToken('--border', '#374151'),
        borderWidth: 1,
        textStyle: { color: readChartToken('--popover-foreground', '#e5e5e5') }
      }
    : {};

  if (section.chart_type === 'pie') {
    return {
      color: palette,
      // 卡片 header 已渲染标题，禁掉 ECharts 内置 title 防双标题。
      title: { show: false },
      tooltip: { trigger: 'item', ...tooltipStyle },
      legend: { bottom: 0, textStyle: { fontSize: 11, color: axisText } },
      series: [
        {
          type: 'pie',
          radius: ['40%', '70%'],
          data:
            section.data.series[0]?.data.map((v, i) => ({
              name: section.data.categories?.[i] ?? String(i),
              value: v
            })) ?? []
        }
      ]
    };
  }

  return {
    // 卡片 header 已渲染标题，禁掉 ECharts 内置 title 防双标题。
    title: { show: false },
    color: section.data.series.map((s, i) => s.color ?? palette[i % palette.length]),
    grid: { top: 32, bottom: 40, left: 12, right: 16, containLabel: true },
    xAxis: {
      type: 'category',
      data: section.data.categories ?? [],
      axisTick: { show: false },
      axisLabel: { fontSize: 11, color: axisText },
      axisLine: { lineStyle: { color: axisLineColor } }
    },
    yAxis: {
      type: 'value',
      axisLabel: { formatter: fmt, fontSize: 11, color: axisText },
      splitLine: { lineStyle: { color: gridColor, type: 'dashed' } }
    },
    tooltip: { trigger: 'axis', valueFormatter: (value) => fmt(value as number), ...tooltipStyle },
    legend:
      section.data.series.length > 1
        ? { bottom: 0, textStyle: { fontSize: 11, color: axisText } }
        : undefined,
    series: section.data.series.map((s) => buildSeries(s, section))
  };
}

/** Series-level `type` overrides the section chart; `area` normalises to a
 *  line series (ECharts has no `area` series type). A nonsense `pie`
 *  override on a cartesian chart falls back to the section type. */
function buildSeries(
  s: ChartSection['data']['series'][number],
  section: ChartSection
): LineSeriesOption | BarSeriesOption | ScatterSeriesOption {
  const fallback = section.chart_type === 'area' ? 'line' : section.chart_type;
  const raw = s.type ?? fallback;
  const t = raw === 'area' ? 'line' : raw === 'pie' ? fallback : raw;
  const base = { name: s.name, data: s.data, stack: s.stack };
  if (t === 'bar') {
    return {
      ...base,
      type: 'bar',
      itemStyle: { borderRadius: [3, 3, 0, 0] }
    };
  }
  if (t === 'scatter') {
    return { ...base, type: 'scatter' };
  }
  return {
    ...base,
    type: 'line',
    smooth: ['area', 'line'].includes(section.chart_type),
    areaStyle: section.chart_type === 'area' ? { opacity: 0.12 } : undefined
  };
}
