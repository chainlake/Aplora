'use client';

// Model detail (Batch B skeleton + Batch C Metrics tab & manual edit).
//
// Tab structure (Overview / Metrics / Dependents). Overview and Dependents are
// implemented against the gateway; the Metrics tab (Batch C) lists the metrics
// built on this model via `GET /api/metrics?modelId=`, reusing the shared
// `ModelSourceBadge`, and opens the manual metric create/edit dialog. Mirrors
// the dashboard-detail data-fetch + Tab layout conventions.

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useSearchParams } from 'react-router-dom';
import Link from '@/spa/link';
import { useWorkspaceRoutes } from '@/features/workspaces/hooks/use-workspace-routes';
import { Icons } from '@/components/icons';
import { LineageGraph } from '@/features/lineage/components/lineage-graph';
import { parseLineageNodeId } from '@/features/lineage/api/service';
import { Badge } from '@/components/ui/badge';
import { ConfirmDeleteDialog } from '@/components/confirm-delete-dialog';
import { toast } from 'sonner';
import { buttonVariants } from '@/components/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { cn } from '@/lib/utils';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from '@/components/ui/table';

import { ModelSourceBadge } from './model-source-badge';
import { MetricFormDialog } from './metric-form-dialog';
import { SemanticTab } from './semantic-tab';
import { ModelFormDialog } from './model-form';
import { BuildChartDialog } from './build-chart-dialog';
import { DashboardSaveDialog } from '@/features/dashboards/components/dashboard-save-dialog';
import {
  modelDependentsQueryOptions,
  modelMetricsQueryOptions,
  modelQueryOptions,
  modelRelationshipsQueryOptions,
  metricKeys,
  modelKeys
} from '../api/queries';
import { deleteMetric, deleteModel } from '../api/service';
import type {
  Metric,
  ModelDependents,
  ModelDetail as ModelDetailType,
  ModelRelationship
} from '../api/types';
import type { AgentChartSpec } from '@/features/ai-agent/utils/types';
import { userFacingError } from '@/lib/user-error';
import { ErrorState } from '@/components/ui/error-state';

export function ModelDetail({ modelId }: { modelId: string }) {
  const { t } = useTranslation();
  const projectRoutes = useWorkspaceRoutes();
  const modelsHref = projectRoutes?.models ?? '/models';
  const queryClient = useQueryClient();
  const modelQuery = useQuery(modelQueryOptions(modelId));
  const dependentsQuery = useQuery(modelDependentsQueryOptions(modelId));
  // Shared with the Semantic tab (measure picker). The Metrics tab keeps its
  // own query instance; both keys are invalidated together on save.
  const modelMetricsQuery = useQuery(modelMetricsQueryOptions(modelId));

  // Metric create/edit dialog state (Batch C). `metric` is undefined => create.
  const [metricDialog, setMetricDialog] = React.useState<{ open: boolean; metric?: Metric }>({
    open: false
  });
  const [editModelOpen, setEditModelOpen] = React.useState(false);

  // "Build chart" wizard state (Batch F). `presetMetricId` is set when opened
  // from a metric row's "Build chart" action (vs. the header "New chart" entry).
  const [buildChart, setBuildChart] = React.useState<{ open: boolean; presetMetricId?: string }>({
    open: false
  });
  const [savedChartConfig, setSavedChartConfig] = React.useState<AgentChartSpec | null>(null);
  const [dashboardSaveOpen, setDashboardSaveOpen] = React.useState(false);

  // Batch-3 item 3: model + metric deletion (gateway owns the endpoints;
  // console had no callers). L2 typed confirms (requireText = name).
  const [deleteModelOpen, setDeleteModelOpen] = React.useState(false);
  const [deletingModel, setDeletingModel] = React.useState(false);
  const [deleteModelError, setDeleteModelError] = React.useState<string | null>(null);
  const [deleteMetricTarget, setDeleteMetricTarget] = React.useState<Metric | null>(null);
  const [deletingMetric, setDeletingMetric] = React.useState(false);
  const [deleteMetricError, setDeleteMetricError] = React.useState<string | null>(null);

  async function handleDeleteModel() {
    setDeletingModel(true);
    setDeleteModelError(null);
    try {
      await deleteModel(modelId);
      toast.success(t('model.deletedModel'));
      setDeleteModelOpen(false);
      navigate(modelsHref);
    } catch (error) {
      // 409 when metrics still reference the model surfaces inline so the
      // user can go remove them first; the dialog stays open.
      setDeleteModelError(userFacingError(error, t('model.deleteModelError')));
    } finally {
      setDeletingModel(false);
    }
  }

  async function handleDeleteMetric() {
    if (!deleteMetricTarget) return;
    setDeletingMetric(true);
    setDeleteMetricError(null);
    try {
      await deleteMetric(deleteMetricTarget.id);
      toast.success(t('model.deletedMetric'));
      setDeleteMetricTarget(null);
      refreshMetrics();
    } catch (error) {
      setDeleteMetricError(userFacingError(error, t('model.deleteMetricError')));
    } finally {
      setDeletingMetric(false);
    }
  }

  const refreshMetrics = () => {
    void queryClient.invalidateQueries({ queryKey: metricKeys.all });
  };
  const refreshModel = () => {
    void queryClient.invalidateQueries({ queryKey: modelKeys.detail(modelId) });
  };

  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const [tab, setTab] = React.useState<string>(() => {
    const t = searchParams.get('tab');
    return t === 'metrics' ||
      t === 'semantic' ||
      t === 'relationships' ||
      t === 'dependents' ||
      t === 'overview' ||
      t === 'lineage'
      ? t
      : 'overview';
  });

  // After saving a chart from the header "New chart" entry (no preset metric),
  // guide the user into the existing "Save to Dashboard" flow. Saving from a
  // metric row leaves them on the Metrics tab (the dialog already closed).
  function handleBuildChartSaved(config: AgentChartSpec) {
    if (!buildChart.presetMetricId) {
      setSavedChartConfig(config);
      setDashboardSaveOpen(true);
    }
  }

  // Click a non-centre node in the Lineage graph: route to that resource's page.
  // model/metric resolve to the semantic-layer pages, chart/dashboard to their
  // detail pages, and a raw table jumps into the Data Explorer focused on it.
  const handleLineageNavigate = (nodeId: string) => {
    if (!projectRoutes) return;
    const { type, resourceId } = parseLineageNodeId(nodeId);
    switch (type) {
      case 'model':
        navigate(projectRoutes.model(resourceId));
        break;
      case 'metric':
        // Metrics built on this model live in the Metrics tab — switch to it.
        setTab('metrics');
        break;
      case 'chart':
        navigate(projectRoutes.chart(resourceId));
        break;
      case 'dashboard':
        navigate(projectRoutes.dashboard(resourceId));
        break;
      case 'table': {
        const dot = resourceId.indexOf('.');
        const database = resourceId.slice(0, dot);
        const tableName = resourceId.slice(dot + 1);
        navigate(projectRoutes.explorerTable(database, tableName));
        break;
      }
    }
  };

  if (modelQuery.isLoading) {
    return <div className='bg-muted h-96 animate-pulse rounded-xl' />;
  }
  if (modelQuery.error || !modelQuery.data) {
    return (
      <div className='text-destructive rounded-lg border p-4 text-sm'>
        {modelQuery.error?.message || t('model.notFound')}
      </div>
    );
  }

  const model = modelQuery.data;

  return (
    <div className='space-y-5'>
      <div className='border-border/60 bg-card flex flex-wrap items-center justify-between gap-4 rounded-xl border px-4 py-3'>
        <div className='flex items-center gap-3'>
          <div className='bg-muted text-muted-foreground flex size-9 items-center justify-center rounded-lg'>
            <Icons.box className='size-4' />
          </div>
          <div>
            <div className='flex items-center gap-2'>
              <p className='font-semibold'>{model.name}</p>
              <ModelSourceBadge source={model.source} />
            </div>
            <p className='font-mono text-xs text-muted-foreground'>{model.baseTable}</p>
          </div>
        </div>
        <div className='flex flex-wrap items-center gap-2'>
          <Link
            href={modelsHref}
            className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'cursor-pointer')}
          >
            <Icons.chevronLeft className='size-3.5' />
            {t('model.allModels')}
          </Link>
          <Link
            href={`${projectRoutes?.modelCanvas ?? '/models/canvas'}?focus=${encodeURIComponent(modelId)}`}
            className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'cursor-pointer')}
          >
            <Icons.share className='size-3.5' />
            {t('model.canvas.openModelView')}
          </Link>
          <button
            type='button'
            onClick={() => setEditModelOpen(true)}
            className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'cursor-pointer')}
          >
            <Icons.edit className='size-3.5' />
            {t('model.editModel')}
          </button>
          <button
            type='button'
            onClick={() => setBuildChart({ open: true })}
            className={cn(buttonVariants({ variant: 'default', size: 'sm' }), 'cursor-pointer')}
          >
            <Icons.chartBar className='size-3.5' />
            {t('model.newChart')}
          </button>
          <button
            type='button'
            onClick={() => setDeleteModelOpen(true)}
            className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'cursor-pointer')}
          >
            <Icons.trash className='size-3.5' />
            {t('model.deleteModel')}
          </button>
        </div>
      </div>

      <Tabs value={tab} onValueChange={setTab}>
        <div className='-mx-1 overflow-x-auto px-1'>
          <TabsList className='grid h-auto w-full grid-cols-3 sm:inline-flex sm:h-9 sm:w-max'>
            <TabsTrigger value='overview'>{t('model.tabOverview')}</TabsTrigger>
            {/* Placeholder tab — never disabled. Real data in a
                later batch. */}
            <TabsTrigger value='metrics'>{t('model.tabMetrics')}</TabsTrigger>
            <TabsTrigger value='relationships'>{t('model.tabRelationships')}</TabsTrigger>
            <TabsTrigger value='semantic'>{t('model.tabSemantic')}</TabsTrigger>
            <TabsTrigger value='dependents'>{t('model.tabDependents')}</TabsTrigger>
            <TabsTrigger value='lineage'>{t('model.tabLineage')}</TabsTrigger>
          </TabsList>
        </div>

        <TabsContent value='overview' className='space-y-6 pt-4'>
          <OverviewTab model={model} />
        </TabsContent>

        <TabsContent value='metrics' className='pt-4'>
          <MetricsTab
            model={model}
            onCreateMetric={() => setMetricDialog({ open: true })}
            onEditMetric={(metric) => setMetricDialog({ open: true, metric })}
            onDeleteMetric={(metric) => setDeleteMetricTarget(metric)}
            onBuildChart={(metric) => setBuildChart({ open: true, presetMetricId: metric.id })}
          />
        </TabsContent>

        <TabsContent value='relationships' className='pt-4'>
          <RelationshipsTab model={model} />
        </TabsContent>

        <TabsContent value='semantic' className='pt-4'>
          <SemanticTab model={model} metrics={modelMetricsQuery.data ?? []} />
        </TabsContent>

        <TabsContent value='dependents' className='pt-4'>
          <DependentsTab
            dependents={dependentsQuery.data ?? null}
            isLoading={dependentsQuery.isLoading}
            error={dependentsQuery.error instanceof Error ? dependentsQuery.error : null}
          />
        </TabsContent>

        <TabsContent value='lineage' className='h-full overflow-hidden'>
          <LineageGraph
            centerNodeId={`model:${modelId}`}
            direction='both'
            initialDepth={2}
            onNavigateToNode={handleLineageNavigate}
          />
        </TabsContent>
      </Tabs>

      <MetricFormDialog
        model={model}
        metric={metricDialog.metric}
        open={metricDialog.open}
        onOpenChange={(open) => setMetricDialog((prev) => ({ open, metric: prev.metric }))}
        onSaved={() => {
          setMetricDialog({ open: false });
          refreshMetrics();
        }}
      />

      <ModelFormDialog
        open={editModelOpen}
        onOpenChange={setEditModelOpen}
        model={model}
        onSaved={() => {
          setEditModelOpen(false);
          refreshModel();
        }}
      />

      <BuildChartDialog
        model={model}
        open={buildChart.open}
        onOpenChange={(open) => setBuildChart((prev) => ({ ...prev, open }))}
        presetMetricId={buildChart.presetMetricId}
        onSaved={handleBuildChartSaved}
      />

      {dashboardSaveOpen && savedChartConfig ? (
        <DashboardSaveDialog
          chart={savedChartConfig}
          open={dashboardSaveOpen}
          onOpenChange={setDashboardSaveOpen}
        />
      ) : null}

      <ConfirmDeleteDialog
        open={deleteModelOpen}
        onOpenChange={setDeleteModelOpen}
        onClosed={() => setDeleteModelError(null)}
        title={t('model.deleteModel')}
        description={t('model.deleteModelDesc', { name: model.name })}
        confirmLabel={t('model.delete')}
        loadingLabel={t('model.deletingModel')}
        loading={deletingModel}
        error={deleteModelError}
        requireText={model.name}
        requireLabel={t('model.deleteModelDesc', { name: model.name })}
        onConfirm={() => void handleDeleteModel()}
      />

      <ConfirmDeleteDialog
        open={deleteMetricTarget !== null}
        onOpenChange={(open) => !open && setDeleteMetricTarget(null)}
        onClosed={() => setDeleteMetricError(null)}
        title={t('model.deleteMetric')}
        description={
          deleteMetricTarget
            ? t('model.deleteMetricDesc', { name: deleteMetricTarget.name })
            : undefined
        }
        confirmLabel={t('model.delete')}
        loadingLabel={t('model.deletingMetric')}
        loading={deletingMetric}
        error={deleteMetricError}
        requireText={deleteMetricTarget?.name ?? ''}
        requireLabel={
          deleteMetricTarget
            ? t('model.deleteMetricDesc', { name: deleteMetricTarget.name })
            : undefined
        }
        onConfirm={() => void handleDeleteMetric()}
      />
    </div>
  );
}

function OverviewTab({ model }: { model: ModelDetailType }) {
  const { t } = useTranslation();
  return (
    <>
      <div className='grid grid-cols-1 gap-x-8 gap-y-4 lg:grid-cols-3'>
        <PropertyRow label={t('model.colBaseTable')} value={model.baseTable} mono />
        <PropertyRow label={t('model.fieldPrimaryKey')} value={model.primaryKey ?? '—'} mono />
        <PropertyRow label={t('model.fieldTimeColumn')} value={model.timeColumn ?? '—'} mono />
      </div>

      <div>
        <h3 className='text-muted-foreground mb-2 text-xs font-medium tracking-[0.1em] uppercase'>
          {t('model.dimensionsCount', { count: model.dimensions.length })}
        </h3>
        {model.dimensions.length === 0 ? (
          <p className='text-muted-foreground text-sm'>{t('model.noDimensions')}</p>
        ) : (
          <div className='bg-card rounded-md border border-border/40'>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('model.colName')}</TableHead>
                  <TableHead>{t('model.dimColumn')}</TableHead>
                  <TableHead>{t('model.dimType')}</TableHead>
                  <TableHead>{t('model.dimDescription')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {model.dimensions.map((dim) => (
                  <TableRow key={dim.name}>
                    <TableCell className='font-medium'>{dim.name}</TableCell>
                    <TableCell>
                      <span className='font-mono text-xs'>{dim.column}</span>
                    </TableCell>
                    <TableCell className='text-muted-foreground text-xs'>
                      {dim.type ?? '—'}
                    </TableCell>
                    <TableCell className='text-muted-foreground text-xs'>
                      {dim.description ?? '—'}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </div>
    </>
  );
}

function PropertyRow({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className='min-w-0'>
      <p className='text-muted-foreground text-xs font-medium tracking-[0.1em] uppercase'>
        {label}
      </p>
      <p className={cn('mt-1 truncate text-sm', mono && 'font-mono')} title={value}>
        {value}
      </p>
    </div>
  );
}

function RelationshipsTab({ model }: { model: ModelDetailType }) {
  const { t } = useTranslation();
  const projectRoutes = useWorkspaceRoutes();
  const query = useQuery(modelRelationshipsQueryOptions(model.id));
  const relationships = query.data ?? [];
  const canvasHref = projectRoutes?.modelCanvas ?? '/models/canvas';

  if (query.isLoading) {
    return <div className='bg-muted h-48 animate-pulse rounded-xl' />;
  }
  if (query.error) {
    return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  }
  if (relationships.length === 0) {
    return (
      <div className='border-border/70 bg-card flex min-h-48 flex-col items-center justify-center rounded-2xl border border-dashed p-8 text-center'>
        <div className='bg-muted text-muted-foreground mb-4 flex size-11 items-center justify-center rounded-xl'>
          <Icons.share className='size-5' />
        </div>
        <h2 className='text-base font-semibold'>{t('model.noRelationships')}</h2>
        <p className='text-muted-foreground mt-1 max-w-sm text-sm'>
          {t('model.noRelationshipsHint')}
        </p>
        <Link
          href={`${canvasHref}?focus=${encodeURIComponent(model.id)}`}
          className={cn(buttonVariants({ size: 'sm' }), 'mt-4 cursor-pointer')}
        >
          <Icons.share className='size-3.5' />
          {t('model.canvas.openModelView')}
        </Link>
      </div>
    );
  }

  return (
    <div className='space-y-3'>
      <div className='flex items-center justify-between gap-3'>
        <div>
          <h3 className='text-sm font-semibold'>{t('model.tabRelationships')}</h3>
          <p className='text-muted-foreground text-xs'>{t('model.relationshipsDesc')}</p>
        </div>
        <Link
          href={`${canvasHref}?focus=${encodeURIComponent(model.id)}`}
          className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'cursor-pointer')}
        >
          <Icons.share className='size-3.5' />
          {t('model.canvas.openModelView')}
        </Link>
      </div>
      <div className='bg-card overflow-x-auto rounded-md border border-border/60'>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t('model.relationshipDirection')}</TableHead>
              <TableHead>{t('model.relationshipRelatedModel')}</TableHead>
              <TableHead>{t('model.relationshipColumns')}</TableHead>
              <TableHead>{t('model.relationshipCardinality')}</TableHead>
              <TableHead>{t('model.relationshipStatus')}</TableHead>
              <TableHead className='text-right'>{t('model.colActions')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {relationships.map((relationship: ModelRelationship) => {
              const outgoing = relationship.sourceModelId === model.id;
              return (
                <TableRow key={relationship.id}>
                  <TableCell>
                    <Badge variant='outline'>
                      {outgoing ? t('model.relationshipOutgoing') : t('model.relationshipIncoming')}
                    </Badge>
                  </TableCell>
                  <TableCell className='font-medium'>
                    {outgoing ? relationship.targetModelName : relationship.sourceModelName}
                  </TableCell>
                  <TableCell>
                    <span className='font-mono text-xs'>
                      {(outgoing ? relationship.sourceColumns : relationship.targetColumns).join(
                        ', '
                      )}{' '}
                      ={' '}
                      {(outgoing ? relationship.targetColumns : relationship.sourceColumns).join(
                        ', '
                      )}
                    </span>
                  </TableCell>
                  <TableCell>
                    <Badge variant='secondary'>
                      {t(`model.canvas.cardinalityShort_${relationship.cardinality}`)}
                    </Badge>
                  </TableCell>
                  <TableCell>
                    <Badge variant={relationship.isActive ? 'secondary' : 'outline'}>
                      {relationship.isActive
                        ? t('model.relationshipActive')
                        : t('model.relationshipInactive')}
                    </Badge>
                  </TableCell>
                  <TableCell className='text-right'>
                    <Link
                      href={`${canvasHref}?relationship=${encodeURIComponent(relationship.id)}`}
                      className={cn(
                        buttonVariants({ variant: 'ghost', size: 'sm' }),
                        'cursor-pointer'
                      )}
                    >
                      {t('model.relationshipOpen')}
                    </Link>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}

function DependentsTab({
  dependents,
  isLoading,
  error
}: {
  dependents: ModelDependents | null;
  isLoading: boolean;
  error: Error | null;
}) {
  const { t } = useTranslation();
  if (isLoading) {
    return (
      <div className='text-muted-foreground flex items-center gap-2 text-sm'>
        <Icons.spinner className='size-4 animate-spin' /> {t('model.loadingDependents')}
      </div>
    );
  }
  if (error) {
    return <ErrorState error={error} />;
  }

  const total = dependents?.count ?? 0;
  if (total === 0) {
    return (
      <div className='border-border/70 bg-card flex min-h-48 flex-col items-center justify-center rounded-2xl border border-dashed p-8 text-center'>
        <div className='bg-muted text-muted-foreground mb-4 flex size-11 items-center justify-center rounded-xl'>
          <Icons.box className='size-5' />
        </div>
        <h2 className='text-base font-semibold'>{t('model.noDependents')}</h2>
        <p className='text-muted-foreground mt-1 max-w-sm text-sm'>{t('model.noDependentsHint')}</p>
      </div>
    );
  }

  return (
    <div className='space-y-3'>
      {dependents!.byType.map((entry) => (
        <div
          key={entry.resourceType}
          className='flex items-center justify-between rounded-lg border px-4 py-3'
        >
          <div className='flex items-center gap-2'>
            <Icons.box className='text-muted-foreground size-4' />
            <span className='text-sm font-medium capitalize'>{entry.resourceType}</span>
          </div>
          <Badge variant='secondary'>{entry.count}</Badge>
        </div>
      ))}
    </div>
  );
}

function MetricsTab({
  model,
  onCreateMetric,
  onEditMetric,
  onDeleteMetric,
  onBuildChart
}: {
  model: ModelDetailType;
  onCreateMetric: () => void;
  onEditMetric: (metric: Metric) => void;
  onDeleteMetric: (metric: Metric) => void;
  onBuildChart: (metric: Metric) => void;
}) {
  const { t } = useTranslation();
  const metricsQuery = useQuery(modelMetricsQueryOptions(model.id));
  const metrics = metricsQuery.data ?? [];

  return (
    <div className='space-y-4'>
      <div className='flex items-center justify-between gap-4'>
        <div>
          <h3 className='text-sm font-semibold'>{t('model.tabMetrics')}</h3>
          <p className='text-muted-foreground text-xs'>{t('model.metricsDesc')}</p>
        </div>
        <button
          type='button'
          onClick={onCreateMetric}
          className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'cursor-pointer')}
        >
          <Icons.add className='size-3.5' />
          {t('model.newMetric')}
        </button>
      </div>

      {metricsQuery.isLoading ? (
        <div className='bg-muted h-48 animate-pulse rounded-xl' />
      ) : metricsQuery.error ? (
        <ErrorState error={metricsQuery.error} onRetry={() => void metricsQuery.refetch()} />
      ) : metrics.length === 0 ? (
        <div className='border-border/70 bg-card flex min-h-48 flex-col items-center justify-center rounded-2xl border border-dashed p-8 text-center'>
          <div className='bg-muted text-muted-foreground mb-4 flex size-11 items-center justify-center rounded-xl'>
            <Icons.chartBar className='size-5' />
          </div>
          <h2 className='text-base font-semibold'>{t('model.noMetrics')}</h2>
          <p className='text-muted-foreground mt-1 max-w-sm text-sm'>{t('model.noMetricsHint')}</p>
        </div>
      ) : (
        <div className='bg-card rounded-md border border-border/60'>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('model.colName')}</TableHead>
                <TableHead>{t('model.colAggregation')}</TableHead>
                <TableHead>{t('model.colSource')}</TableHead>
                <TableHead className='text-right'>{t('model.colActions')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {metrics.map((metric) => (
                <TableRow key={metric.id}>
                  <TableCell>
                    <div className='flex min-w-0 items-center gap-2'>
                      <span className='truncate font-medium'>{metric.name}</span>
                      {/* D0-1 kind badge: formula measures vs legacy simple ones. */}
                      <Badge variant='secondary' className='shrink-0 font-mono text-dense'>
                        {metric.formula ? t('model.kindFormula') : t('model.kindSimple')}
                      </Badge>
                    </div>
                  </TableCell>
                  <TableCell>
                    <span
                      className='max-w-72 truncate font-mono text-xs'
                      title={
                        metric.formula ??
                        `${metric.aggregation}${metric.expression ? `(${metric.expression})` : '(*)'}`
                      }
                    >
                      {metric.formula ?? formatAggregation(metric.aggregation, metric.expression)}
                    </span>
                  </TableCell>
                  <TableCell>
                    <ModelSourceBadge source={metric.source} />
                  </TableCell>
                  <TableCell className='text-right'>
                    <div className='flex items-center justify-end gap-1'>
                      <button
                        type='button'
                        onClick={() => onBuildChart(metric)}
                        aria-label={t('model.buildChartFromAriaLabel', { name: metric.name })}
                        className='text-muted-foreground hover:text-foreground hover:bg-muted inline-flex size-7 items-center justify-center rounded-md transition-colors'
                      >
                        <Icons.chartBar className='size-3.5' />
                      </button>
                      <button
                        type='button'
                        onClick={() => onEditMetric(metric)}
                        aria-label={t('model.editAriaLabel', { name: metric.name })}
                        className='text-muted-foreground hover:text-foreground hover:bg-muted inline-flex size-7 items-center justify-center rounded-md transition-colors'
                      >
                        <Icons.edit className='size-3.5' />
                      </button>
                      <button
                        type='button'
                        onClick={() => onDeleteMetric(metric)}
                        aria-label={t('model.deleteMetricAriaLabel', { name: metric.name })}
                        className='text-muted-foreground hover:text-destructive hover:bg-destructive/10 inline-flex size-7 items-center justify-center rounded-md transition-colors'
                      >
                        <Icons.trash className='size-3.5' />
                      </button>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}

/** Render `aggregation(expression)` in monospace (e.g. `sum(transaction_count)`,
 * `count(*)`). Mirrors the gateway's `renderAggregation` for display only. */
function formatAggregation(aggregation: Metric['aggregation'], expression: string | null): string {
  if (aggregation === 'count') return expression ? `count(${expression})` : 'count(*)';
  if (aggregation === 'count_distinct') return `count_distinct(${expression ?? ''})`;
  return `${aggregation}(${expression ?? ''})`;
}
