'use client';

// "Build chart from Model" wizard (Batch F, evolved in Batch 3a).
//
// Superset-style flow: pick metric(s), group by dimensions, add filters,
// time grain, sorting and limit, pick a compatible chart type, map fields,
// tweak style, see a live preview, then save. Preview and save ride the
// unified v2 pipeline:
//   - preview -> POST /api/metric-queries/run (runQuerySpec)
//   - save    -> POST /api/charts with full metricRefs (createChart)
//
// The saved chart is metric-backed (source = 'metric', metric_refs_json
// populated, v2 query/viz embedded) — identical in structure to an
// Agent-built chart, re-executable and dashboard-linkable.

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useTheme } from 'next-themes';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Icons } from '@/components/icons';

import type { AgentChartSpec } from '@/features/ai-agent/utils/types';
import { specToEChartsOption, type EditorOptions } from '@/features/ai-agent/utils/echarts-adapter';
import { BUILD_CHART_TYPE_OPTIONS } from '@/features/ai-agent/components/chart-type-select';
import { LazyEChartView } from '@/features/ai-agent/components/lazy-echart-view';
import { MetricQueryForm } from '@/features/ai-agent/dashboard/metric-query-form';
import {
  draftToQuerySpec,
  emptyDraft,
  metricAliases,
  type MetricQueryDraft
} from '@/features/ai-agent/dashboard/metric-query-draft';
import { CHART_REGISTRY, compatibleChartTypes } from '@/features/ai-agent/dashboard/chart-registry';
import { SchemaOptionsForm } from '@/features/ai-agent/dashboard/viz-options-form';
import { runQuerySpec } from '@/features/ai-agent/dashboard/dashboard-api';
import { createChart } from '@/features/dashboards/api/charts-service';

import type { Metric, ModelDetail } from '../api/types';
import { MetricFormDialog } from './metric-form-dialog';
import { userFacingError } from '@/lib/user-error';
import { NativeSelect } from '@/components/ui/native-select';

/** Types the gateway accepts at chart-create time (subset of the registry). */
const CREATABLE_TYPES = new Set(BUILD_CHART_TYPE_OPTIONS.map((o) => o.value));

export function BuildChartDialog({
  model,
  open,
  onOpenChange,
  /** When set (opened from a metric row's "Build chart"), that metric is preselected. */
  presetMetricId,
  /** Called with the created chart's config (AgentChartSpec-compatible). */
  onSaved
}: {
  model: ModelDetail;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  presetMetricId?: string;
  onSaved?: (config: AgentChartSpec) => void;
}) {
  const { t } = useTranslation();
  const { resolvedTheme } = useTheme();
  const dark = resolvedTheme === 'dark';

  const [draft, setDraft] = React.useState<MetricQueryDraft>(() => emptyDraft(model.id));
  const [draftValid, setDraftValid] = React.useState(false);
  const [chartType, setChartType] = React.useState('bar');
  const [title, setTitle] = React.useState('');
  const [xAxis, setXAxis] = React.useState('');
  const [yAxis, setYAxis] = React.useState<string[]>([]);
  const [styleOptions, setStyleOptions] = React.useState<Record<string, unknown>>({});

  const [rows, setRows] = React.useState<Record<string, unknown>[]>([]);
  const [columns, setColumns] = React.useState<string[]>([]);
  const [previewLoading, setPreviewLoading] = React.useState(false);
  const [previewError, setPreviewError] = React.useState<string | null>(null);

  const [saving, setSaving] = React.useState(false);
  const [submitError, setSubmitError] = React.useState<string | null>(null);

  const [metricDialogOpen, setMetricDialogOpen] = React.useState(false);

  // Reset the wizard each time it opens (and preselect the metric when opened
  // from a metric row's "Build chart" action).
  React.useEffect(() => {
    if (!open) return;
    setDraft({ ...emptyDraft(model.id), metricIds: presetMetricId ? [presetMetricId] : [] });
    setChartType('bar');
    setTitle('');
    setXAxis('');
    setYAxis([]);
    setStyleOptions({});
    setRows([]);
    setColumns([]);
    setPreviewError(null);
    setSubmitError(null);
    setSaving(false);
  }, [open, presetMetricId, model.id]);

  const dimensions = React.useMemo(() => model.dimensions.map((d) => d.name), [model]);

  // Live preview: re-run the unified metric query (debounced) whenever the
  // query-defining inputs change. Type/mapping/style only reshape rendering.
  React.useEffect(() => {
    if (!draftValid || draft.metricIds.length === 0) {
      setRows([]);
      setColumns([]);
      setPreviewError(null);
      return;
    }
    let cancelled = false;
    const handle = setTimeout(async () => {
      setPreviewLoading(true);
      try {
        const result = await runQuerySpec(draftToQuerySpec(draft), 1000);
        if (cancelled) return;
        if (result.status !== 'success') {
          setRows([]);
          setColumns([]);
          setPreviewError(result.error || t('model.previewFailed'));
          return;
        }
        const nextColumns = result.columns.map((c) => c.name);
        setRows(result.rows);
        setColumns(nextColumns);
        setPreviewError(null);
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
      } catch (reason) {
        if (cancelled) return;
        setRows([]);
        setColumns([]);
        setPreviewError(userFacingError(reason, t('model.previewFailed')));
      } finally {
        if (!cancelled) setPreviewLoading(false);
      }
    }, 400);
    return () => {
      cancelled = true;
      clearTimeout(handle);
    };
  }, [draft, draftValid, t]);

  const canSave =
    draft.metricIds.length > 0 && draft.groupBy.length > 0 && title.trim().length > 0 && draftValid;
  const canSaveAsAsset = canSave && CREATABLE_TYPES.has(chartType);

  // Mapping with positional fallback so saving works even before the first
  // preview lands: x falls back to the first group-by dim, y to metric aliases.
  const resolvedX = xAxis || draft.groupBy[0] || '';
  const resolvedY = React.useMemo(() => {
    if (yAxis.length > 0) return yAxis;
    return metricAliases(draft.metricIds);
  }, [yAxis, draft.metricIds]);

  async function handleSave() {
    if (!canSave) {
      setSubmitError(t('model.buildChartValidation'));
      return;
    }
    if (!canSaveAsAsset) {
      setSubmitError(t('model.buildChartTypeNotCreatable'));
      return;
    }
    setSaving(true);
    setSubmitError(null);
    try {
      const created = await createChart({
        title: title.trim(),
        chartType,
        metricRefs: {
          metricIds: [...draft.metricIds],
          groupBy: [...draft.groupBy],
          filters: draft.filters.map((f) => ({ dimension: f.dimension, op: f.op, value: f.value })),
          ...(draft.timeGrain ? { timeGrain: draft.timeGrain } : {}),
          ...(draft.orderBy.length ? { orderBy: draft.orderBy.map((o) => ({ ...o })) } : {}),
          ...(draft.limit !== undefined ? { limit: draft.limit } : {})
        },
        config: {
          xAxis: resolvedX,
          yAxis: resolvedY.length === 1 ? resolvedY[0] : resolvedY,
          ...(Object.keys(styleOptions).length > 0 ? { styleOptions } : {})
        }
      });
      // `config` comes back without the asset id, but the id is what links a
      // dashboard chart instance to its shared `charts` row.
      onSaved?.({ ...(created.config as AgentChartSpec), chartId: created.id });
      onOpenChange(false);
    } catch (reason) {
      setSubmitError(userFacingError(reason, t('model.chartSaveFailed')));
    } finally {
      setSaving(false);
    }
  }

  const styleLabels = React.useMemo(
    () => ({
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
    }),
    [t]
  );
  const styleEnumLabels = React.useMemo(
    () => ({
      legendPosition: {
        top: t('agent.top'),
        bottom: t('agent.bottom'),
        left: t('agent.left'),
        right: t('agent.right')
      }
    }),
    [t]
  );
  const optionSchema = CHART_REGISTRY[chartType]?.optionSchema;

  const previewSpec: AgentChartSpec | null =
    rows.length > 0 && resolvedX
      ? {
          chartType,
          title: title || undefined,
          columns: columns.map((c) => ({ name: c, type: 'Unknown' })),
          rows,
          xAxis: resolvedX,
          yAxis: resolvedY.length > 0 ? (resolvedY.length === 1 ? resolvedY[0] : resolvedY) : ''
        }
      : null;
  const option = previewSpec
    ? specToEChartsOption(previewSpec, dark, styleOptions as Partial<EditorOptions>)
    : null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='sm:max-w-5xl'>
        <DialogHeader>
          <DialogTitle>{t('model.buildChart')}</DialogTitle>
          <DialogDescription>{t('model.buildChartDesc', { name: model.name })}</DialogDescription>
        </DialogHeader>

        <div className='grid max-h-[70vh] gap-6 overflow-y-auto py-2 lg:grid-cols-[320px_1fr] lg:overflow-visible'>
          {/* Controls */}
          <div className='space-y-4'>
            <MetricQueryForm
              draft={draft}
              onDraftChange={setDraft}
              onValidityChange={setDraftValid}
              fixedModelId={model.id}
            />

            <div className='space-y-2'>
              <div className='flex items-center justify-between'>
                <span className='text-xs font-medium'>{t('model.chartTypeLabel')}</span>
                <button
                  type='button'
                  className='text-muted-foreground hover:text-foreground inline-flex items-center gap-1 text-xs hover:underline'
                  onClick={() => setMetricDialogOpen(true)}
                >
                  <Icons.add className='size-3' />
                  {t('model.newMetric')}
                </button>
              </div>
              <BuildChartTypeSelect
                value={chartType}
                onChange={setChartType}
                dimensions={dimensions}
                measures={metricAliases(draft.metricIds)}
                xAxis={xAxis}
                yAxis={yAxis}
              />
            </div>

            <div className='space-y-2'>
              <span className='text-xs font-medium'>{t('agent.mappingSection')}</span>
              <div className='grid gap-1 text-xs font-medium'>
                <span className='text-muted-foreground text-dense font-normal'>
                  {t('agent.dimensionX')}
                </span>
                <NativeSelect
                  className='border-input bg-background h-8 rounded-md border px-2 text-xs outline-none'
                  value={xAxis}
                  onChange={(e) => setXAxis(e.target.value)}
                >
                  <option value=''>{t('agent.selectField')}</option>
                  {columns.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </NativeSelect>
              </div>
              <div className='grid gap-1 text-xs font-medium'>
                <span className='text-muted-foreground text-dense font-normal'>
                  {t('agent.metricsY')}
                </span>
                <div className='border-input max-h-[120px] space-y-0.5 overflow-y-auto rounded-md border bg-background p-1'>
                  {columns.map((col) => (
                    <label
                      key={col}
                      className='flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-xs hover:bg-muted'
                    >
                      <input
                        type='checkbox'
                        checked={yAxis.includes(col)}
                        onChange={() =>
                          setYAxis((prev) =>
                            prev.includes(col) ? prev.filter((c) => c !== col) : [...prev, col]
                          )
                        }
                        className='size-3.5'
                      />
                      {col}
                    </label>
                  ))}
                </div>
              </div>
            </div>

            {optionSchema ? (
              <div className='space-y-2'>
                <span className='text-xs font-medium'>{t('agent.styleSection')}</span>
                <SchemaOptionsForm
                  schema={optionSchema}
                  value={styleOptions}
                  onChange={setStyleOptions}
                  labels={styleLabels}
                  enumLabels={styleEnumLabels}
                  autoLabel={t('agent.autoAngle')}
                  hiddenWhen={{
                    pointSize: (values) => !values.showPoints,
                    gridDashed: (values) => !values.showGridX && !values.showGridY
                  }}
                />
              </div>
            ) : null}

            <div className='space-y-2'>
              <Label htmlFor='build-title'>{t('model.fieldTitle')}</Label>
              <Input
                id='build-title'
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={t('model.chartTitlePlaceholder')}
              />
            </div>
          </div>

          {/* Live preview */}
          <div className='flex min-h-[18rem] flex-col rounded-lg border border-border/60 bg-muted/20'>
            <div className='border-b px-3 py-2 text-xs font-medium text-muted-foreground'>
              {t('model.preview')}
            </div>
            <div className='relative min-h-0 flex-1 p-3'>
              {previewLoading ? (
                <div className='flex h-full items-center justify-center text-sm text-muted-foreground'>
                  <Icons.spinner className='size-4 animate-spin' /> {t('common.loading')}
                </div>
              ) : previewError ? (
                <div className='flex h-full items-center justify-center px-4 text-center text-sm text-destructive'>
                  {previewError}
                </div>
              ) : option ? (
                <LazyEChartView option={option} className='absolute inset-0 p-2' />
              ) : (
                <div className='flex h-full items-center justify-center px-4 text-center text-sm text-muted-foreground'>
                  {t('model.selectDimPreview')}
                </div>
              )}
            </div>
          </div>
        </div>

        <div className='flex items-center justify-between gap-2'>
          <p className='text-muted-foreground text-xs'>
            {!canSaveAsAsset && canSave ? t('model.buildChartTypeNotCreatable') : ''}
          </p>
        </div>

        {submitError ? <p className='text-destructive text-sm'>{submitError}</p> : null}

        <DialogFooter>
          <Button
            type='button'
            variant='outline'
            onClick={() => onOpenChange(false)}
            disabled={saving}
          >
            {t('common.cancel')}
          </Button>
          <Button
            type='button'
            onClick={handleSave}
            disabled={!canSave || !canSaveAsAsset || saving}
          >
            {saving ? t('common.saving') : t('model.saveChart')}
          </Button>
        </DialogFooter>
      </DialogContent>

      <MetricFormDialog
        model={model}
        metric={undefined}
        open={metricDialogOpen}
        onOpenChange={setMetricDialogOpen}
        onSaved={(m: Metric) => {
          setDraft((prev) => ({ ...prev, metricIds: [...prev.metricIds, m.id] }));
          setMetricDialogOpen(false);
        }}
      />
    </Dialog>
  );
}

/** Type selector gated by field compatibility AND the create-endpoint subset. */
function BuildChartTypeSelect({
  value,
  onChange,
  dimensions,
  measures,
  xAxis,
  yAxis
}: {
  value: string;
  onChange: (value: string) => void;
  dimensions: string[];
  measures: string[];
  xAxis: string;
  yAxis: string[];
}) {
  const { t } = useTranslation();
  const available = React.useMemo(() => {
    const compatible = new Set(
      compatibleChartTypes({
        dimensions: xAxis ? [xAxis] : dimensions,
        measures: yAxis.length > 0 ? yAxis : measures
      })
    );
    return BUILD_CHART_TYPE_OPTIONS.filter((o) => compatible.has(o.value));
  }, [dimensions, measures, xAxis, yAxis]);
  return (
    <div className='grid gap-1 text-xs font-medium'>
      <span className='sr-only'>{t('model.chartTypeLabel')}</span>
      <NativeSelect
        className='border-input bg-background h-8 rounded-md border px-2 text-xs outline-none'
        value={value}
        onChange={(e) => onChange(e.target.value)}
      >
        {available.map((o) => (
          <option key={o.value} value={o.value}>
            {t(o.label)}
          </option>
        ))}
        {!available.some((o) => o.value === value) ? <option value={value}>{value}</option> : null}
      </NativeSelect>
    </div>
  );
}
