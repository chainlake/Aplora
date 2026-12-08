'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Background,
  BackgroundVariant,
  ConnectionMode,
  Controls,
  ReactFlow,
  ReactFlowProvider,
  useEdgesState,
  useNodesState,
  useReactFlow,
  type Connection
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { toast } from 'sonner';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { ConfirmDeleteDialog } from '@/components/confirm-delete-dialog';
import { Icons } from '@/components/icons';
import { useRouter, useSearchParams } from '@/spa/router';
import { useMediaQuery } from '@/hooks/use-media-query';
import { useWorkspaceRoutes } from '@/features/workspaces/hooks/use-workspace-routes';

import { deleteModel, deleteRelationship, updateRelationship } from '../api/service';
import {
  metricKeys,
  metricsQueryOptions,
  modelKeys,
  modelsQueryOptions,
  relationshipKeys,
  relationshipsQueryOptions
} from '../api/queries';
import type { Metric, ModelRelationship, ModelSummary } from '../api/types';
import { MetricFormDialog } from './metric-form-dialog';
import { ModelFormDialog } from './model-form';
import { ModelPropertiesPanel, type CanvasSelection } from './model-properties-panel';
import { ModelTableNode, type ModelFlowNode } from './model-table-node';
import { RelationshipDialog, type RelationshipDialogInitial } from './relationship-dialog';
import { RelationshipEdge, type RelationshipFlowEdge } from './relationship-edge';
import { ManageRelationshipsDialog } from './manage-relationships-dialog';
import {
  MODEL_NODE_WIDTH,
  computeModelLayout,
  estimateNodeHeight,
  modelCanvasStorageKey,
  readStoredLayout,
  relationshipCardinalityLabels,
  writeStoredLayout,
  type CanvasLayoutDirection
} from '../utils/model-graph';
import { userFacingError } from '@/lib/user-error';

const nodeTypes = { model: ModelTableNode };
const edgeTypes = { relationship: RelationshipEdge };

export function ModelCanvas() {
  return (
    <ReactFlowProvider>
      <ModelCanvasInner />
    </ReactFlowProvider>
  );
}

function ModelCanvasInner() {
  const { t } = useTranslation();
  const router = useRouter();
  const routerRef = React.useRef(router);
  routerRef.current = router;
  const searchParams = useSearchParams();
  const projectRoutes = useWorkspaceRoutes();
  const queryClient = useQueryClient();
  const { isOpen: isMobile } = useMediaQuery('(max-width: 767px)');
  const { fitView } = useReactFlow();

  const modelsQuery = useQuery(modelsQueryOptions());
  const metricsQuery = useQuery(metricsQueryOptions());
  const relationshipsQuery = useQuery(relationshipsQueryOptions());

  const workspaceId = projectRoutes?.workspaceId;
  const storageKey = modelCanvasStorageKey(workspaceId);
  const stored = React.useMemo(() => readStoredLayout(storageKey), [storageKey]);
  const positionsRef = React.useRef<Record<string, { x: number; y: number }>>(
    stored?.positions ?? {}
  );
  const [expanded, setExpanded] = React.useState<Record<string, boolean>>(stored?.expanded ?? {});
  const [search, setSearch] = React.useState(searchParams.get('q') ?? '');
  const [layoutDirection, setLayoutDirection] = React.useState<CanvasLayoutDirection>('LR');
  const [showInactive, setShowInactive] = React.useState(true);
  const [selection, setSelection] = React.useState<CanvasSelection>(null);
  const didInitialSelect = React.useRef(false);
  const [relationshipDialog, setRelationshipDialog] = React.useState<{
    open: boolean;
    initial?: RelationshipDialogInitial;
  }>({ open: false });
  const [manageOpen, setManageOpen] = React.useState(false);
  const [metricDialog, setMetricDialog] = React.useState<{
    open: boolean;
    model?: ModelSummary;
    metric?: Metric;
  }>({ open: false });
  const [editModel, setEditModel] = React.useState<ModelSummary | null>(null);
  const [deleteRelationshipTarget, setDeleteRelationshipTarget] =
    React.useState<ModelRelationship | null>(null);
  const [deleteModelTarget, setDeleteModelTarget] = React.useState<ModelSummary | null>(null);
  const [deleting, setDeleting] = React.useState(false);
  const [deleteError, setDeleteError] = React.useState<string | null>(null);

  const sourceFilter = searchParams.get('source');
  const qParam = searchParams.get('q');
  React.useEffect(() => {
    // Keep the sidebar search (which writes ?q=) in sync with the canvas.
    setSearch(qParam ?? '');
  }, [qParam]);
  const allModels = React.useMemo(() => modelsQuery.data ?? [], [modelsQuery.data]);
  const models = React.useMemo(() => {
    const needle = search.trim().toLowerCase();
    return allModels.filter((model) => {
      if (sourceFilter && model.dataConnectionId !== sourceFilter) return false;
      if (!needle) return true;
      if (model.name.toLowerCase().includes(needle)) return true;
      return model.dimensions.some((dimension) => dimension.name.toLowerCase().includes(needle));
    });
  }, [allModels, search, sourceFilter]);

  const metricsByModel = React.useMemo(() => {
    const map = new Map<string, Metric[]>();
    for (const metric of metricsQuery.data ?? []) {
      const list = map.get(metric.modelId) ?? [];
      list.push(metric);
      map.set(metric.modelId, list);
    }
    return map;
  }, [metricsQuery.data]);

  const visibleIds = React.useMemo(() => new Set(models.map((model) => model.id)), [models]);
  const relationships = React.useMemo(
    () =>
      (relationshipsQuery.data ?? []).filter(
        (relationship) =>
          visibleIds.has(relationship.sourceModelId) && visibleIds.has(relationship.targetModelId)
      ),
    [relationshipsQuery.data, visibleIds]
  );

  const [nodes, setNodes, onNodesChange] = useNodesState<ModelFlowNode>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<RelationshipFlowEdge>([]);

  const invalidateSemantic = React.useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: modelKeys.all });
    void queryClient.invalidateQueries({ queryKey: metricKeys.all });
    void queryClient.invalidateQueries({ queryKey: relationshipKeys.all });
  }, [queryClient]);

  const handleToggleExpand = React.useCallback(
    (modelId: string) => {
      setExpanded((previous) => {
        const next = { ...previous, [modelId]: !previous[modelId] };
        writeStoredLayout(storageKey, { positions: positionsRef.current, expanded: next });
        return next;
      });
    },
    [storageKey]
  );

  const handleSelectModel = React.useCallback((modelId: string) => {
    setSelection({ kind: 'model', modelId });
  }, []);

  const handleSelectColumn = React.useCallback((modelId: string, column: string) => {
    setSelection({ kind: 'model', modelId, column });
  }, []);

  const handleOpenModel = React.useCallback(
    (model: ModelSummary) => {
      const href = workspaceId ? `/w/${workspaceId}/models/${model.id}` : `/models/${model.id}`;
      routerRef.current.push(href);
    },
    [workspaceId]
  );

  const handleAddMeasure = React.useCallback((model: ModelSummary) => {
    setMetricDialog({ open: true, model });
  }, []);

  const handleEditModel = React.useCallback((model: ModelSummary) => {
    setEditModel(model);
  }, []);

  const handleRequestDeleteModel = React.useCallback((model: ModelSummary) => {
    setDeleteError(null);
    setDeleteModelTarget(model);
  }, []);

  // Build nodes/edges whenever the visible data or layout options change.
  React.useEffect(() => {
    const layout = computeModelLayout(models, metricsByModel, relationships, layoutDirection);
    const nextNodes: ModelFlowNode[] = models.map((model) => {
      const modelMetrics = metricsByModel.get(model.id) ?? [];
      const isExpanded = Boolean(expanded[model.id]);
      return {
        id: model.id,
        type: 'model',
        position: positionsRef.current[model.id] ?? layout.get(model.id) ?? { x: 0, y: 0 },
        width: MODEL_NODE_WIDTH,
        height: estimateNodeHeight(model, modelMetrics, isExpanded),
        data: {
          model,
          metrics: modelMetrics,
          expanded: isExpanded,
          selectedColumn: null,
          relatedColumns: new Set<string>(),
          relationshipColumns: new Set(
            relationships
              .filter(
                (relationship) =>
                  relationship.sourceModelId === model.id || relationship.targetModelId === model.id
              )
              .flatMap((relationship) =>
                relationship.sourceModelId === model.id
                  ? relationship.sourceColumns
                  : relationship.targetColumns
              )
          ),
          canMutate: model.canMutate !== false,
          onToggleExpand: handleToggleExpand,
          onSelectModel: handleSelectModel,
          onSelectColumn: handleSelectColumn,
          onAddMeasure: handleAddMeasure,
          onEditModel: handleEditModel,
          onOpenModel: handleOpenModel,
          onDeleteModel: handleRequestDeleteModel
        }
      };
    });
    const nextEdges: RelationshipFlowEdge[] = relationships
      .filter((relationship) => showInactive || relationship.isActive)
      .map((relationship) => ({
        id: relationship.id,
        source: relationship.sourceModelId,
        target: relationship.targetModelId,
        sourceHandle: `${relationship.sourceColumns[0]}:right`,
        targetHandle: `${relationship.targetColumns[0]}:left`,
        type: 'relationship',
        data: { relationship }
      }));
    setNodes(nextNodes);
    setEdges(nextEdges);
    // Wait for React Flow to measure the nodes before fitting. Pass the node
    // ids explicitly: fitting without them can run against the previous
    // (single-node) store and zoom into one card at tablet widths.
    const fitNodes = nextNodes.map((node) => ({ id: node.id }));
    window.setTimeout(() => fitView({ nodes: fitNodes, padding: 0.12, duration: 220 }), 180);
  }, [
    models,
    metricsByModel,
    relationships,
    layoutDirection,
    showInactive,
    expanded,
    handleToggleExpand,
    handleSelectModel,
    handleSelectColumn,
    handleAddMeasure,
    handleEditModel,
    handleOpenModel,
    handleRequestDeleteModel,
    setNodes,
    setEdges,
    fitView
  ]);

  // Selection highlight without rebuilding positions.
  React.useEffect(() => {
    const selectedModelId = selection?.kind === 'model' ? selection.modelId : null;
    const selectedColumn = selection?.kind === 'model' ? selection.column : undefined;
    const selectedRelationshipId =
      selection?.kind === 'relationship' ? selection.relationshipId : null;
    setNodes((previous) =>
      previous.map((node) => ({
        ...node,
        selected: node.id === selectedModelId,
        data: {
          ...node.data,
          selectedColumn: node.id === selectedModelId ? (selectedColumn ?? null) : null,
          relatedColumns: new Set(
            selectedRelationshipId
              ? (() => {
                  const relationship = relationships.find(
                    (entry) => entry.id === selectedRelationshipId
                  );
                  if (!relationship) return [];
                  return relationship.sourceModelId === node.id
                    ? relationship.sourceColumns
                    : relationship.targetModelId === node.id
                      ? relationship.targetColumns
                      : [];
                })()
              : []
          )
        }
      }))
    );
    setEdges((previous) =>
      previous.map((edge) => ({
        ...edge,
        selected: edge.id === selectedRelationshipId
      }))
    );
  }, [selection, relationships, setNodes, setEdges]);

  const relationshipParam = searchParams.get('relationship');
  const focusParam = searchParams.get('focus');

  // First load: select the first relationship (or model) so the properties
  // panel is useful immediately; deep links still win.
  React.useEffect(() => {
    if (didInitialSelect.current) return;
    if (modelsQuery.isLoading || relationshipsQuery.isLoading) return;
    if (relationshipParam || focusParam) {
      didInitialSelect.current = true;
      return;
    }
    const firstRelationship = relationships[0];
    if (firstRelationship) {
      setSelection({ kind: 'relationship', relationshipId: firstRelationship.id });
    } else if (models[0]) {
      setSelection({ kind: 'model', modelId: models[0].id });
    }
    didInitialSelect.current = true;
  }, [
    modelsQuery.isLoading,
    relationshipsQuery.isLoading,
    relationships,
    models,
    relationshipParam,
    focusParam
  ]);

  // Deep links: ?focus=<modelId> / ?relationship=<id>. Read the strings, not
  // the URLSearchParams object (a new object each render would re-fire this
  // effect and re-create the selection forever).
  React.useEffect(() => {
    if (relationshipParam) {
      setSelection((previous) =>
        previous?.kind === 'relationship' && previous.relationshipId === relationshipParam
          ? previous
          : { kind: 'relationship', relationshipId: relationshipParam }
      );
      const relationship = (relationshipsQuery.data ?? []).find(
        (entry) => entry.id === relationshipParam
      );
      if (relationship) {
        window.setTimeout(
          () =>
            fitView({
              nodes: [{ id: relationship.sourceModelId }, { id: relationship.targetModelId }],
              padding: 1.2,
              duration: 300
            }),
          80
        );
      }
    } else if (focusParam) {
      setSelection((previous) =>
        previous?.kind === 'model' && previous.modelId === focusParam
          ? previous
          : { kind: 'model', modelId: focusParam }
      );
      window.setTimeout(
        () => fitView({ nodes: [{ id: focusParam }], padding: 1.4, duration: 300 }),
        80
      );
    }
  }, [relationshipParam, focusParam, relationshipsQuery.data, fitView]);

  const handleLayoutChange = React.useCallback(
    (direction: CanvasLayoutDirection) => {
      positionsRef.current = {};
      writeStoredLayout(storageKey, { positions: {}, expanded });
      setLayoutDirection(direction);
    },
    [storageKey, expanded]
  );

  const handleAutoArrange = React.useCallback(() => {
    positionsRef.current = {};
    writeStoredLayout(storageKey, { positions: {}, expanded });
    const layout = computeModelLayout(models, metricsByModel, relationships, layoutDirection);
    setNodes((previous) =>
      previous.map((node) => ({
        ...node,
        position: layout.get(node.id) ?? node.position
      }))
    );
    window.setTimeout(() => fitView({ padding: 0.15, duration: 300 }), 40);
  }, [
    storageKey,
    expanded,
    models,
    metricsByModel,
    relationships,
    layoutDirection,
    setNodes,
    fitView
  ]);

  const handleNodeDragStop = React.useCallback(
    (_event: MouseEvent | TouchEvent, node: ModelFlowNode) => {
      positionsRef.current = {
        ...positionsRef.current,
        [node.id]: { x: node.position.x, y: node.position.y }
      };
      writeStoredLayout(storageKey, { positions: positionsRef.current, expanded });
    },
    [storageKey, expanded]
  );

  const handleConnect = React.useCallback(
    (connection: Connection) => {
      let sourceId = connection.source;
      let targetId = connection.target;
      let sourceHandle = connection.sourceHandle;
      let targetHandle = connection.targetHandle;
      if (sourceHandle?.endsWith(':left')) {
        [sourceId, targetId] = [targetId, sourceId];
        [sourceHandle, targetHandle] = [targetHandle, sourceHandle];
      }
      const sourceColumn = sourceHandle ? sourceHandle.slice(0, sourceHandle.lastIndexOf(':')) : '';
      const targetColumn = targetHandle ? targetHandle.slice(0, targetHandle.lastIndexOf(':')) : '';
      if (!sourceId || !targetId || !sourceColumn || !targetColumn) return;
      if (sourceId === targetId) {
        toast.error(t('model.canvas.relationshipSelf'));
        return;
      }
      const sourceModel = models.find((model) => model.id === sourceId);
      const targetModel = models.find((model) => model.id === targetId);
      if (!sourceModel || !targetModel) return;
      if (sourceModel.dataConnectionId !== targetModel.dataConnectionId) {
        toast.error(t('model.canvas.relationshipCrossSource'));
        return;
      }
      setRelationshipDialog({
        open: true,
        initial: {
          sourceModelId: sourceId,
          sourceColumn,
          targetModelId: targetId,
          targetColumn
        }
      });
    },
    [models, t]
  );

  const handleRelationshipSaved = React.useCallback(
    (relationship: ModelRelationship) => {
      setRelationshipDialog({ open: false });
      invalidateSemantic();
      setSelection({ kind: 'relationship', relationshipId: relationship.id });
      toast.success(t('model.canvas.relationshipSaved'));
    },
    [invalidateSemantic, t]
  );

  const handleDeleteRelationship = React.useCallback(async () => {
    if (!deleteRelationshipTarget) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await deleteRelationship(deleteRelationshipTarget.id);
      setDeleteRelationshipTarget(null);
      setSelection(null);
      invalidateSemantic();
      toast.success(t('model.canvas.relationshipDeleted'));
    } catch (reason) {
      setDeleteError(userFacingError(reason, t('model.canvas.relationshipDeleteFailed')));
    } finally {
      setDeleting(false);
    }
  }, [deleteRelationshipTarget, invalidateSemantic, t]);

  const handleConfirmDeleteModel = React.useCallback(async () => {
    if (!deleteModelTarget) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await deleteModel(deleteModelTarget.id);
      setDeleteModelTarget(null);
      setSelection(null);
      invalidateSemantic();
      toast.success(t('model.deletedModel'));
    } catch (reason) {
      setDeleteError(userFacingError(reason, t('model.deleteModelError')));
    } finally {
      setDeleting(false);
    }
  }, [deleteModelTarget, invalidateSemantic, t]);

  const handleToggleActive = React.useCallback(
    async (relationship: ModelRelationship) => {
      try {
        await updateRelationship(relationship.id, { isActive: !relationship.isActive });
        invalidateSemantic();
      } catch (reason) {
        toast.error(userFacingError(reason, t('model.canvas.relationshipSaveFailed')));
      }
    },
    [invalidateSemantic, t]
  );

  const handleRetry = React.useCallback(() => {
    void modelsQuery.refetch();
    void metricsQuery.refetch();
    void relationshipsQuery.refetch();
  }, [modelsQuery, metricsQuery, relationshipsQuery]);

  const isLoading =
    (modelsQuery.isLoading && allModels.length === 0) ||
    (relationshipsQuery.isLoading && (relationshipsQuery.data ?? []).length === 0);

  return (
    <div className='flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-border/60 bg-card'>
      <div className='hidden flex-wrap items-center gap-2 border-b px-3 py-2 md:flex'>
        <label className='border-input focus-within:border-ring focus-within:ring-ring/30 flex h-7 w-52 items-center gap-2 rounded-md border px-2 focus-within:ring-[2px]'>
          <Icons.search className='text-muted-foreground size-3.5 shrink-0' />
          <input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder={t('model.canvas.search')}
            className='placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-xs outline-none'
            aria-label={t('model.canvas.search')}
          />
        </label>
        {sourceFilter ? (
          <Badge variant='secondary' className='gap-1'>
            {t('model.canvas.filteredSource')}
          </Badge>
        ) : null}
        <div className='ml-auto flex flex-wrap items-center gap-1.5'>
          <Button
            type='button'
            size='sm'
            variant={layoutDirection === 'LR' ? 'secondary' : 'ghost'}
            onClick={() => handleLayoutChange('LR')}
            aria-label={t('model.canvas.layoutHorizontal')}
          >
            <Icons.chevronRight className='size-3.5' />
          </Button>
          <Button
            type='button'
            size='sm'
            variant={layoutDirection === 'TB' ? 'secondary' : 'ghost'}
            onClick={() => handleLayoutChange('TB')}
            aria-label={t('model.canvas.layoutVertical')}
          >
            <Icons.chevronDown className='size-3.5' />
          </Button>
          <Button type='button' size='sm' variant='outline' onClick={handleAutoArrange}>
            {t('model.canvas.autoArrange')}
          </Button>
          <label className='text-muted-foreground flex items-center gap-1.5 text-xs'>
            <Switch checked={showInactive} onCheckedChange={setShowInactive} />
            {t('model.canvas.showInactive')}
          </label>
          <Button type='button' size='sm' variant='outline' onClick={() => setManageOpen(true)}>
            <Icons.share className='size-3.5' />
            {t('model.canvas.manageRelationships')}
          </Button>
          <Button type='button' size='sm' onClick={() => setRelationshipDialog({ open: true })}>
            <Icons.add className='size-3.5' />
            {t('model.canvas.newRelationship')}
          </Button>
        </div>
      </div>

      <div className='flex min-h-0 flex-1'>
        <div className='relative min-w-0 flex-1'>
          {!isMobile ? (
            <div className='h-[calc(100dvh-var(--top-bar-height)-13rem)] min-h-[520px]'>
              <ReactFlow
                nodes={nodes}
                edges={edges}
                nodeTypes={nodeTypes}
                edgeTypes={edgeTypes}
                onNodesChange={onNodesChange}
                onEdgesChange={onEdgesChange}
                onConnect={handleConnect}
                onNodeDragStop={handleNodeDragStop}
                onNodeClick={(_event, node) => handleSelectModel(node.id)}
                onEdgeClick={(_event, edge) =>
                  setSelection({ kind: 'relationship', relationshipId: edge.id })
                }
                onPaneClick={() => setSelection(null)}
                onNodeDoubleClick={(_event, node) => {
                  const model = models.find((entry) => entry.id === node.id);
                  if (model) handleOpenModel(model);
                }}
                onEdgeDoubleClick={(_event, edge) => {
                  const relationship = relationships.find((entry) => entry.id === edge.id);
                  if (relationship) {
                    setRelationshipDialog({ open: true, initial: { relationship } });
                  }
                }}
                connectionMode={ConnectionMode.Loose}
                minZoom={0.25}
                maxZoom={2}
                nodesConnectable
                proOptions={{ hideAttribution: true }}
                className='model-canvas-flow'
              >
                <Background
                  variant={BackgroundVariant.Dots}
                  gap={18}
                  size={1}
                  className='!bg-muted/20'
                />
                <Controls className='lineage-controls' showInteractive={false} />
              </ReactFlow>
            </div>
          ) : null}

          {isLoading ? (
            <div className='bg-card/70 pointer-events-none absolute inset-0 flex items-center justify-center'>
              <Icons.spinner className='text-muted-foreground size-5 animate-spin' />
            </div>
          ) : null}
          {modelsQuery.error ? (
            <div className='border-destructive/40 bg-destructive/10 text-destructive absolute inset-x-3 top-3 flex items-center gap-2 rounded-lg border px-3 py-2 text-xs'>
              <Icons.alertCircle className='size-4 shrink-0' />
              <span className='min-w-0 flex-1'>{userFacingError(modelsQuery.error)}</span>
              <Button type='button' size='sm' variant='outline' onClick={handleRetry}>
                {t('model.canvas.retry')}
              </Button>
            </div>
          ) : null}
          {!isLoading && !modelsQuery.error && models.length === 0 ? (
            <div className='pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 p-6 text-center'>
              <Icons.box className='text-muted-foreground/60 size-8' />
              <p className='text-sm font-medium'>{t('model.canvas.empty')}</p>
              <p className='text-muted-foreground max-w-sm text-xs'>
                {t('model.canvas.emptyHint')}
              </p>
            </div>
          ) : null}

          <div className='text-muted-foreground pointer-events-none absolute bottom-3 left-3 hidden items-center gap-3 rounded-md border bg-popover px-2 py-1.5 text-dense shadow-xs md:flex'>
            <span className='inline-flex items-center gap-1'>
              <span className='bg-primary-strong inline-block h-0.5 w-4' />
              {t('model.canvas.active')}
            </span>
            <span className='inline-flex items-center gap-1'>
              <span className='bg-muted-foreground inline-block h-0.5 w-4 border-t border-dashed' />
              {t('model.canvas.inactive')}
            </span>
            <span className='inline-flex items-center gap-1'>
              <span className='bg-card rounded border px-1 font-mono text-dense'>1</span>
              <span className='bg-card rounded border px-1 font-mono text-dense'>*</span>
              {t('model.canvas.cardinality')}
            </span>
          </div>
        </div>

        <ModelPropertiesPanel
          selection={selection}
          models={models}
          metricsByModel={metricsByModel}
          relationships={relationships}
          onClose={() => setSelection(null)}
          onOpenModel={handleOpenModel}
          onEditModel={handleEditModel}
          onAddMeasure={handleAddMeasure}
          onDeleteModel={handleRequestDeleteModel}
          onRelationshipSaved={(relationship) => {
            invalidateSemantic();
            setSelection({ kind: 'relationship', relationshipId: relationship.id });
          }}
          onDeleteRelationship={(relationship) => {
            setDeleteError(null);
            setDeleteRelationshipTarget(relationship);
          }}
        />
      </div>

      {/* Mobile read-only fallback: React Flow is intentionally not mounted. */}
      {isMobile ? (
        <div className='min-h-0 flex-1 overflow-auto p-3'>
          <label className='border-input focus-within:border-ring flex h-9 items-center gap-2 rounded-md border px-2.5'>
            <Icons.search className='text-muted-foreground size-3.5' />
            <input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder={t('model.canvas.search')}
              className='min-w-0 flex-1 bg-transparent text-xs outline-none'
              aria-label={t('model.canvas.search')}
            />
          </label>
          <div className='mt-3 space-y-2'>
            {models.map((model) => (
              <div key={model.id} className='bg-card rounded-lg border p-3'>
                <div className='flex items-center gap-2'>
                  <span className='text-sm font-semibold'>{model.name}</span>
                  <Badge variant='outline'>
                    {model.baseTableKind === 'query'
                      ? t('model.canvas.kindQuery')
                      : t('model.canvas.kindTable')}
                  </Badge>
                </div>
                <p className='text-muted-foreground mt-0.5 truncate font-mono text-dense'>
                  {model.baseTable}
                </p>
                <p className='text-muted-foreground mt-1 text-dense'>
                  {t('model.canvas.nodeCounts', {
                    columns: model.dimensions.length,
                    totalColumns: model.dimensions.length,
                    measures: (metricsByModel.get(model.id) ?? []).length,
                    totalMeasures: (metricsByModel.get(model.id) ?? []).length
                  })}
                </p>
              </div>
            ))}
          </div>
          <div className='mt-4 space-y-2'>
            <p className='text-muted-foreground text-dense font-semibold tracking-[0.12em] uppercase'>
              {t('model.canvas.relationships')}
            </p>
            {relationships.length === 0 ? (
              <p className='text-muted-foreground text-xs'>{t('model.canvas.noRelationships')}</p>
            ) : (
              relationships.map((relationship) => {
                const labels = relationshipCardinalityLabels(relationship.cardinality);
                return (
                  <div key={relationship.id} className='bg-card rounded-lg border p-3'>
                    <div className='flex items-center justify-between gap-2'>
                      <span className='text-xs font-medium'>
                        {relationship.sourceModelName} → {relationship.targetModelName}
                      </span>
                      <Badge variant={relationship.isActive ? 'secondary' : 'outline'}>
                        {relationship.isActive
                          ? t('model.canvas.active')
                          : t('model.canvas.inactive')}
                      </Badge>
                    </div>
                    <p className='text-muted-foreground mt-1 font-mono text-dense'>
                      {relationship.sourceColumns.join(', ')} ={' '}
                      {relationship.targetColumns.join(', ')}
                    </p>
                    <p className='text-muted-foreground mt-1 text-dense'>
                      {t(`model.canvas.cardinality_${relationship.cardinality}`)} · {labels.source}:
                      {labels.target}
                    </p>
                  </div>
                );
              })
            )}
          </div>
        </div>
      ) : null}

      <RelationshipDialog
        open={relationshipDialog.open}
        onOpenChange={(open) => setRelationshipDialog((previous) => ({ ...previous, open }))}
        models={models}
        initial={relationshipDialog.initial}
        onSaved={handleRelationshipSaved}
      />

      <ManageRelationshipsDialog
        open={manageOpen}
        onOpenChange={setManageOpen}
        relationships={relationships}
        onEdit={(relationship) => setRelationshipDialog({ open: true, initial: { relationship } })}
        onDelete={(relationship) => {
          setDeleteError(null);
          setDeleteRelationshipTarget(relationship);
        }}
        onNew={() => setRelationshipDialog({ open: true })}
        onToggleActive={(relationship) => void handleToggleActive(relationship)}
      />

      {metricDialog.model ? (
        <MetricFormDialog
          model={metricDialog.model}
          metric={metricDialog.metric}
          open={metricDialog.open}
          onOpenChange={(open) => setMetricDialog((previous) => ({ ...previous, open }))}
          onSaved={() => {
            setMetricDialog({ open: false });
            void queryClient.invalidateQueries({ queryKey: metricKeys.all });
          }}
        />
      ) : null}

      {editModel ? (
        <ModelFormDialog
          open={Boolean(editModel)}
          onOpenChange={(open) => {
            if (!open) setEditModel(null);
          }}
          model={editModel}
          onSaved={() => {
            setEditModel(null);
            void queryClient.invalidateQueries({ queryKey: modelKeys.all });
          }}
        />
      ) : null}

      <ConfirmDeleteDialog
        open={deleteRelationshipTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteRelationshipTarget(null);
        }}
        onClosed={() => setDeleteError(null)}
        title={t('model.canvas.deleteRelationship')}
        description={
          deleteRelationshipTarget
            ? t('model.canvas.deleteRelationshipDesc', {
                from: deleteRelationshipTarget.sourceModelName,
                to: deleteRelationshipTarget.targetModelName
              })
            : undefined
        }
        confirmLabel={t('model.canvas.delete')}
        loadingLabel={t('model.canvas.deletingRelationship')}
        loading={deleting}
        error={deleteError}
        onConfirm={() => void handleDeleteRelationship()}
      />

      <ConfirmDeleteDialog
        open={deleteModelTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteModelTarget(null);
        }}
        onClosed={() => setDeleteError(null)}
        title={t('model.canvas.deleteModel')}
        description={
          deleteModelTarget
            ? t('model.canvas.deleteModelDesc', { name: deleteModelTarget.name })
            : undefined
        }
        confirmLabel={t('model.canvas.delete')}
        loadingLabel={t('model.canvas.deletingModel')}
        loading={deleting}
        error={deleteError}
        requireText={deleteModelTarget?.name ?? ''}
        requireLabel={
          deleteModelTarget
            ? t('model.canvas.deleteModelDesc', { name: deleteModelTarget.name })
            : undefined
        }
        onConfirm={() => void handleConfirmDeleteModel()}
      />
    </div>
  );
}
