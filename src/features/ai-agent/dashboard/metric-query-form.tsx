'use client';

// Batch 3a: shared metric query form (ChartEditor query section + models
// "Build chart" wizard). Picks model → metrics (multi) → group-by dims →
// time grain → filter conditions → order/limit. The host runs the preview
// (via runQuerySpec) and owns the resulting rows.
import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';

import { listModels } from '@/features/models/api/service';
import { getModel } from '@/features/models/api/service';
import { modelMetricsQueryOptions } from '@/features/models/api/queries';
import type { DraftFilter, MetricQueryDraft, TimeGrain } from './metric-query-draft';
import { NativeSelect } from '@/components/ui/native-select';

const TIME_GRAINS: Array<TimeGrain | ''> = ['', 'day', 'week', 'month', 'quarter', 'year'];

const FILTER_OPS = [
  '=',
  '!=',
  '>',
  '<',
  '>=',
  '<=',
  'in',
  'like',
  'not_like',
  'is_null',
  'is_not_null'
] as const;

export function MetricQueryForm({
  draft,
  onDraftChange,
  onValidityChange,
  fixedModelId
}: {
  draft: MetricQueryDraft;
  onDraftChange: (draft: MetricQueryDraft) => void;
  /** Reports client-side validity (model + at least one metric selected). */
  onValidityChange?: (valid: boolean) => void;
  /** When set, the model picker is hidden (host fixes the model). */
  fixedModelId?: string;
}) {
  const { t } = useTranslation();
  const effectiveModelId = fixedModelId ?? draft.modelId;

  const modelsQuery = useQuery({
    queryKey: ['models', 'list'],
    queryFn: listModels,
    enabled: fixedModelId === undefined,
    staleTime: 30_000
  });
  const modelQuery = useQuery({
    queryKey: ['models', 'detail', effectiveModelId],
    queryFn: () => getModel(effectiveModelId),
    enabled: Boolean(effectiveModelId),
    staleTime: 30_000
  });
  const metricsQuery = useQuery({
    ...modelMetricsQueryOptions(effectiveModelId),
    enabled: Boolean(effectiveModelId)
  });

  const model = modelQuery.data ?? null;
  const metrics = metricsQuery.data ?? [];
  const dimensions = React.useMemo(() => model?.dimensions ?? [], [model]);

  // Client-side validity for the host's Run button: model + ≥1 metric.
  const onValidityChangeRef = React.useRef(onValidityChange);
  onValidityChangeRef.current = onValidityChange;
  const isValid = Boolean(draft.modelId) && draft.metricIds.length > 0;
  React.useEffect(() => {
    onValidityChangeRef.current?.(isValid);
  }, [isValid]);

  const toggleMetric = (id: string) => {
    const next = draft.metricIds.includes(id)
      ? draft.metricIds.filter((m) => m !== id)
      : [...draft.metricIds, id];
    onDraftChange({ ...draft, metricIds: next });
  };

  const toggleGroupBy = (name: string) => {
    const next = draft.groupBy.includes(name)
      ? draft.groupBy.filter((g) => g !== name)
      : [...draft.groupBy, name];
    onDraftChange({ ...draft, groupBy: next });
  };

  const addFilter = () => {
    const firstDim = dimensions[0]?.name ?? '';
    if (!firstDim) return;
    onDraftChange({
      ...draft,
      filters: [...draft.filters, { dimension: firstDim, op: '=', value: '' }]
    });
  };

  const updateFilter = (
    index: number,
    patch: Partial<{ dimension: string; op: DraftFilter['op']; value: unknown }>
  ) => {
    const next = draft.filters.map((f, i) => (i === index ? { ...f, ...patch } : f));
    onDraftChange({ ...draft, filters: next });
  };

  const removeFilter = (index: number) => {
    onDraftChange({ ...draft, filters: draft.filters.filter((_, i) => i !== index) });
  };

  const addOrderBy = () => {
    const first = draft.groupBy[0] ?? dimensions[0]?.name ?? '';
    if (!first) return;
    onDraftChange({
      ...draft,
      orderBy: [...draft.orderBy, { field: first, direction: 'asc' as const }]
    });
  };

  return (
    <div className='space-y-4'>
      {fixedModelId === undefined && (
        <label className='grid gap-1 text-xs font-medium'>
          {t('agent.modelLabel')}
          <NativeSelect
            className='border-input bg-background h-8 rounded-md border px-2 text-xs outline-none focus-visible:ring-[2px] focus-visible:ring-ring/30'
            value={draft.modelId}
            onChange={(e) =>
              onDraftChange({
                ...draft,
                modelId: e.target.value,
                metricIds: [],
                groupBy: [],
                filters: [],
                orderBy: []
              })
            }
          >
            <option value=''>{t('agent.selectModel')}</option>
            {(modelsQuery.data ?? []).map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </NativeSelect>
          {modelsQuery.isLoading ? (
            <span className='text-muted-foreground text-dense font-normal'>
              {t('common.loading')}
            </span>
          ) : null}
          {modelsQuery.isError ? (
            <span className='text-destructive text-dense font-normal'>
              {t('agent.modelsLoadFailed')}
            </span>
          ) : null}
        </label>
      )}

      <div className='grid gap-1 text-xs font-medium'>
        <span>{t('agent.metricsLabel')}</span>
        {!effectiveModelId ? (
          <p className='text-muted-foreground text-dense font-normal'>
            {t('agent.selectModelFirst')}
          </p>
        ) : metrics.length === 0 ? (
          <p className='text-muted-foreground text-dense font-normal'>
            {t('agent.noMetricsForModel')}
          </p>
        ) : (
          <div className='border-input max-h-[140px] space-y-0.5 overflow-y-auto rounded-md border bg-background p-1'>
            {metrics.map((m) => (
              <label
                key={m.id}
                className='hover:bg-muted flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-xs'
              >
                <input
                  type='checkbox'
                  checked={draft.metricIds.includes(m.id)}
                  onChange={() => toggleMetric(m.id)}
                  className='size-3.5'
                />
                <span className='truncate font-medium'>{m.name}</span>
                <span className='text-muted-foreground font-mono text-xs'>{m.aggregation}</span>
              </label>
            ))}
          </div>
        )}
      </div>

      <div className='grid gap-1 text-xs font-medium'>
        <span>{t('agent.groupByLabel')}</span>
        {dimensions.length === 0 ? (
          <p className='text-muted-foreground text-dense font-normal'>{t('agent.noDimensions')}</p>
        ) : (
          <div className='border-input max-h-[140px] space-y-0.5 overflow-y-auto rounded-md border bg-background p-1'>
            {dimensions.map((dim) => (
              <label
                key={dim.name}
                className='hover:bg-muted flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-xs'
              >
                <input
                  type='checkbox'
                  checked={draft.groupBy.includes(dim.name)}
                  onChange={() => toggleGroupBy(dim.name)}
                  className='size-3.5'
                />
                <span className='font-medium'>{dim.name}</span>
                <span className='text-muted-foreground font-mono text-xs'>{dim.column}</span>
              </label>
            ))}
          </div>
        )}
      </div>

      <label className='grid gap-1 text-xs font-medium'>
        {t('agent.timeGrainLabel')}
        <NativeSelect
          className='border-input bg-background h-8 rounded-md border px-2 text-xs outline-none focus-visible:ring-[2px] focus-visible:ring-ring/30'
          value={draft.timeGrain ?? ''}
          disabled={!model?.timeColumn}
          title={!model?.timeColumn ? t('agent.timeGrainNoTimeColumn') : undefined}
          onChange={(e) => {
            const next = e.target.value as TimeGrain | '';
            const { timeGrain: _removed, ...rest } = draft;
            onDraftChange(next ? { ...rest, timeGrain: next } : rest);
          }}
        >
          {TIME_GRAINS.map((grain) => (
            <option key={grain || 'none'} value={grain}>
              {grain === ''
                ? t('agent.timeGrainNone')
                : t(`agent.timeGrain${grain[0].toUpperCase()}${grain.slice(1)}` as never)}
            </option>
          ))}
        </NativeSelect>
      </label>

      <div className='grid gap-1 text-xs font-medium'>
        <div className='flex items-center justify-between'>
          <span>{t('agent.filtersLabel')}</span>
          <button
            type='button'
            onClick={addFilter}
            disabled={dimensions.length === 0}
            className='text-primary-strong text-dense font-normal hover:underline disabled:opacity-50'
          >
            {t('agent.addFilter')}
          </button>
        </div>
        {draft.filters.length === 0 ? null : (
          <div className='space-y-1.5'>
            {draft.filters.map((filter, index) => (
              <div
                key={index}
                className='border-input flex items-center gap-1 rounded-md border bg-background p-1'
              >
                <NativeSelect
                  className='h-7 min-w-0 flex-1 rounded border-transparent bg-transparent px-1 text-xs outline-none'
                  value={filter.dimension}
                  onChange={(e) => updateFilter(index, { dimension: e.target.value })}
                  aria-label={t('agent.filterField')}
                >
                  {dimensions.map((dim) => (
                    <option key={dim.name} value={dim.name}>
                      {dim.name}
                    </option>
                  ))}
                </NativeSelect>
                <NativeSelect
                  className='h-7 shrink-0 rounded border-transparent bg-transparent px-1 font-mono text-xs outline-none'
                  value={filter.op}
                  onChange={(e) => updateFilter(index, { op: e.target.value as DraftFilter['op'] })}
                  aria-label={t('agent.filterOperator')}
                >
                  {FILTER_OPS.map((op) => (
                    <option key={op} value={op}>
                      {op}
                    </option>
                  ))}
                </NativeSelect>
                {filter.op === 'is_null' || filter.op === 'is_not_null' ? null : (
                  <input
                    className='border-input h-7 min-w-0 flex-1 rounded-md border bg-background px-1.5 text-xs outline-none'
                    value={
                      typeof filter.value === 'string' || typeof filter.value === 'number'
                        ? String(filter.value)
                        : ''
                    }
                    placeholder={
                      filter.op === 'in' ? t('agent.filterInPlaceholder') : t('agent.filterValue')
                    }
                    aria-label={t('agent.filterValue')}
                    onChange={(e) =>
                      updateFilter(index, {
                        value:
                          filter.op === 'in'
                            ? e.target.value
                                .split(',')
                                .map((s) => s.trim())
                                .filter(Boolean)
                            : e.target.value
                      })
                    }
                  />
                )}
                <button
                  type='button'
                  onClick={() => removeFilter(index)}
                  aria-label={t('agent.removeFilter')}
                  className='text-muted-foreground hover:text-foreground shrink-0 px-1 text-sm leading-none'
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className='grid gap-1 text-xs font-medium'>
        <div className='flex items-center justify-between'>
          <span>{t('agent.orderByLabel')}</span>
          <button
            type='button'
            onClick={addOrderBy}
            disabled={draft.groupBy.length === 0 && draft.metricIds.length === 0}
            className='text-primary-strong text-dense font-normal hover:underline disabled:opacity-50'
          >
            {t('agent.addOrderBy')}
          </button>
        </div>
        {draft.orderBy.length === 0 ? null : (
          <div className='space-y-1.5'>
            {draft.orderBy.map((order, index) => (
              <div
                key={index}
                className='border-input flex items-center gap-1 rounded-md border bg-background p-1'
              >
                <NativeSelect
                  className='h-7 min-w-0 flex-1 rounded border-transparent bg-transparent px-1 text-xs outline-none'
                  value={order.field}
                  onChange={(e) => {
                    const next = draft.orderBy.map((o, i) =>
                      i === index ? { ...o, field: e.target.value } : o
                    );
                    onDraftChange({ ...draft, orderBy: next });
                  }}
                >
                  {draft.groupBy.map((g) => (
                    <option key={g} value={g}>
                      {g}
                    </option>
                  ))}
                  {draft.metricIds.map((_, metricIndex) => {
                    const alias =
                      draft.metricIds.length === 1 ? 'metric_value' : `metric_value_${metricIndex}`;
                    return (
                      <option key={alias} value={alias}>
                        {alias}
                      </option>
                    );
                  })}
                </NativeSelect>
                <NativeSelect
                  className='h-7 shrink-0 rounded border-transparent bg-transparent px-1 text-xs outline-none'
                  value={order.direction}
                  onChange={(e) => {
                    const next = draft.orderBy.map((o, i) =>
                      i === index ? { ...o, direction: e.target.value as 'asc' | 'desc' } : o
                    );
                    onDraftChange({ ...draft, orderBy: next });
                  }}
                >
                  <option value='asc'>{t('agent.orderAsc')}</option>
                  <option value='desc'>{t('agent.orderDesc')}</option>
                </NativeSelect>
                <button
                  type='button'
                  onClick={() =>
                    onDraftChange({
                      ...draft,
                      orderBy: draft.orderBy.filter((_, i) => i !== index)
                    })
                  }
                  aria-label={t('agent.removeOrderBy')}
                  className='text-muted-foreground hover:text-foreground shrink-0 px-1 text-sm leading-none'
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        )}
        <label className='grid gap-1'>
          <span>{t('agent.limitLabel')}</span>
          <input
            type='number'
            min={1}
            max={10000}
            placeholder='1000'
            className='border-input bg-background h-8 rounded-md border px-2 text-xs outline-none'
            value={draft.limit ?? ''}
            onChange={(e) => {
              const next = e.target.value === '' ? undefined : Number(e.target.value);
              if (next === undefined) {
                const { limit: _removed, ...rest } = draft;
                onDraftChange(rest);
              } else if (Number.isInteger(next) && next > 0) {
                onDraftChange({ ...draft, limit: Math.min(next, 10000) });
              }
            }}
          />
        </label>
      </div>
    </div>
  );
}

export type { DraftFilter };
