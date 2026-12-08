'use client';

import { memo } from 'react';
import { useTranslation } from 'react-i18next';
import { Handle, Position, type Node, type NodeProps } from '@xyflow/react';
import { Icons } from '@/components/icons';
import { ModelSourceBadge } from './model-source-badge';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';

import type { Metric, ModelSummary } from '../api/types';
import { formatMetricExpression, visibleDimensions, visibleMeasures } from '../utils/model-graph';

export interface ModelTableNodeData {
  model: ModelSummary;
  metrics: Metric[];
  expanded: boolean;
  selectedColumn: string | null;
  relatedColumns: Set<string>;
  relationshipColumns: Set<string>;
  canMutate: boolean;
  onToggleExpand: (modelId: string) => void;
  onSelectModel: (modelId: string) => void;
  onSelectColumn: (modelId: string, column: string) => void;
  onAddMeasure: (model: ModelSummary) => void;
  onEditModel: (model: ModelSummary) => void;
  onOpenModel: (model: ModelSummary) => void;
  onDeleteModel: (model: ModelSummary) => void;
  [key: string]: unknown;
}

export type ModelFlowNode = Node<ModelTableNodeData, 'model'>;

function ModelTableNodeImpl({ data, selected }: NodeProps<ModelFlowNode>) {
  const { t } = useTranslation();
  const { model, metrics, expanded } = data;
  const dimensions = visibleDimensions(model, expanded);
  const measures = visibleMeasures(metrics, expanded);
  const isQuery = model.baseTableKind === 'query';
  const canMutate = data.canMutate && model.canMutate !== false;
  const TableIcon = isQuery ? Icons.terminal : Icons.table;

  return (
    <div
      className={cn(
        'bg-card text-card-foreground w-[264px] rounded-lg border shadow-md transition-shadow',
        selected
          ? 'border-primary/50 ring-primary/20 ring-2'
          : 'border-border/70 hover:border-border hover:shadow-lg'
      )}
      onDoubleClick={() => data.onOpenModel(model)}
    >
      <div className='border-border/60 flex items-start gap-2 border-b px-2.5 py-2'>
        <div className='bg-secondary text-secondary-foreground mt-0.5 grid size-6 shrink-0 place-items-center rounded-md'>
          <TableIcon className='size-3.5' />
        </div>
        <div className='min-w-0 flex-1'>
          <button
            type='button'
            className='nodrag flex min-w-0 items-center gap-1.5 text-left'
            onClick={() => data.onSelectModel(model.id)}
          >
            <span className='truncate text-sm font-semibold' title={model.name}>
              {model.name}
            </span>
            <ModelSourceBadge source={model.source} />
          </button>
          <p
            className='text-muted-foreground mt-0.5 truncate font-mono text-dense'
            title={model.baseTable}
          >
            {model.baseTable}
          </p>
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <button
                type='button'
                className='nodrag text-muted-foreground hover:bg-accent hover:text-accent-foreground grid size-6 shrink-0 place-items-center rounded'
                aria-label={t('model.canvas.modelActions')}
              >
                <Icons.ellipsis className='size-3.5' />
              </button>
            }
          />
          <DropdownMenuContent align='end' className='w-44'>
            <DropdownMenuItem onClick={() => data.onOpenModel(model)}>
              {t('model.canvas.openModel')}
            </DropdownMenuItem>
            {canMutate ? (
              <DropdownMenuItem onClick={() => data.onEditModel(model)}>
                {t('model.canvas.editModel')}
              </DropdownMenuItem>
            ) : null}
            {canMutate ? (
              <DropdownMenuItem onClick={() => data.onAddMeasure(model)}>
                {t('model.canvas.addMeasure')}
              </DropdownMenuItem>
            ) : null}
            {canMutate ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant='destructive' onClick={() => data.onDeleteModel(model)}>
                  {t('model.canvas.deleteModel')}
                </DropdownMenuItem>
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <div className='py-1'>
        <div className='text-muted-foreground flex h-5 items-center gap-2 px-2.5 text-dense font-semibold tracking-[0.12em] uppercase'>
          {t('model.canvas.columns')}
          <span className='ml-auto font-medium tracking-normal normal-case'>
            {model.dimensions.length}
          </span>
        </div>
        {dimensions.length === 0 ? (
          <p className='text-muted-foreground px-2.5 py-1 text-xs'>{t('model.canvas.noColumns')}</p>
        ) : (
          dimensions.map((dimension) => {
            const isKey = model.primaryKey === dimension.column;
            const isRelated = data.relatedColumns.has(dimension.name);
            const isSelected = data.selectedColumn === dimension.name;
            const isRelationshipColumn = data.relationshipColumns.has(dimension.name);
            return (
              <div
                key={dimension.name}
                role='button'
                tabIndex={0}
                className={cn(
                  'group relative flex h-[26px] items-center gap-1.5 px-2.5 text-xs',
                  isRelated && 'bg-accent',
                  isSelected && 'ring-primary/20 bg-accent ring-1 ring-inset'
                )}
                onClick={() => data.onSelectColumn(model.id, dimension.name)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    data.onSelectColumn(model.id, dimension.name);
                  }
                }}
              >
                {canMutate ? (
                  <>
                    <Handle
                      type='target'
                      position={Position.Left}
                      id={`${dimension.name}:left`}
                      className='!bg-muted-foreground/50 !border-card !size-2 opacity-0 group-hover:opacity-100'
                    />
                    <Handle
                      type='source'
                      position={Position.Right}
                      id={`${dimension.name}:right`}
                      className='!bg-muted-foreground/50 !border-card !size-2 opacity-0 group-hover:opacity-100'
                    />
                  </>
                ) : null}
                <Icons.table className='text-muted-foreground size-3 shrink-0' />
                <span className='min-w-0 flex-1 truncate' title={dimension.name}>
                  {dimension.name}
                </span>
                <span className='text-muted-foreground shrink-0 font-mono text-dense'>
                  {dimension.type ?? '—'}
                </span>
                {isKey ? <Icons.key className='text-primary-strong size-3 shrink-0' /> : null}
                {isRelationshipColumn ? (
                  <Icons.share className='text-muted-foreground size-3 shrink-0' />
                ) : null}
              </div>
            );
          })
        )}
      </div>

      <div className='border-border/50 border-t py-1'>
        <div className='text-muted-foreground flex h-5 items-center gap-2 px-2.5 text-dense font-semibold tracking-[0.12em] uppercase'>
          {t('model.canvas.measures')}
          <span className='ml-auto font-medium tracking-normal normal-case'>{metrics.length}</span>
        </div>
        {measures.length === 0 ? (
          <p className='text-muted-foreground px-2.5 py-1 text-xs'>
            {t('model.canvas.noMeasures')}
          </p>
        ) : (
          measures.map((metric) => (
            <div
              key={metric.id}
              className='flex h-[26px] items-center gap-1.5 px-2.5 text-xs'
              title={formatMetricExpression(metric)}
            >
              <span className='bg-secondary text-secondary-foreground grid size-3.5 shrink-0 place-items-center rounded-sm font-mono text-dense font-semibold'>
                {metric.formula ? 'fx' : 'Σ'}
              </span>
              <span className='min-w-0 flex-1 truncate'>{metric.name}</span>
              <span className='text-muted-foreground min-w-0 max-w-[52%] truncate font-mono text-dense'>
                {formatMetricExpression(metric)}
              </span>
            </div>
          ))
        )}
      </div>

      <div className='border-border/60 text-muted-foreground flex items-center justify-between gap-2 border-t px-2.5 py-1.5 text-dense'>
        <span>
          {t('model.canvas.nodeCounts', {
            columns: dimensions.length,
            totalColumns: model.dimensions.length,
            measures: measures.length,
            totalMeasures: metrics.length
          })}
        </span>
        {model.dimensions.length > dimensions.length || metrics.length > measures.length ? (
          <button
            type='button'
            className='nodrag hover:text-foreground shrink-0 hover:underline'
            onClick={() => data.onToggleExpand(model.id)}
          >
            {t('model.canvas.showAll')}
          </button>
        ) : null}
      </div>
    </div>
  );
}

export const ModelTableNode = memo(ModelTableNodeImpl);
