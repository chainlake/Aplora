'use client';

import { memo } from 'react';
import { useTheme } from 'next-themes';
import { useTranslation } from 'react-i18next';
import { Handle, Position, type Node, type NodeProps, type NodeTypes } from '@xyflow/react';
import { Icons } from '@/components/icons';
import { ModelSourceBadge } from '@/features/models/components/model-source-badge';
import { cn } from '@/lib/utils';

import type { LineageNodeSource, LineageResourceType } from '../types';

export interface ResourceNodeData {
  resourceType: LineageResourceType;
  label: string;
  hop?: number;
  secondary?: string;
  metrics?: { label: string; value: string }[];
  source?: LineageNodeSource;
  isCenter: boolean;
  isBoundary: boolean;
  onExpand: (nodeId: string) => void;
  [key: string]: unknown;
}

export type ResourceFlowNode = Node<ResourceNodeData, LineageResourceType>;

interface ResourceConfig {
  icon: React.ComponentType<{ className?: string }>;
  /** Tailwind bg class for the icon box, e.g. 'bg-indigo-500/10'. */
  iconBg: string;
  /** Tailwind text class for the icon, e.g. 'text-indigo-500 dark:text-indigo-400'. */
  iconColor: string;
  /** Hex colour used for: step badge bg, type label, edge stroke, minimap fill, legend swatch. */
  color: string;
  /** Dark-mode variant of `color` (the 500-scale hexes drop under ~3:1 on the
      dark card surfaces, so every JS-consumed colour needs a lighter twin). */
  colorDark: string;
}

export const RESOURCE_CONFIG: Record<LineageResourceType, ResourceConfig> = {
  table: {
    icon: Icons.table,
    iconBg: 'bg-slate-500/10',
    iconColor: 'text-slate-500 dark:text-slate-400',
    color: '#64748b',
    colorDark: '#94a3b8'
  },
  model: {
    icon: Icons.box,
    iconBg: 'bg-indigo-500/10',
    iconColor: 'text-indigo-500 dark:text-indigo-400',
    color: '#6366f1',
    colorDark: '#818cf8'
  },
  metric: {
    icon: Icons.chartLine,
    iconBg: 'bg-violet-500/10',
    iconColor: 'text-violet-500 dark:text-violet-400',
    color: '#8b5cf6',
    colorDark: '#a78bfa'
  },
  chart: {
    icon: Icons.chartBar,
    iconBg: 'bg-amber-500/10',
    iconColor: 'text-amber-500 dark:text-amber-400',
    color: '#f59e0b',
    colorDark: '#fbbf24'
  },
  dashboard: {
    icon: Icons.dashboard,
    iconBg: 'bg-sky-500/10',
    iconColor: 'text-sky-500 dark:text-sky-400',
    color: '#0ea5e9',
    colorDark: '#38bdf8'
  }
};

function ResourceNodeImpl({ id, data }: NodeProps<ResourceFlowNode>) {
  const { t } = useTranslation();
  const { resolvedTheme } = useTheme();
  const config = RESOURCE_CONFIG[data.resourceType];
  const Icon = config.icon;
  // JS-consumed colours (inline styles / canvas) can't use `dark:` variants,
  // so pick the light/dark twin from the active theme.
  const typeColor = resolvedTheme === 'dark' ? config.colorDark : config.color;
  const showSource =
    (data.resourceType === 'model' || data.resourceType === 'metric') && data.source;
  const hasMetrics = !!data.metrics && data.metrics.length > 0;
  const hasSecondary = !!data.secondary;

  return (
    <div
      className={cn(
        'group relative flex w-[220px] flex-col gap-2 rounded-lg border bg-card px-3 py-2.5 shadow-md transition-all hover:shadow-lg',
        data.isCenter
          ? 'border-primary/40 ring-2 ring-primary/20'
          : 'border-border/70 hover:border-border'
      )}
    >
      <Handle
        type='target'
        position={Position.Left}
        className='!h-2 !w-2 !border-border !bg-muted-foreground/40'
      />

      {/* Step badge — coloured pill matching the resource type. Hop 0 (centre)
          is conveyed by the primary ring, so we only render for hop ≥ 1. */}
      {data.hop !== undefined && data.hop > 0 && (
        <div
          className='pointer-events-none absolute -right-2 -top-2 flex h-5 min-w-5 items-center justify-center rounded-full px-1.5 font-mono text-xs font-semibold tabular-nums text-white shadow-sm'
          style={{ backgroundColor: typeColor }}
          title={data.hop === 1 ? 'Direct neighbour' : `${data.hop} hops from centre`}
        >
          #{data.hop}
        </div>
      )}

      {/* Header: icon box + label / type label */}
      <div className='flex items-center gap-2.5'>
        <div
          className={cn(
            'flex shrink-0 items-center justify-center rounded-md p-1.5',
            config.iconBg
          )}
        >
          <Icon className={cn('size-3.5', config.iconColor)} />
        </div>
        <div className='min-w-0 flex-1'>
          <p className='truncate text-sm font-semibold leading-tight' title={data.label}>
            {data.label}
          </p>
          <div className='mt-0.5 flex items-center gap-1.5'>
            <span
              className='font-mono text-dense font-semibold uppercase tracking-[0.12em]'
              style={{ color: typeColor }}
            >
              {data.resourceType}
            </span>
            {showSource && (
              <ModelSourceBadge source={data.source === 'manual' ? 'manual' : 'ai_agent'} />
            )}
          </div>
        </div>
      </div>

      {/* Secondary line (db.schema, project, etc.) */}
      {hasSecondary && (
        <p
          className='truncate pl-[calc(1.625rem+0.625rem)] font-mono text-xs text-muted-foreground'
          title={data.secondary}
        >
          {data.secondary}
        </p>
      )}

      {/* Metric chips in the footer — separated by a hairline border so they
          read as a distinct data section, mirroring chouse-ui's metrics row. */}
      {hasMetrics && (
        <div className='flex flex-wrap gap-1 border-t border-border/50 pt-1.5'>
          {data.metrics!.slice(0, 4).map((m, i) => (
            <span
              key={`${m.label}-${i}`}
              className='inline-flex items-center gap-1 rounded-sm border border-border bg-muted px-1.5 py-0.5 font-mono text-dense uppercase tracking-wide text-muted-foreground'
              title={`${m.label}: ${m.value}`}
            >
              <span className='text-foreground/70'>{m.label}</span>
              <span className='font-medium text-foreground tabular-nums'>{m.value}</span>
            </span>
          ))}
        </div>
      )}

      {data.isBoundary && (
        <button
          type='button'
          aria-label={t('lineage.expandLineage')}
          title={t('lineage.expandMore')}
          onClick={(event) => {
            event.stopPropagation();
            data.onExpand(id);
          }}
          className='absolute -right-3 top-1/2 flex size-6 -translate-y-1/2 items-center justify-center rounded-full border border-border bg-card text-muted-foreground shadow-sm transition-colors hover:border-primary-strong hover:text-primary-strong'
        >
          <Icons.add className='size-3.5' />
        </button>
      )}

      <Handle
        type='source'
        position={Position.Right}
        className='!h-2 !w-2 !border-border !bg-muted-foreground/40'
      />
    </div>
  );
}

export const ResourceNode = memo(ResourceNodeImpl);

export const lineageNodeTypes: NodeTypes = {
  table: ResourceNode,
  model: ResourceNode,
  metric: ResourceNode,
  chart: ResourceNode,
  dashboard: ResourceNode
};
