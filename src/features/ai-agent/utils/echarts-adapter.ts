import type { AgentChartSpec } from '../../ai-agent/utils/types';

type EChartsOption = Record<string, unknown>;

export type EditorOptions = {
  showLegend: boolean;
  legendPosition: 'top' | 'bottom' | 'left' | 'right';
  showGridX: boolean;
  showGridY: boolean;
  gridDashed: boolean;
  barRadius: number;
  barWidth: number;
  showPoints: boolean;
  pointSize: number;
  smoothLine: boolean;
  areaOpacity: number;
  lineWidth: number;
  pieInnerRadius: number;
  pieOuterRadius: number;
  piePadAngle: number;
  showLabels: boolean;
  sortAsc: boolean;
  /** X-axis label angle override. null = auto (0 up to 8 points, 45 above). */
  xAxisRotate: number | null;
};

const ECHARTS_COLORS = ['#5470c6', '#91cc75', '#fac858', '#ee6666', '#73c0de'];

/* ECharts + zrender's own colour parser only understands #hex / rgb() / hsl();
   oklch() strings would render black as soon as zrender needs to blend a colour
   (emphasis states, gradient stops). Theme tokens are authored in oklch, so
   convert them to rgba() once at option-build time. */
function toGamma(linear: number): number {
  return linear <= 0.0031308 ? 12.92 * linear : 1.055 * linear ** (1 / 2.4) - 0.055;
}

function toChannel(linear: number): number {
  return Math.round(Math.min(1, Math.max(0, toGamma(linear))) * 255);
}

function oklchTokenToRgba(raw: string): string {
  const value = raw.trim();
  const match = /^oklch\(\s*([\d.]+%?)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+%?))?\s*\)$/i.exec(
    value
  );
  if (!match) return value;
  let lightness = parseFloat(match[1]);
  const chroma = parseFloat(match[2]);
  const hue = (parseFloat(match[3]) * Math.PI) / 180;
  let alpha = 1;
  if (match[4] !== undefined) {
    alpha = parseFloat(match[4]);
    if (match[4].trim().endsWith('%')) alpha /= 100;
  }
  if (match[1].trim().endsWith('%')) lightness /= 100;
  const a = Math.cos(hue) * chroma;
  const b = Math.sin(hue) * chroma;
  const lLin = lightness + 0.3963377774 * a + 0.2158037573 * b;
  const mLin = lightness - 0.1055613458 * a - 0.0638541728 * b;
  const sLin = lightness - 0.0894841775 * a - 1.291485548 * b;
  return `rgba(${toChannel(4.0767416621 * lLin ** 3 - 3.3077115913 * mLin ** 3 + 0.2309699292 * sLin ** 3)}, ${toChannel(-1.2684380046 * lLin ** 3 + 2.6097574011 * mLin ** 3 - 0.3413193965 * sLin ** 3)}, ${toChannel(-0.0041960863 * lLin ** 3 - 0.7034186147 * mLin ** 3 + 1.707614701 * sLin ** 3)}, ${alpha})`;
}

/* Read the *resolved* value of a theme token. The `.dark` class is applied to
   <html> before first paint (index.html boot script), so values read here
   always match the active appearance; every caller rebuilds options when the
   theme flips (notMerge / useMemo on `dark`). */
function readToken(name: string, fallback: string): string {
  if (typeof window === 'undefined') return fallback;
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return value ? oklchTokenToRgba(value) : fallback;
}

/**
 * Public token resolver for other chart builders (e.g. the Dashboard DSL
 * renderer). Same contract as the private `readToken`: resolved rgba()
 * string the canvas renderer can actually paint (zrender understands
 * #hex / rgb() / hsl() only — raw oklch()/var() strings render black).
 */
export function readChartToken(name: string, fallback: string): string {
  return readToken(name, fallback);
}

/* Dark-mode chrome for the rendered chart. Everything is theme-token driven so
   a token retune (chainlake.css) flows into charts without touching this file.
   Light mode stays on ECharts' stock look: every `*-dark` field is null there
   and the corresponding option fields are simply not set — same as before. */
interface EChartsTheme {
  palette: string[];
  textDark: string | null;
  gridColor: string;
  tooltipBgDark: string | null;
  tooltipBorderDark: string | null;
  tooltipTextDark: string | null;
  pieBorderDark: string | null;
}

function readChartTheme(dark: boolean): EChartsTheme {
  // UI-005 option A: same token palette in both modes (hex list stays as
  // the no-DOM fallback). Dark-only chrome below is unchanged.
  const palette = ['--chart-1', '--chart-2', '--chart-3', '--chart-4', '--chart-5'].map((t, i) =>
    readToken(t, ECHARTS_COLORS[i % ECHARTS_COLORS.length])
  );
  if (!dark) {
    return {
      palette,
      textDark: null,
      gridColor: '#e5e7eb',
      tooltipBgDark: null,
      tooltipBorderDark: null,
      tooltipTextDark: null,
      pieBorderDark: null
    };
  }
  return {
    palette,
    textDark: readToken('--muted-foreground', '#9ca3af'),
    gridColor: readToken('--border', '#374151'),
    tooltipBgDark: readToken('--popover', '#2a2a2a'),
    tooltipBorderDark: readToken('--border', '#374151'),
    tooltipTextDark: readToken('--popover-foreground', '#e5e5e5'),
    pieBorderDark: readToken('--card', '#1f2937')
  };
}

function buildDarkConfig(theme: EChartsTheme): Record<string, unknown> {
  return theme.textDark ? { textStyle: { color: theme.textDark } } : {};
}

/** Tooltip chrome — dark only; light keeps ECharts' stock white tooltip. */
function tooltipStyle(theme: EChartsTheme): Record<string, unknown> {
  if (!theme.tooltipBgDark) return {};
  return {
    backgroundColor: theme.tooltipBgDark,
    borderColor: theme.tooltipBorderDark,
    borderWidth: 1,
    textStyle: { color: theme.tooltipTextDark }
  };
}

/** Legend text colour — dark only. */
function legendStyle(theme: EChartsTheme): Record<string, unknown> {
  return theme.textDark ? { textStyle: { color: theme.textDark } } : {};
}

/** Axis label colour — dark only (ECharts' stock axis label default is a dark
    gray tuned for light canvases and vanishes on dark backgrounds). */
function axisLabel(
  theme: EChartsTheme,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return theme.textDark ? { color: theme.textDark, ...extra } : extra;
}

function toNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string' && value.trim() !== '') {
    const next = Number(value);
    return Number.isFinite(next) ? next : null;
  }
  return null;
}

function toDateLabel(value: string): Date | null {
  // Date.parse accepts too much (e.g. pure numbers, short codes) — require
  // at least a date-like separator so product names/ids pass through.
  if (!/[-/]/.test(value)) return null;
  const time = Date.parse(value);
  if (Number.isNaN(time)) return null;
  return new Date(time);
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * Compact a datetime category label. Same-calendar-day series (the 61
 * per-minute points case) collapse to HH:mm; multi-day series keep M/D plus
 * HH:mm when any point carries a time part. Non-date labels pass through
 * untouched; anything else is truncated before it can overlap its neighbour.
 */
export function formatXCategoryLabel(value: string, allSameDay: boolean): string {
  const date = toDateLabel(value);
  if (!date) return value.length > 16 ? `${value.slice(0, 15)}…` : value;
  const timePart = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  if (allSameDay) return timePart;
  const dayPart = `${date.getMonth() + 1}/${date.getDate()}`;
  return date.getHours() === 0 && date.getMinutes() === 0 ? dayPart : `${dayPart} ${timePart}`;
}

function getSeriesKeys(spec: AgentChartSpec): string[] {
  if (Array.isArray(spec.yAxis)) return spec.yAxis.filter(Boolean);
  return spec.yAxis ? [spec.yAxis] : [];
}

function getRows(spec: AgentChartSpec): Record<string, unknown>[] {
  return Array.isArray(spec.rows)
    ? spec.rows.filter((row) => Boolean(row) && typeof row === 'object')
    : [];
}

export function specToEChartsOption(
  spec: AgentChartSpec,
  dark: boolean,
  opts?: Partial<EditorOptions>
): EChartsOption | null {
  const o = opts ?? ({} as Partial<EditorOptions>);
  const rows = getRows(spec);
  if (!rows.length) return null;

  const seriesKeys = getSeriesKeys(spec);
  if (!spec.xAxis || !seriesKeys.length) return null;

  const chartType = spec.chartType.toLowerCase();
  const xKey = spec.xAxis;
  const isHorizontalBar = chartType === 'horizontal_bar';
  const isStacked = chartType === 'stacked_bar' || chartType === 'stacked_area';
  const isPie = chartType === 'pie' || chartType === 'donut';
  const isScatter = chartType === 'scatter';
  const isLine = chartType.includes('line');
  const isArea = chartType.includes('area');

  const data = rows.map((row) => {
    const next = { ...row };
    for (const key of seriesKeys) {
      const num = toNumber(row[key]);
      if (num !== null) next[key] = num;
    }
    return next;
  });

  const theme = readChartTheme(dark);
  const darkConfig = buildDarkConfig(theme);
  const gridColor = theme.gridColor;
  const gridStyle = {
    color: gridColor,
    type: (o.gridDashed ?? true) ? 'dashed' : ('solid' as const)
  };
  const showXGrid = o.showGridX ?? false;
  const showYGrid = o.showGridY ?? true;

  if (isPie) {
    const innerR = o.pieInnerRadius ?? 0;
    const outerR = o.pieOuterRadius ?? 70;
    const radius = innerR > 0 ? [`${innerR}%`, `${outerR}%`] : `${outerR}%`;

    const pieData = data
      .filter((row) => toNumber(row[seriesKeys[0]]) !== null)
      .map((row) => ({
        name: String(row[xKey] ?? ''),
        value: toNumber(row[seriesKeys[0]]) ?? 0
      }));

    return {
      ...darkConfig,
      tooltip: { trigger: 'item', confine: true, ...tooltipStyle(theme) },
      legend:
        o.showLegend !== false
          ? { type: 'scroll', orient: 'horizontal', bottom: 0, ...legendStyle(theme) }
          : { show: false },
      series: [
        {
          type: 'pie',
          radius,
          center: ['50%', '55%'],
          itemStyle: {
            borderRadius: 2,
            borderColor: theme.pieBorderDark ?? '#fff',
            borderWidth: 2
          },
          label: { show: o.showLabels ?? false },
          emphasis: { label: { show: true, fontSize: 13, fontWeight: 'bold' } },
          padAngle: ((o.piePadAngle ?? 2) / 180) * Math.PI,
          data: pieData
        }
      ]
    };
  }

  if (isScatter) {
    const scatterData = data
      .filter((row) => toNumber(row[xKey]) !== null && toNumber(row[seriesKeys[0]]) !== null)
      .map((row) => [toNumber(row[xKey]), toNumber(row[seriesKeys[0]])]);

    return {
      ...darkConfig,
      grid: { left: 48, right: 16, top: 8, bottom: 32, containLabel: true },
      xAxis: {
        type: 'value',
        splitLine: { show: showXGrid, lineStyle: gridStyle },
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: axisLabel(theme)
      },
      yAxis: {
        type: 'value',
        splitLine: { show: showYGrid, lineStyle: gridStyle },
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: axisLabel(theme)
      },
      tooltip: { trigger: 'item', confine: true, ...tooltipStyle(theme) },
      legend:
        o.showLegend !== false
          ? { bottom: 0, type: 'scroll', ...legendStyle(theme) }
          : { show: false },
      series: [
        {
          type: 'scatter',
          data: scatterData,
          symbolSize: o.pointSize ?? 5,
          itemStyle: { opacity: 0.7 }
        }
      ]
    };
  }

  if (isHorizontalBar) {
    const xData = data.map((row) => String(row[xKey] ?? ''));
    const barW = o.barWidth ?? 24;
    const radius = o.barRadius ?? 4;
    const series = seriesKeys.map((key) => ({
      type: 'bar',
      name: key,
      data: data.map((row) => toNumber(row[key]) ?? 0),
      itemStyle: { borderRadius: [0, radius, radius, 0] },
      stack: isStacked ? 'stack' : undefined,
      barMaxWidth: barW
    }));

    return {
      ...darkConfig,
      grid: { left: 88, right: 24, top: 8, bottom: 24, containLabel: true },
      xAxis: {
        type: 'value',
        splitLine: { show: showXGrid, lineStyle: gridStyle },
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: axisLabel(theme)
      },
      yAxis: {
        type: 'category',
        data: xData,
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: axisLabel(theme, { width: 100, overflow: 'truncate' })
      },
      tooltip: {
        trigger: 'axis',
        confine: true,
        ...tooltipStyle(theme),
        axisPointer: { type: 'shadow' }
      },
      legend:
        o.showLegend !== false
          ? {
              type: 'scroll',
              [o.legendPosition === 'left' || o.legendPosition === 'right' ? 'orient' : '']:
                o.legendPosition === 'left' || o.legendPosition === 'right'
                  ? 'vertical'
                  : 'horizontal',
              bottom: o.legendPosition === 'bottom' ? 0 : undefined,
              top: o.legendPosition === 'top' ? 0 : undefined,
              ...legendStyle(theme)
            }
          : { show: false },
      series
    };
  }

  const xData = data.map((row) => String(row[xKey] ?? ''));
  const echartsType = isLine ? 'line' : isArea ? 'line' : 'bar';
  // Time-aware shortening: "2026/9/11 20:46:43" x61 -> "20:46" xN. Only when
  // every label parses as a date; mixed/non-date categories keep raw text.
  const parsedDates = xData.map(toDateLabel).filter((date): date is Date => date !== null);
  const isTimeAxis = xData.length > 0 && parsedDates.length === xData.length;
  const allSameDay =
    isTimeAxis &&
    new Set(parsedDates.map((date) => `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`))
      .size === 1;
  const rotate = o.xAxisRotate ?? (xData.length > 8 ? 45 : 0);

  function legendConfig() {
    if (o.showLegend === false) return { show: false };
    if (!o.legendPosition || o.legendPosition === 'bottom') return { bottom: 0, type: 'scroll' };
    if (o.legendPosition === 'top') return { top: 0, type: 'scroll' };
    return { orient: 'vertical', type: 'scroll', [o.legendPosition]: 0 };
  }

  const series = seriesKeys.map((key) => {
    const base = {
      type: echartsType,
      name: key,
      data: data.map((row) => toNumber(row[key]) ?? 0),
      stack: isStacked ? 'stack' : undefined
    };

    if (echartsType === 'bar') {
      return {
        ...base,
        itemStyle: { borderRadius: [o.barRadius ?? 4, o.barRadius ?? 4, 0, 0] },
        barMaxWidth: o.barWidth ?? 48
      };
    }

    return {
      ...base,
      smooth: o.smoothLine ?? true,
      showSymbol: o.showPoints ?? false,
      symbolSize: o.pointSize ?? 5,
      lineStyle: { width: o.lineWidth ?? 2 },
      areaStyle: isArea ? { opacity: (o.areaOpacity ?? 22) / 100 } : undefined
    };
  });

  return {
    ...darkConfig,
    grid: { left: 48, right: 24, top: 8, bottom: rotate === 0 ? 40 : 64, containLabel: true },
    xAxis: {
      type: 'category',
      data: xData,
      axisLine: { show: false },
      axisTick: { show: false },
      splitLine: { show: showXGrid, lineStyle: gridStyle },
      // No `interval: 0` — forcing every label is what stacked all 61 minute
      // labels into an unreadable block. ECharts' default auto-thinning picks
      // an evenly spaced subset; hideOverlap guards the long-label remainder.
      axisLabel: axisLabel(theme, {
        rotate,
        hideOverlap: true,
        formatter: isTimeAxis
          ? (value: string) => formatXCategoryLabel(value, allSameDay)
          : undefined
      })
    },
    yAxis: {
      type: 'value',
      splitLine: { show: showYGrid, lineStyle: gridStyle },
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: axisLabel(theme)
    },
    tooltip: {
      trigger: 'axis',
      confine: true,
      ...tooltipStyle(theme),
      axisPointer: echartsType === 'bar' ? { type: 'shadow' } : { type: 'cross' }
    },
    legend: { ...legendConfig(), ...legendStyle(theme) },
    color: theme.palette,
    series
  };
}
