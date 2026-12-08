'use client';

import {
  BaseEdge,
  EdgeLabelRenderer,
  getSmoothStepPath,
  type Edge,
  type EdgeProps
} from '@xyflow/react';
import { cn } from '@/lib/utils';

import type { ModelRelationship } from '../api/types';
import { relationshipCardinalityLabels } from '../utils/model-graph';

export interface RelationshipEdgeData {
  relationship: ModelRelationship;
  [key: string]: unknown;
}

export type RelationshipFlowEdge = Edge<RelationshipEdgeData, 'relationship'>;

export function RelationshipEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  data,
  selected
}: EdgeProps<RelationshipFlowEdge>) {
  const relationship = data?.relationship;
  if (!relationship) return null;
  const [edgePath] = getSmoothStepPath({
    sourceX,
    sourceY,
    sourcePosition,
    targetX,
    targetY,
    targetPosition,
    borderRadius: 14
  });
  const labels = relationshipCardinalityLabels(relationship.cardinality);
  const active = relationship.isActive;
  const stroke = selected
    ? 'var(--primary)'
    : active
      ? 'var(--primary)'
      : 'var(--muted-foreground)';
  const sourceLabelX = sourceX + (targetX >= sourceX ? 14 : -14);
  const targetLabelX = targetX - (targetX >= sourceX ? 14 : -14);
  const sourceLabelY = sourceY - 14;
  const targetLabelY = targetY + 10;
  return (
    <>
      <BaseEdge
        id={id}
        path={edgePath}
        interactionWidth={20}
        style={{
          stroke,
          strokeWidth: selected ? 2.5 : 1.5,
          opacity: active ? 0.9 : 0.5,
          ...(active ? {} : { strokeDasharray: '5 5' })
        }}
      />
      <EdgeLabelRenderer>
        <span
          className={cn(
            'nodrag nopan bg-card text-muted-foreground border-border absolute inline-flex h-4 min-w-4 items-center justify-center rounded border px-1 font-mono text-dense leading-none shadow-xs',
            selected && 'border-primary/40 text-primary-strong',
            !active && 'opacity-70'
          )}
          style={{
            transform: `translate(-50%, -50%) translate(${sourceLabelX}px, ${sourceLabelY}px)`
          }}
        >
          {labels.source}
        </span>
        <span
          className={cn(
            'nodrag nopan bg-card text-muted-foreground border-border absolute inline-flex h-4 min-w-4 items-center justify-center rounded border px-1 font-mono text-dense leading-none shadow-xs',
            selected && 'border-primary/40 text-primary-strong',
            !active && 'opacity-70'
          )}
          style={{
            transform: `translate(-50%, -50%) translate(${targetLabelX}px, ${targetLabelY}px)`
          }}
        >
          {labels.target}
        </span>
      </EdgeLabelRenderer>
    </>
  );
}
