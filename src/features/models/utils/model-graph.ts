import dagre from '@dagrejs/dagre';

import type {
  Metric,
  ModelRelationship,
  ModelSummary,
  RelationshipCardinality
} from '../api/types';

export const MODEL_NODE_WIDTH = 264;
export const MODEL_NODE_COLLAPSED_COLUMNS = 5;
export const MODEL_NODE_COLLAPSED_MEASURES = 3;
export const MODEL_NODE_ROW_HEIGHT = 26;

export type CanvasLayoutDirection = 'LR' | 'TB';

export function visibleDimensions(model: ModelSummary, expanded: boolean) {
  return expanded ? model.dimensions : model.dimensions.slice(0, MODEL_NODE_COLLAPSED_COLUMNS);
}

export function visibleMeasures(metrics: Metric[], expanded: boolean) {
  return expanded ? metrics : metrics.slice(0, MODEL_NODE_COLLAPSED_MEASURES);
}

/** Deterministic height estimate used by dagre before React Flow measures the
 * real node. Kept in sync with `ModelTableNode`'s row rhythm (26px rows). */
export function estimateNodeHeight(
  model: ModelSummary,
  metrics: Metric[],
  expanded = false
): number {
  const columns = Math.max(1, visibleDimensions(model, expanded).length);
  const measures = Math.max(1, visibleMeasures(metrics, expanded).length);
  return 62 + 20 + columns * MODEL_NODE_ROW_HEIGHT + 20 + measures * MODEL_NODE_ROW_HEIGHT + 28;
}

export function computeModelLayout(
  models: ModelSummary[],
  metricsByModel: Map<string, Metric[]>,
  relationships: ModelRelationship[],
  direction: CanvasLayoutDirection
): Map<string, { x: number; y: number }> {
  const graph = new dagre.graphlib.Graph();
  graph.setGraph({
    rankdir: direction,
    nodesep: direction === 'LR' ? 44 : 56,
    ranksep: direction === 'LR' ? 110 : 80,
    marginx: 24,
    marginy: 24
  });
  graph.setDefaultEdgeLabel(() => ({}));
  for (const model of models) {
    graph.setNode(model.id, {
      width: MODEL_NODE_WIDTH,
      height: estimateNodeHeight(model, metricsByModel.get(model.id) ?? [])
    });
  }
  for (const relationship of relationships) {
    if (graph.hasNode(relationship.sourceModelId) && graph.hasNode(relationship.targetModelId)) {
      graph.setEdge(relationship.sourceModelId, relationship.targetModelId);
    }
  }
  dagre.layout(graph);
  const positions = new Map<string, { x: number; y: number }>();
  for (const model of models) {
    const node = graph.node(model.id) as { x: number; y: number } | undefined;
    if (!node) continue;
    positions.set(model.id, {
      x: node.x - MODEL_NODE_WIDTH / 2,
      y: node.y - estimateNodeHeight(model, metricsByModel.get(model.id) ?? []) / 2
    });
  }
  return positions;
}

export function inferCardinality(
  source: ModelSummary,
  target: ModelSummary,
  sourceColumn: string,
  targetColumn: string
): RelationshipCardinality {
  const sourceIsPk = Boolean(source.primaryKey) && sourceColumn === source.primaryKey;
  const targetIsPk = Boolean(target.primaryKey) && targetColumn === target.primaryKey;
  if (sourceIsPk && targetIsPk) return 'one_to_one';
  if (targetIsPk) return 'many_to_one';
  if (sourceIsPk) return 'one_to_many';
  return 'many_to_one';
}

export function relationshipCardinalityLabels(cardinality: RelationshipCardinality): {
  source: '1' | '*';
  target: '1' | '*';
} {
  switch (cardinality) {
    case 'one_to_one':
      return { source: '1', target: '1' };
    case 'one_to_many':
      return { source: '1', target: '*' };
    case 'many_to_many':
      return { source: '*', target: '*' };
    case 'many_to_one':
    default:
      return { source: '*', target: '1' };
  }
}

export function formatMetricExpression(metric: Metric): string {
  if (metric.formula) return metric.formula;
  if (metric.aggregation === 'count') {
    return metric.expression ? `count(${metric.expression})` : 'count(*)';
  }
  if (metric.aggregation === 'count_distinct') {
    return `count_distinct(${metric.expression ?? ''})`;
  }
  return `${metric.aggregation}(${metric.expression ?? ''})`;
}

export function relationshipLabel(relationship: ModelRelationship): string {
  return `${relationship.sourceModelName} → ${relationship.targetModelName}`;
}

/** Stable localStorage key for a workspace's manual canvas layout. */
export function modelCanvasStorageKey(workspaceId: string | undefined): string {
  return `chainlake:model-canvas:${workspaceId ?? 'default'}`;
}

export interface StoredCanvasLayout {
  positions: Record<string, { x: number; y: number }>;
  expanded: Record<string, boolean>;
}

export function readStoredLayout(key: string): StoredCanvasLayout | null {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredCanvasLayout>;
    return {
      positions: parsed.positions ?? {},
      expanded: parsed.expanded ?? {}
    };
  } catch {
    return null;
  }
}

export function writeStoredLayout(key: string, layout: StoredCanvasLayout): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(layout));
  } catch {
    // localStorage unavailable (private browsing / quota) — layout is optional.
  }
}
