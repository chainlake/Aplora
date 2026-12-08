'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useTheme } from 'next-themes';

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu';
import { Icons } from '@/components/icons';
import { cn } from '@/lib/utils';

import type { AgentChartSpec } from '../utils/types';
import { specToEChartsOption } from '../utils/echarts-adapter';
import { DashboardSaveDialog } from '@/features/dashboards/components/dashboard-save-dialog';
import { LazyEChartView } from './lazy-echart-view';
import dynamic from '@/spa/dynamic';

// ChartEditor pulls in echarts-for-react + its own separate echarts.use()
// registration (~217kB-ish, same class of weight as EChartView -- see
// lazy-echart-view.tsx's own comment on the general problem). Unlike
// EChartView, ChartEditor is a Dialog that's normally kept mounted in
// the tree at all times (open/closed purely via its own `open` prop) --
// dynamic() alone isn't enough here, since React still resolves a lazy
// component the moment it's RENDERED at all, regardless of what its own
// `open` prop says. Paired below with `hasEverOpenedEditor` so the
// component (and its chunk) is only mounted the first time the user
// actually clicks Edit, not eagerly whenever a chart card renders.
const ChartEditorLazy = dynamic(() =>
  import('./chart-editor').then((module) => ({ default: module.ChartEditor }))
);

function specMemoKey(spec: AgentChartSpec): string {
  const yKey = Array.isArray(spec.yAxis) ? spec.yAxis.join(',') : (spec.yAxis ?? '');
  return [
    spec.id ?? '',
    spec.chartType,
    spec.title ?? '',
    spec.xAxis,
    yKey,
    spec.colorScheme ?? '',
    spec.refreshedAt ?? '',
    spec.dataConnectionId ?? '',
    Array.isArray(spec.rows) ? spec.rows.length : 0,
    spec.sourceSql ?? ''
  ].join('|');
}

function specEqual(a: AgentChartSpec, b: AgentChartSpec): boolean {
  return specMemoKey(a) === specMemoKey(b);
}

type TFn = (key: string, options?: Record<string, unknown>) => string;

function getChartDescription(spec: AgentChartSpec, t: TFn): string {
  const rowCount = Array.isArray(spec.rows) ? spec.rows.length : 0;
  const yAxisLabel = Array.isArray(spec.yAxis) ? spec.yAxis.join(', ') : spec.yAxis;
  return t('agent.chartDesc', {
    type: spec.chartType,
    x: spec.xAxis,
    y: yAxisLabel,
    count: rowCount
  });
}

function GwChartCardInner({
  spec,
  showSaveAction = true,
  onRefresh,
  onRebuildFromMetric,
  onAskAgent,
  onViewSourceQuery,
  onEdit,
  onSpecChange,
  workspaceId,
  chartHeightClass,
  isRefreshing = false,
  className,
  fillHeight = false,
  /**
   * Crossfilter (dashboard only): fired with the clicked category name when
   * the user clicks a data point. The dashboard page maps it onto the
   * crossfilter-target variable. Undefined = non-interactive (agent stream,
   * previews) — no click listener is attached.
   */
  onDataPointClick,
  /** Active crossfilter value driving this card (shows the filter badge). */
  crossfilterValue,
  /** Variable name the click will drive (tooltip hint). */
  crossfilterVariableName
}: {
  spec: AgentChartSpec;
  showSaveAction?: boolean;
  /** Replay the query frozen on this card (`Refresh`). */
  onRefresh?: () => void;
  /**
   * Re-derive the query from the chart's metric definition and re-run it
   * (`Rebuild from metric`). Only pass this for metric-backed charts — a fixed
   * query chart has no metric to rebuild from and the backend refuses it (409).
   * Deliberately a menu item, not a second primary button: refreshing is the
   * everyday action, rebuilding is the occasional one.
   */
  onRebuildFromMetric?: () => void;
  onAskAgent?: () => void;
  onViewSourceQuery?: () => void;
  onEdit?: () => void;
  onSpecChange?: (spec: AgentChartSpec) => void;
  workspaceId?: string;
  chartHeightClass?: string;
  isRefreshing?: boolean;
  className?: string;
  fillHeight?: boolean;
  onDataPointClick?: (value: string) => void;
  crossfilterValue?: string | null;
  crossfilterVariableName?: string | null;
}) {
  const { t } = useTranslation();
  const [saveOpen, setSaveOpen] = React.useState(false);
  const [editorOpen, setEditorOpen] = React.useState(false);
  // See ChartEditorLazy's own comment above -- tracks whether the
  // editor should be mounted at all yet, separate from editorOpen
  // (whether it's currently VISIBLE). Once true, stays true for the
  // rest of this card's lifetime -- avoids remounting ChartEditor (and
  // losing any internal transition/animation state) on every
  // subsequent open/close toggle after the first.
  const [hasEverOpenedEditor, setHasEverOpenedEditor] = React.useState(false);
  const [editedSpec, setEditedSpec] = React.useState<AgentChartSpec | null>(null);
  const { resolvedTheme } = useTheme();
  const dark = resolvedTheme === 'dark';

  const activeSpec = editedSpec ?? spec;

  const title = spec.title?.trim() || t('agent.chartResult');
  const description = getChartDescription(spec, t);

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const option = React.useMemo(() => specToEChartsOption(activeSpec, dark), [activeSpec, dark]);

  const fallbackHeightClass = fillHeight ? 'h-full min-h-[12rem]' : 'h-[18rem]';
  const resolvedHeight = chartHeightClass ?? fallbackHeightClass;
  const chartContainerClassName = cn(
    fillHeight ? 'absolute inset-0 p-4' : cn('w-full min-w-0', resolvedHeight),
    // Clickable (crossfilter) charts get a pointer cursor as an affordance.
    onDataPointClick && '[&_canvas]:cursor-pointer'
  );

  const hasMenu = showSaveAction || onRebuildFromMetric || onViewSourceQuery || onEdit;

  // Crossfilter click map. Attached only when the host page opts in
  // (dashboard detail) — elsewhere the chart stays non-interactive.
  const chartEvents = React.useMemo(
    () =>
      onDataPointClick
        ? {
            click: (params: unknown) => {
              if (!params || typeof params !== 'object') return;
              const name = (params as { seriesType?: string; name?: unknown }).name;
              // Scatter value-axis clicks carry numeric `name` — not a
              // dimension member (mirrors crossfilter.extractClickCategory).
              if ((params as { seriesType?: string }).seriesType === 'scatter') return;
              const value =
                typeof name === 'string'
                  ? name.trim()
                  : typeof name === 'number' && Number.isFinite(name)
                    ? String(name)
                    : '';
              if (value) onDataPointClick(value);
            }
          }
        : undefined,
    [onDataPointClick]
  );

  return (
    <Card
      className={cn(
        'group border-border/60 bg-background/60 hover:border-border min-w-0 w-full gap-0 overflow-hidden rounded-lg py-4 shadow-sm transition-colors duration-150',
        fillHeight && 'flex h-full min-h-[12rem] flex-col',
        className
      )}
    >
      <CardHeader className='px-4'>
        <div className='flex items-start justify-between gap-3'>
          <div className='min-w-0'>
            <CardTitle size='compact' className='truncate font-semibold'>
              {title}
            </CardTitle>
            <CardDescription className='text-xs'>{description}</CardDescription>
            {crossfilterValue ? (
              <span
                className='border-primary/40 bg-primary/10 text-primary-strong mt-1.5 inline-flex max-w-full items-center gap-1 truncate rounded-md border px-1.5 py-0.5 text-dense'
                title={
                  crossfilterVariableName
                    ? t('agent.crossfilterActiveTitle', {
                        variable: crossfilterVariableName,
                        value: crossfilterValue
                      })
                    : crossfilterValue
                }
              >
                <Icons.filter className='size-3 shrink-0' />
                <span className='truncate'>{crossfilterValue}</span>
              </span>
            ) : null}
          </div>
          <div className='flex shrink-0 items-center gap-1'>
            {onRefresh ? (
              <Button
                type='button'
                variant='outline'
                size='sm'
                className='h-7 gap-1.5 px-2 text-xs'
                isLoading={isRefreshing}
                onClick={onRefresh}
              >
                <Icons.refresh className='size-3.5' />
                {t('common.refresh')}
              </Button>
            ) : null}
            {onAskAgent ? (
              <Button
                type='button'
                variant='outline'
                size='sm'
                className='h-7 gap-1.5 px-2 text-xs'
                onClick={onAskAgent}
              >
                <Icons.sparkles className='size-3.5' />
                {t('agent.ask')}
              </Button>
            ) : null}
            {hasMenu ? (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <button
                      type='button'
                      // Hover-reveal (Metabase DashCard pattern): the `…` menu
                      // stays hidden until the card is hovered / focused so a
                      // grid of charts reads clean. Always visible on touch
                      // devices (no hover) and while the menu is open.
                      className='text-muted-foreground/70 hover:bg-muted hover:text-foreground focus-visible:opacity-100 data-[popup-open]:opacity-100 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 [@media(hover:hover)]:group-focus-within:opacity-100 flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md transition-opacity data-[popup-open]:bg-muted data-[popup-open]:text-foreground'
                    >
                      <Icons.ellipsis className='size-3.5' />
                    </button>
                  }
                />
                <DropdownMenuContent align='end' sideOffset={6} className='w-48'>
                  {onRebuildFromMetric ? (
                    <DropdownMenuItem
                      className='cursor-pointer text-xs'
                      disabled={isRefreshing}
                      onClick={onRebuildFromMetric}
                    >
                      <Icons.wand className='size-4' />
                      {t('agent.rebuildFromMetric')}
                    </DropdownMenuItem>
                  ) : null}
                  {showSaveAction ? (
                    <DropdownMenuItem
                      className='cursor-pointer text-xs'
                      onClick={() => setSaveOpen(true)}
                    >
                      <Icons.dashboard className='size-3.5' />
                      {t('agent.save')}
                    </DropdownMenuItem>
                  ) : null}
                  {onViewSourceQuery ? (
                    <DropdownMenuItem
                      className='cursor-pointer text-xs'
                      onClick={onViewSourceQuery}
                    >
                      <Icons.terminal className='size-3.5' />
                      {t('agent.viewSourceQuery')}
                    </DropdownMenuItem>
                  ) : null}
                  {onEdit ? (
                    <DropdownMenuItem className='cursor-pointer text-xs' onClick={onEdit}>
                      <Icons.edit className='size-3.5' />
                      {t('agent.edit')}
                    </DropdownMenuItem>
                  ) : (
                    <DropdownMenuItem
                      className='cursor-pointer text-xs'
                      onClick={() => {
                        setHasEverOpenedEditor(true);
                        setEditorOpen(true);
                      }}
                    >
                      <Icons.edit className='size-3.5' />
                      {t('agent.edit')}
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
          </div>
        </div>
      </CardHeader>
      <CardContent className={cn('min-w-0 px-4', fillHeight ? 'relative min-h-0 flex-1' : '')}>
        {option ? (
          <LazyEChartView
            option={option}
            className={chartContainerClassName}
            onEvents={chartEvents}
          />
        ) : (
          <div className='border-border/50 bg-muted/30 text-muted-foreground rounded-lg border px-4 py-3 text-sm'>
            {t('agent.chartTypeUnsupportedShort')}
          </div>
        )}
      </CardContent>
      {showSaveAction && workspaceId ? (
        <DashboardSaveDialog chart={activeSpec} open={saveOpen} onOpenChange={setSaveOpen} />
      ) : null}
      {hasEverOpenedEditor && (
        <ChartEditorLazy
          chart={activeSpec}
          open={editorOpen}
          onClose={() => setEditorOpen(false)}
          workspaceId={workspaceId}
          onSave={(newSpec: AgentChartSpec) => {
            setEditedSpec(newSpec);
            onSpecChange?.(newSpec);
            setEditorOpen(false);
          }}
        />
      )}
    </Card>
  );
}

export const GwChartCard = React.memo(GwChartCardInner, (prev, next) => {
  return (
    specEqual(prev.spec, next.spec) &&
    prev.showSaveAction === next.showSaveAction &&
    prev.isRefreshing === next.isRefreshing &&
    prev.fillHeight === next.fillHeight &&
    prev.chartHeightClass === next.chartHeightClass &&
    prev.className === next.className &&
    prev.onRefresh === next.onRefresh &&
    prev.onRebuildFromMetric === next.onRebuildFromMetric &&
    prev.onAskAgent === next.onAskAgent &&
    prev.onViewSourceQuery === next.onViewSourceQuery &&
    prev.onEdit === next.onEdit &&
    prev.onDataPointClick === next.onDataPointClick &&
    prev.crossfilterValue === next.crossfilterValue &&
    prev.crossfilterVariableName === next.crossfilterVariableName
  );
});
