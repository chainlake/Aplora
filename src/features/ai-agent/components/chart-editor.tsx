'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useTheme } from 'next-themes';
import ReactEChartsCore from 'echarts-for-react/esm/core';
import * as echarts from 'echarts/core';
import { BarChart, LineChart, PieChart, ScatterChart } from 'echarts/charts';
import { GridComponent, TooltipComponent, LegendComponent } from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';

echarts.use([
  BarChart,
  LineChart,
  PieChart,
  ScatterChart,
  GridComponent,
  TooltipComponent,
  LegendComponent,
  CanvasRenderer
]);

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Icons } from '@/components/icons';
import { cn } from '@/lib/utils';

import type { AgentChartSpec } from '../utils/types';
import { specToEChartsOption } from '../utils/echarts-adapter';
import { ChartTypeSelect, CHART_TYPE_OPTIONS } from './chart-type-select';
import { MetricQueryForm } from '../dashboard/metric-query-form';
import {
  draftToQuerySpec,
  emptyDraft,
  metricAliases,
  type MetricQueryDraft
} from '../dashboard/metric-query-draft';
import { CHART_REGISTRY, compatibleChartTypes } from '../dashboard/chart-registry';
import { SchemaOptionsForm } from '../dashboard/viz-options-form';
import { runQuerySpec } from '../dashboard/dashboard-api';
import { userFacingError } from '@/lib/user-error';
import { NativeSelect } from '@/components/ui/native-select';

type EditorOptions = {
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

const DEFAULT_OPTIONS: EditorOptions = {
  showLegend: true,
  legendPosition: 'bottom',
  showGridX: false,
  showGridY: true,
  gridDashed: true,
  barRadius: 4,
  barWidth: 48,
  showPoints: false,
  pointSize: 5,
  smoothLine: true,
  areaOpacity: 22,
  lineWidth: 2,
  pieInnerRadius: 0,
  pieOuterRadius: 70,
  piePadAngle: 2,
  showLabels: false,
  sortAsc: false,
  xAxisRotate: null
};

function getColumns(spec: AgentChartSpec): string[] {
  const fromMeta = spec.columns?.map((c) => c.name).filter(Boolean) || [];
  const fromRows = Object.keys(spec.rows?.[0] || {});
  return [...new Set([...fromMeta, ...fromRows])];
}

function getSeriesKeys(spec: AgentChartSpec): string[] {
  if (Array.isArray(spec.yAxis)) return spec.yAxis.filter(Boolean);
  return spec.yAxis ? [spec.yAxis] : [];
}

type ChartEditorProps = {
  chart: AgentChartSpec;
  open: boolean;
  onClose: () => void;
  onSave: (spec: AgentChartSpec) => void;
  /** Project scope for metric previews (Batches 3a). Optional. */
  workspaceId?: string;
};

function Section({
  title,
  defaultOpen = true,
  children
}: {
  title: string;
  defaultOpen?: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = React.useState(defaultOpen);
  return (
    <div className='border-b border-border'>
      <button
        type='button'
        className='flex w-full items-center justify-between px-4 py-2.5 text-sm font-semibold hover:bg-muted/50 transition-colors'
        onClick={() => setOpen(!open)}
      >
        {title}
        <Icons.chevronDown className={cn('size-3.5 transition-transform', open && 'rotate-180')} />
      </button>
      {open && <div className='px-4 pb-3 space-y-3'>{children}</div>}
    </div>
  );
}

function ToggleControl({
  label,
  value,
  onChange
}: {
  label: string;
  value: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <label className='flex cursor-pointer items-center justify-between text-xs font-medium'>
      {label}
      <input
        type='checkbox'
        checked={value}
        onChange={(e) => onChange(e.target.checked)}
        className='size-3.5'
      />
    </label>
  );
}

type TLabel = (key: string) => string;

/** Option labels for the schema-driven style form (reuses the existing strings). */
function OPTION_LABELS(t: TLabel): Record<string, string> {
  return {
    showLegend: t('agent.showLegend'),
    legendPosition: t('agent.position'),
    showGridX: t('agent.xAxisGrid'),
    showGridY: t('agent.yAxisGrid'),
    gridDashed: t('agent.dashedGrid'),
    showLabels: t('agent.showLabels'),
    barRadius: t('agent.cornerRadius'),
    barWidth: t('agent.barWidth'),
    smoothLine: t('agent.smoothCurve'),
    showPoints: t('agent.showPoints'),
    pointSize: t('agent.pointSize'),
    lineWidth: t('agent.lineWidth'),
    areaOpacity: t('agent.areaOpacity'),
    pieInnerRadius: t('agent.innerRadius'),
    pieOuterRadius: t('agent.outerRadius'),
    piePadAngle: t('agent.padAngle'),
    xAxisRotate: t('agent.xAxisLabelAngle')
  };
}

function OPTION_ENUM_LABELS(t: TLabel): Record<string, Record<string, string>> {
  return {
    legendPosition: {
      top: t('agent.top'),
      bottom: t('agent.bottom'),
      left: t('agent.left'),
      right: t('agent.right')
    }
  };
}

function ResultsTable({ data, columns }: { data: Record<string, unknown>[]; columns: string[] }) {
  const { t } = useTranslation();
  if (!data.length) {
    return (
      <div className='flex items-center justify-center h-full text-sm text-muted-foreground'>
        {t('agent.editorNoData')}
      </div>
    );
  }
  return (
    <div className='overflow-auto h-full'>
      <table className='w-full text-xs'>
        <thead>
          <tr className='bg-muted/50 sticky top-0'>
            <th className='px-3 py-2 text-left text-sm font-medium text-muted-foreground border-b uppercase'>
              #
            </th>
            {columns.map((col) => (
              <th
                key={col}
                className='px-3 py-2 text-left text-sm font-medium text-muted-foreground border-b uppercase'
              >
                {col}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {data.map((row, i) => (
            <tr key={i} className='hover:bg-muted/30 border-b border-border/30'>
              <td className='px-3 py-1.5 text-muted-foreground'>{i + 1}</td>
              {columns.map((col) => (
                <td key={col} className='px-3 py-1.5 font-mono tabular-nums'>
                  {String(row[col] ?? '')}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function ChartEditor({ chart, open, onClose, onSave, workspaceId }: ChartEditorProps) {
  const { t } = useTranslation();
  const { resolvedTheme } = useTheme();
  const dark = resolvedTheme === 'dark';

  const [tab, setTab] = React.useState<'chart' | 'results'>('chart');

  const [title, setTitle] = React.useState('');
  const [chartType, setChartType] = React.useState('bar');
  const [xAxis, setXAxis] = React.useState('');
  const [yAxis, setYAxis] = React.useState<string[]>([]);
  const [opts, setOpts] = React.useState<EditorOptions>(DEFAULT_OPTIONS);

  // Batch 3a query builder: metric form or raw SQL, previewed into rows.
  const [queryMode, setQueryMode] = React.useState<'metric' | 'sql'>('metric');
  const [sqlText, setSqlText] = React.useState('');
  const [draft, setDraft] = React.useState<MetricQueryDraft>(() => emptyDraft());
  const [draftValid, setDraftValid] = React.useState(true);
  const [previewRows, setPreviewRows] = React.useState<Record<string, unknown>[] | null>(null);
  const [previewColumns, setPreviewColumns] = React.useState<string[]>([]);
  const [previewStatus, setPreviewState] = React.useState<'idle' | 'loading' | 'error' | 'ok'>(
    'idle'
  );
  const [previewMessage, setPreviewMessage] = React.useState('');
  const [previewSource, setPreviewSource] = React.useState<{
    sql?: string;
    metric?: {
      metricIds: string[];
      groupBy: string[];
      filters: MetricQueryDraft['filters'];
      timeGrain?: MetricQueryDraft['timeGrain'];
      orderBy: MetricQueryDraft['orderBy'];
      limit?: number;
    };
  } | null>(null);

  React.useEffect(() => {
    if (!chart) return;
    setTitle(chart.title || '');
    setChartType(chart.chartType || 'bar');
    setXAxis(chart.xAxis || '');
    setYAxis(getSeriesKeys(chart));
    setOpts(DEFAULT_OPTIONS);
    // Query builder starts from the spec's own source when present.
    setSqlText(typeof chart.sourceSql === 'string' ? chart.sourceSql : '');
    setQueryMode(typeof chart.sourceSql === 'string' && chart.sourceSql ? 'sql' : 'metric');
    setDraft(emptyDraft());
    setPreviewRows(null);
    setPreviewColumns([]);
    setPreviewState('idle');
    setPreviewMessage('');
    setPreviewSource(null);
  }, [chart]);

  const baseColumns = React.useMemo(() => getColumns(chart), [chart]);
  const columns = previewColumns.length > 0 ? previewColumns : baseColumns;
  const rows = React.useMemo(
    () =>
      (previewRows ??
        (chart.rows as Record<string, unknown>[] | undefined) ??
        EMPTY_ROWS) as Record<string, unknown>[],
    [previewRows, chart]
  );
  const ct = chartType.toLowerCase();

  // Compatible types for the current field set: dimensions from the x mapping
  // (or all columns when unmapped), measures from the y mapping. The current
  // type always stays selectable so switching never strands the chart.
  const availableTypes = React.useMemo(() => {
    const compatible = new Set(
      compatibleChartTypes({
        dimensions: xAxis ? [xAxis] : columns,
        measures: yAxis.length > 0 ? yAxis : columns
      })
    );
    const values = CHART_TYPE_OPTIONS.filter((o) => compatible.has(o.value) || o.value === ct);
    return values.length > 0 ? values : CHART_TYPE_OPTIONS.filter((o) => o.value === ct);
  }, [columns, xAxis, yAxis, ct]);

  const optionSchema = CHART_REGISTRY[ct]?.optionSchema;

  const previewSpec: AgentChartSpec = React.useMemo(
    () => ({
      ...chart,
      title,
      chartType,
      xAxis,
      yAxis: yAxis.length > 1 ? yAxis : (yAxis[0] ?? ''),
      rows,
      columns: columns.map((name) => ({ name, type: 'Unknown' }))
    }),
    [chart, title, chartType, xAxis, yAxis, rows, columns]
  );

  const option = React.useMemo(() => {
    try {
      const sorted = opts.sortAsc
        ? rows.toSorted((a, b) => compareValues(a[yAxis[0] ?? ''], b[yAxis[0] ?? '']))
        : rows;

      const sortedSpec = { ...previewSpec, rows: sorted };
      return specToEChartsOption(sortedSpec, dark, opts);
    } catch {
      return null;
    }
  }, [previewSpec, dark, opts, yAxis, rows]);

  function toggleY(col: string) {
    setYAxis((prev) => (prev.includes(col) ? prev.filter((c) => c !== col) : [...prev, col]));
  }

  async function handleRunPreview() {
    if (queryMode !== 'metric') return;
    if (!draftValid) {
      setPreviewState('error');
      setPreviewMessage(t('agent.previewCheckForm'));
      return;
    }
    setPreviewState('loading');
    setPreviewMessage('');
    try {
      const query = draftToQuerySpec(draft);
      const result = await runQuerySpec(query, 1000);
      if (result.status !== 'success') {
        throw new Error(result.error || t('agent.previewFailed'));
      }
      const nextColumns = result.columns.map((c) => c.name);
      setPreviewRows(result.rows);
      setPreviewColumns(nextColumns);
      // Keep existing mapping when still valid; otherwise fall back to the
      // query shape (first group-by dim, metric aliases).
      setXAxis((prev) => {
        if (prev && nextColumns.includes(prev)) return prev;
        const firstGroup = draft.groupBy.find((g) => nextColumns.includes(g));
        return firstGroup ?? nextColumns[0] ?? '';
      });
      setYAxis((prev) => {
        const kept = prev.filter((c) => nextColumns.includes(c));
        if (kept.length > 0) return kept;
        return metricAliases(draft.metricIds).filter((a) => nextColumns.includes(a));
      });
      setPreviewSource({
        sql: result.sourceSql,
        metric:
          draft.metricIds.length > 0
            ? {
                metricIds: [...draft.metricIds],
                groupBy: [...draft.groupBy],
                filters: draft.filters.map((f) => ({ ...f })),
                ...(draft.timeGrain ? { timeGrain: draft.timeGrain } : {}),
                orderBy: draft.orderBy.map((o) => ({ ...o })),
                ...(draft.limit !== undefined ? { limit: draft.limit } : {})
              }
            : undefined
      });
      setPreviewState('ok');
      setPreviewMessage('');
    } catch (error) {
      setPreviewState('error');
      setPreviewMessage(userFacingError(error, t('agent.previewFailed')));
    }
  }

  function handleSave() {
    if (!title.trim() || !xAxis || !yAxis.length) return;
    const base: AgentChartSpec = {
      ...chart,
      title: title.trim(),
      chartType,
      xAxis,
      yAxis: yAxis.length === 1 ? yAxis[0] : yAxis,
      rows,
      columns: columns.map((name) => ({ name, type: 'Unknown' }))
    };
    if (queryMode === 'sql') {
      onSave({ ...base, sourceSql: sqlText, sourceMetric: undefined });
    } else if (previewSource?.metric) {
      onSave({
        ...base,
        sourceSql: previewSource.sql,
        sourceMetric: {
          metricId: previewSource.metric.metricIds[0],
          metricIds: previewSource.metric.metricIds,
          groupBy: previewSource.metric.groupBy,
          filters: previewSource.metric.filters,
          ...(previewSource.metric.timeGrain ? { timeGrain: previewSource.metric.timeGrain } : {}),
          ...(previewSource.metric.orderBy.length ? { orderBy: previewSource.metric.orderBy } : {}),
          ...(previewSource.metric.limit !== undefined ? { limit: previewSource.metric.limit } : {})
        }
      });
    } else {
      onSave(base);
    }
  }

  if (!open) return null;

  return (
    <div className='fixed inset-0 z-50 flex flex-col bg-background'>
      <header className='flex items-center justify-between border-b px-4 py-2 shrink-0'>
        <div className='flex items-center gap-3 min-w-0'>
          <Button
            type='button'
            variant='ghost'
            size='icon'
            className='size-8'
            aria-label={t('common.back')}
            onClick={onClose}
          >
            <Icons.chevronLeft className='size-4' />
          </Button>
          <Input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            className='h-8 max-w-xs border-0 bg-transparent text-sm font-semibold shadow-none focus-visible:border-transparent focus-visible:shadow-none dark:bg-transparent'
            placeholder={t('agent.chartTitle')}
          />
        </div>
        <div className='flex items-center gap-2'>
          <Button type='button' variant='outline' size='sm' onClick={onClose}>
            {t('agent.cancel')}
          </Button>
          <Button type='button' size='sm' onClick={handleSave} disabled={!yAxis.length || !xAxis}>
            {t('agent.save')}
          </Button>
        </div>
      </header>

      <div className='flex flex-1 min-h-0 flex-col md:flex-row'>
        <aside className='bg-muted/30 flex w-full shrink-0 flex-col overflow-y-auto border-b md:w-[320px] md:border-r md:border-b-0'>
          <Section title={t('agent.querySection')}>
            <div
              className='grid grid-cols-2 gap-1 rounded-md border border-input bg-background p-1'
              role='group'
              aria-label={t('agent.querySection')}
            >
              {(['metric', 'sql'] as const).map((mode) => (
                <button
                  key={mode}
                  type='button'
                  onClick={() => setQueryMode(mode)}
                  className={cn(
                    'h-7 rounded text-xs font-medium transition-colors',
                    queryMode === mode
                      ? 'bg-foreground text-background'
                      : 'text-muted-foreground hover:text-foreground'
                  )}
                >
                  {t(mode === 'metric' ? 'agent.queryTypeMetric' : 'agent.queryTypeSql')}
                </button>
              ))}
            </div>
            {queryMode === 'metric' ? (
              <>
                <MetricQueryForm
                  draft={draft}
                  onDraftChange={setDraft}
                  onValidityChange={setDraftValid}
                />
                <Button
                  type='button'
                  size='sm'
                  className='w-full'
                  disabled={previewStatus === 'loading' || !draftValid}
                  onClick={() => void handleRunPreview()}
                >
                  {previewStatus === 'loading' ? (
                    <Icons.spinner className='size-3.5 animate-spin' />
                  ) : (
                    <Icons.play className='size-3.5' />
                  )}
                  {t('agent.runPreview')}
                </Button>
                {previewStatus === 'error' && previewMessage ? (
                  <p className='text-destructive text-dense leading-snug'>{previewMessage}</p>
                ) : null}
                {previewStatus === 'ok' ? (
                  <p className='text-muted-foreground text-dense leading-snug'>
                    {t('agent.rowsCount', { count: rows.length })}
                  </p>
                ) : null}
              </>
            ) : (
              <>
                <label className='grid gap-1 text-xs font-medium'>
                  {t('agent.sqlLabel')}
                  <textarea
                    className='border-input bg-background min-h-24 rounded-md border px-2 py-1 font-mono text-xs outline-none focus-visible:ring-[2px] focus-visible:ring-ring/30'
                    value={sqlText}
                    onChange={(e) => setSqlText(e.target.value)}
                    spellCheck={false}
                  />
                </label>
                <p className='text-muted-foreground text-dense leading-snug'>
                  {t('agent.sqlEditHint')}
                </p>
              </>
            )}
          </Section>

          <Section title={t('agent.dataSection')}>
            <ChartTypeSelect
              label={t('agent.chartTypeLabel')}
              value={chartType}
              onChange={setChartType}
              types={availableTypes}
            />
            <label className='grid gap-1 text-xs font-medium'>
              {t('agent.dimensionX')}
              <NativeSelect
                className='border-input bg-background h-8 rounded-md border px-2 text-xs outline-none focus-visible:ring-[2px] focus-visible:ring-ring/30'
                value={xAxis}
                onChange={(e) => setXAxis(e.target.value)}
              >
                {columns.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </NativeSelect>
            </label>
            <div className='grid gap-1 text-xs font-medium'>
              <span>{t('agent.metricsY')}</span>
              <div className='border-input max-h-[140px] overflow-y-auto rounded-md border bg-background p-1'>
                {columns.map((col) => (
                  <label
                    key={col}
                    className='flex cursor-pointer items-center gap-2 rounded px-1.5 py-0.5 hover:bg-muted text-xs'
                  >
                    <input
                      type='checkbox'
                      checked={yAxis.includes(col)}
                      onChange={() => toggleY(col)}
                      className='size-3.5'
                    />
                    {col}
                  </label>
                ))}
              </div>
            </div>
          </Section>

          {optionSchema ? (
            <Section title={t('agent.styleSection')}>
              <SchemaOptionsForm
                schema={optionSchema}
                value={opts as unknown as Record<string, unknown>}
                onChange={(next) => setOpts({ ...opts, ...next })}
                labels={OPTION_LABELS(t)}
                enumLabels={OPTION_ENUM_LABELS(t)}
                autoLabel={t('agent.autoAngle')}
                hiddenWhen={{
                  pointSize: (values) => !values.showPoints,
                  gridDashed: (values) => !values.showGridX && !values.showGridY
                }}
              />
            </Section>
          ) : null}
          <Section title={t('agent.sortSection')}>
            <ToggleControl
              label={t('agent.sortAscending')}
              value={opts.sortAsc}
              onChange={(v) => setOpts({ ...opts, sortAsc: v })}
            />
          </Section>
        </aside>

        <main className='flex-1 min-w-0 flex flex-col min-h-0'>
          <div className='flex items-center border-b px-4 py-1 shrink-0 gap-1'>
            <button
              type='button'
              className={cn(
                'px-3 py-1.5 text-xs font-medium rounded-t border-b-2 transition-colors -mb-px',
                tab === 'chart'
                  ? 'border-primary-strong text-primary-strong'
                  : 'border-transparent text-muted-foreground hover:text-foreground'
              )}
              onClick={() => setTab('chart')}
            >
              {t('agent.chartTab')}
            </button>
            <button
              type='button'
              className={cn(
                'px-3 py-1.5 text-xs font-medium rounded-t border-b-2 transition-colors -mb-px',
                tab === 'results'
                  ? 'border-primary-strong text-primary-strong'
                  : 'border-transparent text-muted-foreground hover:text-foreground'
              )}
              onClick={() => setTab('results')}
            >
              {t('agent.resultsTab')}
            </button>
            <span className='text-muted-foreground text-xs ml-auto tabular-nums'>
              {t('agent.rowsCount', { count: rows.length })}
            </span>
          </div>

          {tab === 'chart' && (
            <div className='flex-1 min-h-0 p-4'>
              {option ? (
                <ReactEChartsCore
                  echarts={echarts}
                  option={option}
                  style={{ height: '100%', width: '100%' }}
                  notMerge
                  lazyUpdate
                />
              ) : (
                <div className='flex items-center justify-center h-full text-sm text-muted-foreground'>
                  {t('agent.selectMetricsToPreview')}
                </div>
              )}
            </div>
          )}

          {tab === 'results' && (
            <div className='flex-1 min-h-0'>
              <ResultsTable data={rows} columns={columns} />
            </div>
          )}
        </main>
      </div>
    </div>
  );
}

function compareValues(a: unknown, b: unknown): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a).localeCompare(String(b));
}

const EMPTY_ROWS: Record<string, unknown>[] = [];
