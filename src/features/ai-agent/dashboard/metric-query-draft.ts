// Batch 3a: metric query draft — the shared, UI-free shape behind the
// query builder form (used by ChartEditor's query section and the models
// "Build chart" wizard). Pure module: validation + QuerySpec assembly live
// here so they are unit-testable; the .tsx form only renders controls.
import type { QuerySpec } from './spec-v2.ts';

export type TimeGrain = 'day' | 'week' | 'month' | 'quarter' | 'year';

export interface DraftFilter {
  dimension: string;
  op: '=' | '!=' | '>' | '<' | '>=' | '<=' | 'in' | 'like' | 'not_like' | 'is_null' | 'is_not_null';
  value: unknown;
}

export interface DraftOrderBy {
  field: string;
  direction: 'asc' | 'desc';
}

export interface MetricQueryDraft {
  modelId: string;
  metricIds: string[];
  groupBy: string[];
  timeGrain?: TimeGrain;
  filters: DraftFilter[];
  orderBy: DraftOrderBy[];
  limit?: number;
}

export interface DraftModelShape {
  id: string;
  timeColumn: string | null;
  dimensions: Array<{ name: string; column: string }>;
  metrics: Array<{ id: string; name: string }>;
}

export function emptyDraft(modelId = ''): MetricQueryDraft {
  return { modelId, metricIds: [], groupBy: [], filters: [], orderBy: [] };
}

/**
 * Human-readable validation problems for a draft, in UI order. Empty means
 * "runnable". Mirrors the server whitelist (declared dimensions, metric
 * aliases, limit bounds) so the form fails fast instead of round-tripping.
 */
export function validateDraft(draft: MetricQueryDraft, model: DraftModelShape | null): string[] {
  const problems: string[] = [];
  if (!draft.modelId) {
    problems.push('model');
    return problems;
  }
  if (draft.metricIds.length === 0) problems.push('metrics');
  if (model) {
    const known = new Set(model.dimensions.map((d) => d.name));
    for (const name of draft.groupBy) {
      if (!known.has(name)) problems.push(`groupBy:${name}`);
    }
    if (draft.timeGrain && !model.timeColumn) problems.push('timeGrain');
    for (const filter of draft.filters) {
      if (!known.has(filter.dimension)) problems.push(`filter:${filter.dimension}`);
    }
  }
  if (
    draft.limit !== undefined &&
    (!Number.isInteger(draft.limit) || draft.limit < 1 || draft.limit > 10000)
  ) {
    problems.push('limit');
  }
  for (const order of draft.orderBy) {
    if (order.direction !== 'asc' && order.direction !== 'desc') problems.push('orderBy');
  }
  return problems;
}

/** Metric aliases the executor assigns: single metric keeps the legacy name. */
export function metricAliases(metricIds: string[]): string[] {
  return metricIds.map((_, index) =>
    metricIds.length === 1 ? 'metric_value' : `metric_value_${index}`
  );
}

/** Assemble the executable QuerySpec. Callers must run validateDraft first. */
export function draftToQuerySpec(draft: MetricQueryDraft): QuerySpec {
  return {
    kind: 'metric',
    ...(draft.modelId ? { modelId: draft.modelId } : {}),
    metrics: [...draft.metricIds],
    groupBy: [...draft.groupBy],
    ...(draft.timeGrain ? { timeGrain: draft.timeGrain } : {}),
    filters: draft.filters.map((f) => ({ dimension: f.dimension, op: f.op, value: f.value })),
    orderBy: draft.orderBy.map((o) => ({ field: o.field, direction: o.direction })),
    ...(draft.limit !== undefined ? { limit: draft.limit } : {})
  };
}

/** Default x/y mapping for a fresh result set: first group-by dim, all metrics. */
export function defaultMapping(groupBy: string[], aliases: string[]): { x?: string; y: string[] } {
  return { ...(groupBy.length > 0 ? { x: groupBy[0] } : {}), y: [...aliases] };
}
