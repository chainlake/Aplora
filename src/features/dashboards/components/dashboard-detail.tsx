'use client';

import * as React from 'react';
import Link from '@/spa/link';
import { useWorkspaceRoutes } from '@/features/workspaces/hooks/use-workspace-routes';
import dynamic from '@/spa/dynamic';
import { Responsive as ResponsiveReactGridLayout, type Layout } from 'react-grid-layout';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';

import { buttonVariants, Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { Icons } from '@/components/icons';
import { toast } from 'sonner';
import { GwChartCard } from '@/features/ai-agent/components/gw-chart-card';

import {
  applyDashboardVariable,
  getDashboard,
  refreshAllDashboardCharts,
  refreshDashboardChart,
  updateDashboardLayout
} from '../api/service';
import { refreshChartById, type ChartConfig } from '../api/charts-service';
import type {
  DashboardChart,
  DashboardChartLayout,
  DashboardDetail as DashboardDetailType,
  DashboardVariable
} from '../api/types';
import { useAgentPanel } from '@/features/ai-agent/components/agent-panel';
import { DashboardVariablePanel } from './dashboard-variable-manager';
import { DashboardGridSkeleton } from './dashboard-grid-skeleton';
import { RefreshScheduleControl } from './refresh-schedule-control';
import { nextCrossfilterValue, pickCrossfilterTarget } from '../utils/crossfilter';
import {
  dashboardEditTransition,
  initialDashboardEditState,
  isDashboardEditing
} from '../utils/dashboard-save-machine';
import { userFacingError } from '@/lib/user-error';

type Layouts = Record<string, Layout[]>;

const GridLayout = ResponsiveReactGridLayout;

// The analysis report (Markdown written by compose_dashboard) renders through
// the same AiMarkdown as agent messages, but lazily: react-markdown +
// remark-gfm is a ~165kB chunk that dashboards without a report should never
// download.
const DashboardReportMarkdown = dynamic(
  () =>
    import('@/features/ai-agent/components/ai-markdown').then((module) => ({
      default: module.AiMarkdown
    })),
  { loading: () => <Skeleton className='h-48 w-full' /> }
);

const BREAKPOINTS = { lg: 1024, md: 640, sm: 0 };
const COLS = { lg: 12, md: 8, sm: 4 };

function defaultLayout(chart: DashboardChart, index: number): Layout {
  const layout = chart.layout;
  const DEFAULT_W = 6;
  const DEFAULT_H = 8;
  const w = layout && layout.w >= (layout.minW ?? 4) ? layout.w : DEFAULT_W;
  const h = layout && layout.h >= (layout.minH ?? 6) ? layout.h : DEFAULT_H;
  return {
    i: chart.id,
    x: layout?.x ?? (index % 2) * 6,
    y: layout?.y ?? Math.floor(index / 2) * 8,
    w,
    h,
    minW: layout?.minW ?? 4,
    minH: layout?.minH ?? 6
  };
}

/**
 * Id of the shared `charts` asset behind a dashboard chart instance. The DB link
 * (`dashboard_charts.chart_id`, surfaced as `assetId`) is authoritative; older
 * snapshots only carry it inside the spec.
 */
function chartAssetId(chart: DashboardChart): string | null {
  return chart.assetId ?? chart.spec.chartId ?? null;
}

/**
 * A chart can be rebuilt from its metric only if it is metric-backed. The
 * gateway writes `sourceMetric` into the chart config of every metric-backed
 * chart (that is also what `ChartDetail` keys its Refresh action off), and the
 * dashboard snapshot is a copy of that config — so no extra asset fetch is
 * needed here. Fixed-query charts have no `sourceMetric` and the backend refuses
 * the rebuild with a 409.
 */
function chartSourceMetric(chart: DashboardChart) {
  return (chart.spec as ChartConfig).sourceMetric;
}

function toStoredLayout(layout: Layout): DashboardChartLayout {
  return {
    x: layout.x,
    y: layout.y,
    w: layout.w,
    h: layout.h,
    ...(layout.minW ? { minW: layout.minW } : {}),
    ...(layout.minH ? { minH: layout.minH } : {})
  };
}

/**
 * Derive the md/sm layouts from the stored lg layout. RGL's Responsive
 * needs a layout per breakpoint — with only `lg` provided, narrow screens
 * fell back to auto-generated positions and narrow `minW:4` items overflowed
 * the old 2-col `sm` grid. Phones stack full-width, tablets keep the lg
 * arrangement clamped into 8 cols.
 */
function adaptLayoutForCols(base: Layout[], cols: number): Layout[] {
  return base.map((item, index) => {
    if (cols <= 4) {
      return {
        ...item,
        x: 0,
        y: index * (item.h || 8),
        w: cols,
        minW: Math.min(item.minW ?? 2, cols)
      };
    }
    const w = Math.min(item.w, cols);
    return {
      ...item,
      w,
      x: Math.min(item.x, Math.max(0, cols - w)),
      minW: Math.min(item.minW ?? 4, cols)
    };
  });
}

export function DashboardDetail({ dashboardId }: { dashboardId: string }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const routes = useWorkspaceRoutes();
  const workspaceId = routes?.workspaceId ?? '';
  const { open: openAgent } = useAgentPanel();
  const queryKey = ['dashboards', 'detail', workspaceId, dashboardId] as const;
  const { data, isLoading, error } = useQuery({
    queryKey,
    queryFn: () => getDashboard(dashboardId),
    enabled: Boolean(workspaceId)
  });
  // Explicit edit-session machine: distinguishes viewing / editing-clean /
  // saving / save-failed instead of a bare boolean. `isEditing` stays the
  // render signal so the grid below is untouched.
  const [editState, dispatchEdit] = React.useReducer(
    dashboardEditTransition,
    initialDashboardEditState
  );
  const isEditing = isDashboardEditing(editState);
  const [layouts, setLayouts] = React.useState<Layouts>({});
  // Paint gate for the grid transition suppressor
  // (`.dashboard-chart-grid:not(.dashboard-chart-grid-painted)`): RGL
  // animates items from the top-left on first paint otherwise. Set after
  // mount so the class flips on the next frame.
  const [hasPainted, setHasPainted] = React.useState(false);
  React.useEffect(() => {
    const frame = requestAnimationFrame(() => setHasPainted(true));
    return () => cancelAnimationFrame(frame);
  }, []);
  const initializedFor = React.useRef<string | null>(null);
  const gridRef = React.useRef<HTMLDivElement>(null);
  const [gridWidth, setGridWidth] = React.useState(0);

  React.useLayoutEffect(() => {
    const el = gridRef.current;
    if (!el) return;
    const measure = () => setGridWidth(el.getBoundingClientRect().width);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [data]);

  React.useEffect(() => {
    if (!data || initializedFor.current === dashboardId) return;
    initializedFor.current = dashboardId;
    const lg = data.charts.map(defaultLayout);
    setLayouts({ lg, md: adaptLayoutForCols(lg, COLS.md), sm: adaptLayoutForCols(lg, COLS.sm) });
  }, [data, dashboardId]);

  // Page-level agent context: once the dashboard is loaded, register it as the
  // fallback session context so `update_dashboard_filter` has a `dashboardId`
  // even when the drawer is opened from the generic Rail "Ask AI" trigger
  // (which does not go through openWithContext).
  // Dependency discipline: depend only on the *stable* signals `dashboardId`,
  // `data?.title` and `Boolean(data)` — NOT the whole `data` object. The three
  // cached mutators (refreshChart / layout drag / applyVariable) call
  // setQueryData with a fresh object reference ({...current, ...}) on every
  // change, so depending on `data` re-runs this effect and silently resets the
  // more-specific chart context openWithContext set (queryId/sql), which then
  // trips the agent-panel conflict check. With the narrowed deps this effect
  // only re-fires on dashboard navigation (dashboardId change) or first load
  // (data going from absent to present), so a chart refresh / layout drag /
  // variable apply no longer clobbers an active chart-level conversation. If a
  // future code path mutates `data.title` itself (e.g. dashboard renaming),
  // re-evaluate whether `data?.title` still covers it. On unmount (navigating
  // away) the page-level context is cleared so a stale dashboardId does not leak
  // into a session opened on another page.
  // Extract the stable signals to plain variables so the dependency array holds
  // only simple identifiers (avoids the react-hooks exhaustive-deps warning on
  // complex expressions) while keeping the same trigger semantics as
  // `[data, dashboardId, setPageContext]`-minus-the-whole-object.
  const dashboardTitle = data?.title;
  const dashboardReady = Boolean(data);
  void dashboardReady;
  void dashboardTitle;

  const refreshMutation = useMutation({
    mutationFn: (chartId: string) => refreshDashboardChart(dashboardId, chartId),
    onSuccess: (chart) => {
      queryClient.setQueryData<DashboardDetailType>(queryKey, (current) =>
        current
          ? {
              ...current,
              updatedAt: chart.spec.refreshedAt ?? current.updatedAt,
              charts: current.charts.map((item) =>
                item.id === chart.id ? { ...chart, layout: item.layout } : item
              )
            }
          : current
      );
    },
    onError: (error) => {
      // Batch 4: a 403 here means the actor lacks access to the underlying data
      // source (or the mutate gate), so refreshing is refused while snapshot
      // viewing still works. Surface the backend's message clearly.
      const message = userFacingError(error, t('dashboard.unableToRefreshChart'));
      toast.error(
        message.includes('data source') ? message : t('dashboard.cannotRefresh', { message })
      );
    }
  });
  // Batch H — the *other* refresh semantic. `refreshMutation` above replays the
  // SQL frozen on this dashboard chart instance (same filters, newest data).
  // This one asks the gateway to re-derive the query from the chart's metric
  // definition (POST /api/charts/:id/refresh), which is what you want after the
  // metric itself changed (e.g. a different aggregation). The gateway also syncs
  // the snapshot on every other dashboard showing this asset, so we only need to
  // patch the instances rendered here.
  const rebuildMutation = useMutation({
    mutationFn: ({ assetId }: { instanceId: string; assetId: string }) => refreshChartById(assetId),
    onSuccess: (result, { assetId }) => {
      if (result.status !== 'success') {
        toast.error(result.error ?? t('dashboard.rebuildFailed'));
        return;
      }
      const { rows, columns, sourceSql, refreshedAt } = result.config;
      queryClient.setQueryData<DashboardDetailType>(queryKey, (current) =>
        current
          ? {
              ...current,
              updatedAt: refreshedAt ?? current.updatedAt,
              charts: current.charts.map((item) =>
                chartAssetId(item) === assetId
                  ? { ...item, spec: { ...item.spec, rows, columns, sourceSql, refreshedAt } }
                  : item
              )
            }
          : current
      );
      toast.success(t('dashboard.chartRebuilt'));
    },
    onError: (error) => {
      // A 409 here is the gateway's explicit "this chart is backed by a fixed
      // query" refusal — show its message rather than a generic failure.
      toast.error(userFacingError(error, t('dashboard.unableToRebuildChart')));
    }
  });
  const layoutMutation = useMutation({
    mutationFn: (nextLayout: Layout[]) =>
      updateDashboardLayout(
        dashboardId,
        nextLayout.map((item) => ({ id: item.i, layout: toStoredLayout(item) }))
      ),
    onSuccess: (result, nextLayout) => {
      dispatchEdit({ type: 'SAVE_OK' });
      queryClient.setQueryData<DashboardDetailType>(queryKey, (current) =>
        current
          ? {
              ...current,
              updatedAt: result.updatedAt,
              charts: current.charts.map((chart) => {
                const item = nextLayout.find((candidate) => candidate.i === chart.id);
                return item ? { ...chart, layout: toStoredLayout(item) } : chart;
              })
            }
          : current
      );
    },
    onError: (error) => {
      dispatchEdit({ type: 'SAVE_ERROR', error: userFacingError(error) });
      toast.error(userFacingError(error, t('dashboard.unableToSaveLayout')));
    }
  });
  // Batch C (one-shot refresh): re-run every refreshable chart in a single
  // call. Skipped charts (no source query / failed re-execution) stay on
  // their snapshots — only the refreshed instances are patched so the rest
  // of the grid never re-renders / resizes.
  const refreshAllMutation = useMutation({
    mutationFn: () => refreshAllDashboardCharts(dashboardId),
    onSuccess: (result) => {
      const byId = new Map(result.refreshed.map((item) => [item.id, item]));
      queryClient.setQueryData<DashboardDetailType>(queryKey, (current) =>
        current
          ? {
              ...current,
              updatedAt: result.updatedAt,
              charts: current.charts.map((item) => {
                const fresh = byId.get(item.id);
                return fresh ? { ...fresh, layout: item.layout } : item;
              })
            }
          : current
      );
      if (result.skipped.length > 0) {
        toast.warning(
          t('dashboard.refreshPartial', {
            count: result.refreshed.length,
            skipped: result.skipped.length
          })
        );
      } else {
        toast.success(t('dashboard.refreshAllDone', { count: result.refreshed.length }));
      }
    },
    onError: (error) => {
      toast.error(userFacingError(error, t('dashboard.unableToRefreshAll')));
    }
  });
  const persistLayout = (_currentLayout: Layout[], allLayouts: Layouts) => {
    // Keep md/sm derived from the edited lg layout so a drag on desktop
    // never leaves phones/tablets on a stale auto-generated arrangement.
    const lgLayout = allLayouts.lg ?? _currentLayout;
    const next = {
      ...allLayouts,
      lg: lgLayout,
      md: adaptLayoutForCols(lgLayout, COLS.md),
      sm: adaptLayoutForCols(lgLayout, COLS.sm)
    };
    setLayouts(next);
    if (!isEditing) return;
    if (lgLayout.length) {
      dispatchEdit({ type: 'SAVE_START', pendingLayouts: lgLayout.length });
      layoutMutation.mutate(lgLayout);
    }
  };

  // RGL animates item positions on breakpoint change; ECharts instances
  // resize via ResizeObserver, but one explicit window resize settles any
  // chart that measured mid-transition.
  const handleBreakpointChange = React.useCallback(() => {
    requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
  }, []);

  // Batch 4 (Dashboard Filter / Variable DSL): applying a variable re-executes the
  // subscribed metric-backed charts. We patch only those charts in the cache so
  // the rest of the dashboard never re-renders / resizes — the local refresh
  // stays scoped to the affected cards.
  const [pendingVarNames, setPendingVarNames] = React.useState<Set<string>>(new Set());
  const [unsupportedCharts, setUnsupportedCharts] = React.useState<Record<string, string>>({});
  // Crossfilter: last value applied per variable name through either the
  // filter bar or a chart click. Tracked here (the filter bar owns its own
  // input state) so a second click on the same category can toggle-clear.
  const [appliedValues, setAppliedValues] = React.useState<Record<string, unknown>>({});

  const applyVariable = useMutation({
    mutationFn: ({ variable, value }: { variable: DashboardVariable; value: unknown }) =>
      applyDashboardVariable(dashboardId, variable.name, value),
    onMutate: ({ variable }) => {
      const subscribed = (data?.charts ?? [])
        .filter((c) => (c.boundVariables ?? []).includes(variable.name))
        .map((c) => c.id);
      setPendingVarNames((prev) => {
        const next = new Set(prev);
        next.add(variable.name);
        return next;
      });
      return { subscribed };
    },
    onSuccess: (result, { variable }) => {
      const refreshedById = new Map(result.refreshed.map((r) => [r.chartId, r]));
      queryClient.setQueryData<DashboardDetailType>(queryKey, (current) =>
        current
          ? {
              ...current,
              charts: current.charts.map((chart) => {
                const r = refreshedById.get(chart.id);
                return r
                  ? {
                      ...chart,
                      spec: {
                        ...chart.spec,
                        rows: r.rows,
                        columns: r.columns,
                        refreshedAt: r.refreshedAt,
                        sourceSql: r.sourceSql
                      }
                    }
                  : chart;
              })
            }
          : current
      );
      setUnsupportedCharts((prev) => {
        const next = { ...prev };
        result.refreshed.forEach((r) => {
          delete next[r.chartId];
        });
        result.skipped.forEach((s) => {
          next[s.chartId] = s.reason;
        });
        return next;
      });
      void variable;
    },
    onError: (error) => {
      toast.error(userFacingError(error, t('dashboard.failedToApplyFilter')));
    },
    onSettled: (_d, _e, { variable }) => {
      setPendingVarNames((prev) => {
        const next = new Set(prev);
        next.delete(variable.name);
        return next;
      });
    }
  });

  const handleApplyVariable = React.useCallback(
    (variable: DashboardVariable, value: unknown) => {
      setAppliedValues((prev) => ({ ...prev, [variable.name]: value }));
      applyVariable.mutate({ variable, value });
    },
    [applyVariable]
  );

  // Crossfilter target: first dimension/text variable in dashboard order.
  // Null = no eligible variable, charts stay non-interactive.
  const crossfilterTarget = React.useMemo(
    () => pickCrossfilterTarget(data?.variables ?? []),
    [data?.variables]
  );

  const handleChartClick = React.useCallback(
    (clicked: string) => {
      if (!crossfilterTarget || isEditing || applyVariable.isPending) return;
      const next = nextCrossfilterValue(appliedValues[crossfilterTarget.name], clicked);
      setAppliedValues((prev) => ({ ...prev, [crossfilterTarget.name]: next }));
      applyVariable.mutate(
        { variable: crossfilterTarget, value: next },
        {
          onSuccess: () => {
            if (next) {
              toast.success(
                t('dashboard.crossfilterApplied', {
                  variable: crossfilterTarget.name,
                  value: next
                })
              );
            } else {
              toast.success(
                t('dashboard.crossfilterCleared', { variable: crossfilterTarget.name })
              );
            }
          }
        }
      );
    },
    [crossfilterTarget, isEditing, appliedValues, applyVariable, t]
  );

  if (isLoading) return <DashboardGridSkeleton />;
  if (error || !data)
    return (
      <div className='text-destructive rounded-lg border p-4 text-sm'>
        {error?.message || t('dashboard.dashboardNotFound')}
      </div>
    );

  return (
    <div className='space-y-5'>
      <div className='border-border/60 bg-card flex flex-wrap items-center justify-between gap-4 rounded-xl border px-4 py-3'>
        <div className='flex items-center gap-3'>
          <div className='bg-muted text-muted-foreground flex size-9 items-center justify-center rounded-lg'>
            <Icons.dashboard className='size-4' />
          </div>
          <div>
            <p className='font-semibold'>{data.title}</p>
            <p className='text-muted-foreground text-xs'>
              {isEditing ? t('dashboard.editLayoutHint') : t('dashboard.savedChartsDesc')}
            </p>
            {!isEditing && <RefreshScheduleControl dashboardId={dashboardId} />}
          </div>
        </div>
        <div className='flex items-center gap-2'>
          {data.isPublic ? (
            <Badge variant='secondary'>
              <Icons.share className='size-3' /> {t('dashboard.shared')}
            </Badge>
          ) : (
            <Badge variant='outline'>{t('dashboard.private')}</Badge>
          )}
          <Button
            type='button'
            size='sm'
            variant='outline'
            isLoading={refreshAllMutation.isPending}
            disabled={data.charts.length === 0}
            onClick={() => refreshAllMutation.mutate()}
          >
            <Icons.refresh />
            {t('dashboard.refreshAll')}
          </Button>
          <Button
            type='button'
            size='sm'
            variant={isEditing ? 'default' : 'outline'}
            onClick={() =>
              dispatchEdit(isEditing ? { type: 'DISCARD' } : { type: 'ENTER_EDIT' })
            }
          >
            {isEditing ? <Icons.check /> : <Icons.edit />}
            {isEditing ? t('dashboard.done') : t('dashboard.editLayout')}
          </Button>
        </div>
      </div>

      <DashboardVariablePanel
        dashboardId={dashboardId}
        workspaceId={workspaceId}
        variables={data.variables ?? []}
        charts={data.charts}
        pendingNames={pendingVarNames}
        onApply={handleApplyVariable}
      />

      <div
        className={cn(
          data.report?.markdown &&
            'grid items-start gap-5 xl:grid-cols-[minmax(0,24rem)_minmax(0,1fr)]'
        )}
      >
        {data.report?.markdown ? (
          <aside className='border-border/60 bg-card min-w-0 rounded-xl border px-4 py-3'>
            <div className='flex items-center gap-2'>
              <div className='bg-muted text-muted-foreground flex size-7 items-center justify-center rounded-lg'>
                <Icons.report className='size-3.5' />
              </div>
              <div className='min-w-0'>
                <p className='text-sm font-semibold'>{t('dashboard.reportTitle')}</p>
                <p className='text-muted-foreground text-xs'>
                  {t('dashboard.reportUpdated', {
                    date: new Date(data.report.updatedAt).toLocaleString()
                  })}
                </p>
              </div>
            </div>
            <div className='mt-2 min-w-0'>
              <DashboardReportMarkdown content={data.report.markdown} className='text-sm' />
            </div>
          </aside>
        ) : null}
        <div ref={gridRef} className='min-w-0'>
          <GridLayout
            width={gridWidth || 1280}
            className={cn(
              'dashboard-chart-grid min-h-48',
              isEditing && 'dashboard-chart-grid-editing',
              hasPainted && 'dashboard-chart-grid-painted'
            )}
            layouts={layouts}
            breakpoints={BREAKPOINTS}
            cols={COLS}
            rowHeight={34}
            margin={[16, 16]}
            containerPadding={[0, 0]}
            compactType='vertical'
            preventCollision={false}
            draggableHandle='.dashboard-chart-drag-handle'
            draggableCancel='.dashboard-chart-action, input, select, textarea, [data-dontdrag]'
            isDraggable={isEditing}
            isResizable={isEditing}
            resizeHandles={['se']}
            onLayoutChange={persistLayout}
            onBreakpointChange={handleBreakpointChange}
          >
            {data.charts.map((chart) => {
              const canRefresh = Boolean(chart.spec.sourceSql);
              const assetId = chartAssetId(chart);
              const canRebuild = Boolean(assetId && chartSourceMetric(chart));
              const variableRefreshing =
                pendingVarNames.size > 0 &&
                (chart.boundVariables ?? []).some((v) => pendingVarNames.has(v));
              const unsupportedReason = unsupportedCharts[chart.id];
              // Crossfilter is view-mode only: editing, refreshing and
              // unbound states stay non-interactive. The active-value badge
              // shows only on charts actually bound to the target variable —
              // unbound cards already carry the "filter not applied" hint.
              const isCrossfilterBound = Boolean(
                crossfilterTarget && (chart.boundVariables ?? []).includes(crossfilterTarget.name)
              );
              const crossfilterValue =
                crossfilterTarget && isCrossfilterBound
                  ? String(appliedValues[crossfilterTarget.name] ?? '')
                  : '';
              const canCrossfilter = Boolean(
                crossfilterTarget && !isEditing && !variableRefreshing
              );
              return (
                <div key={chart.id} className='group relative min-w-0'>
                  {isEditing ? (
                    <div className='pointer-events-none absolute inset-x-3 top-2 z-10 flex items-center justify-between'>
                      <span className='dashboard-chart-drag-handle bg-background/95 text-muted-foreground pointer-events-auto inline-flex cursor-grab items-center gap-1 rounded-md border px-2 py-1 text-dense shadow-sm active:cursor-grabbing'>
                        <Icons.gripVertical className='size-3' /> {t('dashboard.move')}
                      </span>
                    </div>
                  ) : null}
                  {unsupportedReason ? (
                    <span
                      className='border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-400 absolute left-2 top-2 z-10 inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-dense'
                      title={t('dashboard.filterNotAppliedTitle')}
                    >
                      <Icons.alertCircle className='size-3' /> {t('dashboard.filterNotApplied')}
                    </span>
                  ) : null}
                  <GwChartCard
                    spec={chart.spec}
                    workspaceId={workspaceId}
                    showSaveAction={false}
                    fillHeight
                    className={cn('h-full', isEditing && 'ring-primary/30 ring-1')}
                    onDataPointClick={canCrossfilter ? handleChartClick : undefined}
                    crossfilterValue={crossfilterValue || null}
                    crossfilterVariableName={crossfilterTarget?.name ?? null}
                    onRefresh={canRefresh ? () => refreshMutation.mutate(chart.id) : undefined}
                    onRebuildFromMetric={
                      canRebuild && assetId
                        ? () => rebuildMutation.mutate({ instanceId: chart.id, assetId })
                        : undefined
                    }
                    isRefreshing={
                      (refreshMutation.isPending && refreshMutation.variables === chart.id) ||
                      (rebuildMutation.isPending &&
                        rebuildMutation.variables?.instanceId === chart.id) ||
                      variableRefreshing
                    }
                    onAskAgent={() =>
                      openAgent(
                        chart.sourceSessionId
                          ? { sessionId: chart.sourceSessionId }
                          : { forceNewSession: true }
                      )
                    }
                  />
                </div>
              );
            })}
          </GridLayout>
        </div>
      </div>

      {refreshMutation.error || layoutMutation.error ? (
        <p className='text-destructive text-sm'>
          {[refreshMutation.error, layoutMutation.error].find(
            (item): item is Error => item instanceof Error
          )?.message || 'Unable to save dashboard changes.'}
        </p>
      ) : null}
      <Link
        href={routes?.dashboards ?? `/w/${workspaceId}/dashboards`}
        className={cn(buttonVariants({ variant: 'outline' }))}
      >
        <Icons.chevronLeft /> {t('dashboard.allDashboards')}
      </Link>
    </div>
  );
}
