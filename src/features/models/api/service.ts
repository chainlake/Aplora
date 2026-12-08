import { gatewayFetch } from '@/lib/gateway-client';
import { listConnections } from '@/components/data-sources/connections';

import type {
  CrossFilterDirection,
  Metric,
  ModelDependents,
  ModelDetail,
  ModelDimension,
  ModelRelationship,
  ModelSummary,
  RelationshipCardinality,
  RelationshipJoinType,
  SlayerCompileResult,
  SlayerJoinedField,
  SlayerModelDoc,
  SlayerValidateItem
} from './types';
import type { SlayerTimeDimension } from './slayer-time';

type ApiResponse<T> = { success: true; data: T } | { success: false; error?: { message?: string } };

/**
 * Shared Gateway request helper for every model-related endpoint. Mirrors the
 * `request` helper in the dashboards `service.ts` so the envelope/error
 * handling stays in one shape across the console.
 */
export async function request<T>(
  input: RequestInfo | URL,
  init?: RequestInit,
  fallbackMessage = 'Model request failed.'
): Promise<T> {
  const response = await gatewayFetch(String(input), {
    ...init,
    headers: { 'Content-Type': 'application/json', ...init?.headers }
  });
  const payload = (await response.json()) as ApiResponse<T>;
  if (!response.ok || !payload.success) {
    throw new Error(!payload.success ? payload.error?.message || fallbackMessage : fallbackMessage);
  }
  return payload.data;
}

/** `GET /api/models` — every visible model in the current org (projectId is
 * intentionally omitted so the listing shows the org-wide set, matching the
 * gateway's "all visible" semantics). */
export function listModels(): Promise<ModelSummary[]> {
  return request<ModelSummary[]>('/api/models');
}

/** `GET /api/models/:id` — single model detail. */
export function getModel(id: string): Promise<ModelDetail> {
  return request<ModelDetail>(`/api/models/${encodeURIComponent(id)}`);
}

/** `GET /api/models/:id/dependents` — resources that reference this model,
 * grouped by type (e.g. `{ resourceType: 'metric', count: 2 }`). */
export function getModelDependents(id: string): Promise<ModelDependents> {
  return request<ModelDependents>(`/api/models/${encodeURIComponent(id)}/dependents`);
}

// ---------------------------------------------------------------------------
// Model mutations
// ---------------------------------------------------------------------------

export interface CreateModelInput {
  name: string;
  dataConnectionId: string;
  baseTable: string;
  primaryKey?: string;
  timeColumn?: string;
  dimensions: ModelDimension[];
}

/** `POST /api/models` — create a manual semantic model. `source` is forced to
 * `'manual'` server-side; the gateway ignores any client `source`. */
export function createModel(input: CreateModelInput): Promise<ModelDetail> {
  return request<ModelDetail>('/api/models', {
    method: 'POST',
    body: JSON.stringify({
      name: input.name,
      dataConnectionId: input.dataConnectionId,
      baseTable: input.baseTable,
      primaryKey: input.primaryKey,
      timeColumn: input.timeColumn,
      dimensions: input.dimensions,
      source: 'manual'
    })
  });
}

export interface UpdateModelInput {
  name?: string;
  baseTable?: string;
  primaryKey?: string;
  timeColumn?: string;
  dimensions?: ModelDimension[];
}

/** `PATCH /api/models/:id` — update a model (dimensions / base table re-check). */
export function updateModel(id: string, input: UpdateModelInput): Promise<ModelDetail> {
  return request<ModelDetail>(`/api/models/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(input)
  });
}

/** `DELETE /api/models/:id` — owner/org-admin only; 409 when
 * referenced by metrics (gateway returns the blocking reference list). */
export function deleteModel(id: string): Promise<void> {
  return request<void>(`/api/models/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

// ---------------------------------------------------------------------------
// Metric queries
// ---------------------------------------------------------------------------

/** `GET /api/metrics` — every visible metric in the org. Pass `modelId` to let
 * the gateway filter server-side (the param is already supported). Used by the
 * Models listing to group counts by model without N+1 requests. */
export function listMetrics(modelId?: string): Promise<Metric[]> {
  const query = modelId ? `?modelId=${encodeURIComponent(modelId)}` : '';
  return request<Metric[]>(`/api/metrics${query}`);
}

/** `GET /api/metrics/:id` — single metric detail (edit prefill). */
export function getMetric(id: string): Promise<Metric> {
  return request<Metric>(`/api/metrics/${encodeURIComponent(id)}`);
}

export interface MetricQueryResult {
  queryId: string;
  status: 'success' | 'failed' | 'timeout';
  columns: string[];
  rows: Record<string, unknown>[];
  meta: Array<{ name: string; type?: string }>;
  error?: string | null;
}

/**
 * `POST /api/metrics/:id/query` — run a metric's aggregation grouped by the
 * given declared dimension names and return real rows for preview. Reuses the
 * gateway's `generateMetricQuery` pipeline (the same engine the Agent's
 * `render_query_metric` uses), so the preview reflects exactly what a saved
 * chart would execute. `filters` is omitted from the manual build flow (filter
 * UI is a later batch).
 */
export function queryMetric(
  metricId: string,
  groupBy: string[],
  filters: unknown[] = []
): Promise<MetricQueryResult> {
  return request<MetricQueryResult>(`/api/metrics/${encodeURIComponent(metricId)}/query`, {
    method: 'POST',
    body: JSON.stringify({ groupBy, filters })
  });
}

// ---------------------------------------------------------------------------
// Metric mutations
// ---------------------------------------------------------------------------

export interface CreateMetricInput {
  name: string;
  modelId: string;
  aggregation: Metric['aggregation'];
  /** Model column; omit for `count(*)`. */
  expression?: string;
  /** SLayer measure expression; omit for simple metrics. */
  formula?: string;
}

/** `POST /api/metrics` — create a manual metric. `source` is forced to
 * `'manual'` server-side. `filters` is omitted (fixed filter conditions are a
 * later batch). */
export function createMetric(input: CreateMetricInput): Promise<Metric> {
  return request<Metric>('/api/metrics', {
    method: 'POST',
    body: JSON.stringify({
      name: input.name,
      modelId: input.modelId,
      aggregation: input.aggregation,
      expression: input.expression,
      formula: input.formula,
      source: 'manual'
    })
  });
}

export interface UpdateMetricInput {
  name?: string;
  aggregation?: Metric['aggregation'];
  expression?: string;
  /** SLayer formula; empty string clears it back to a simple metric. */
  formula?: string;
}

/** `PATCH /api/metrics/:id` — update a metric. */
export function updateMetric(id: string, input: UpdateMetricInput): Promise<Metric> {
  return request<Metric>(`/api/metrics/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(input)
  });
}

/** `DELETE /api/metrics/:id` — gated by the parent model (same 403 rule as update). */
export function deleteMetric(id: string): Promise<void> {
  return request<void>(`/api/metrics/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

// ---------------------------------------------------------------------------
// Relationships
// ---------------------------------------------------------------------------

/** `GET /api/relationships` — every relationship whose two endpoints are
 * visible. Pass `modelId` for the model-detail Relationships tab. */
export function listRelationships(modelId?: string): Promise<ModelRelationship[]> {
  const query = modelId ? `?modelId=${encodeURIComponent(modelId)}` : '';
  return request<ModelRelationship[]>(`/api/relationships${query}`);
}

export function getRelationship(id: string): Promise<ModelRelationship> {
  return request<ModelRelationship>(`/api/relationships/${encodeURIComponent(id)}`);
}

export interface CreateRelationshipInput {
  sourceModelId: string;
  targetModelId: string;
  sourceColumns: string[];
  targetColumns: string[];
  cardinality?: RelationshipCardinality;
  crossFilterDirection?: CrossFilterDirection;
  isActive?: boolean;
  joinType?: RelationshipJoinType;
  name?: string;
  description?: string;
}

/** `POST /api/relationships` — create a manual relationship. The gateway
 * forces `source: 'manual'`; Agent-created edges use the same handler with no
 * `source` and land on `ai_agent`. */
export function createRelationship(input: CreateRelationshipInput): Promise<ModelRelationship> {
  return request<ModelRelationship>('/api/relationships', {
    method: 'POST',
    body: JSON.stringify({ ...input, source: 'manual' })
  });
}

export interface UpdateRelationshipInput {
  sourceModelId?: string;
  targetModelId?: string;
  sourceColumns?: string[];
  targetColumns?: string[];
  cardinality?: RelationshipCardinality;
  crossFilterDirection?: CrossFilterDirection;
  isActive?: boolean;
  joinType?: RelationshipJoinType;
  name?: string;
  description?: string | null;
}

/** `PATCH /api/relationships/:id` — update cardinality, active state, name,
 * description, or the full endpoint/column set. */
export function updateRelationship(
  id: string,
  input: UpdateRelationshipInput
): Promise<ModelRelationship> {
  return request<ModelRelationship>(`/api/relationships/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(input)
  });
}

/** `DELETE /api/relationships/:id` — both endpoints must be mutable. */
export function deleteRelationship(id: string): Promise<void> {
  return request<void>(`/api/relationships/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

// Re-export the data-source list so the model form does not reach across the
// feature boundary for the connection dropdown.
export { listConnections };

/** Load a physical table's columns for the model-form ingest flow
 * ("从表加载列"): resolves `db[.schema].table` against the connector
 * metadata endpoint and maps to dimension rows. SELECT/WITH base tables
 * are rejected by the caller (nothing physical to introspect). */
export async function importTableColumns(input: {
  connectionId: string;
  database: string;
  table: string;
  schema?: string;
}): Promise<Array<{ name: string; column: string; type: string }>> {
  const { getExplorerTableDetails } = await import('@/features/sql-editor/api/service');
  const details = await getExplorerTableDetails(
    input.database,
    input.table,
    input.schema,
    input.connectionId
  );
  return details.columns.map((col) => ({ name: col.name, column: col.name, type: col.type }));
}

export interface SlayerCompileInput {
  measures: string[];
  dimensions?: string[];
  /** Time bucketing on the model's declared time column (Gateway validates). */
  timeDimensions?: SlayerTimeDimension[];
  filters?: string[];
  limit?: number;
  execute?: boolean;
  maxResultRows?: number;
}

/** `POST /api/slayer/query` — deterministic compile (dry_run), optionally executed. */
export function compileSlayerQuery(
  modelId: string,
  input: SlayerCompileInput
): Promise<SlayerCompileResult> {
  return request<SlayerCompileResult>('/api/slayer/query', {
    method: 'POST',
    body: JSON.stringify({ modelId, ...input })
  });
}

/** `GET /api/slayer/models/:id` — converted SlayerModel document + ChainLake ids. */
export function inspectSlayerModel(modelId: string): Promise<{
  chainlake: { modelId: string; connectionId: string };
  slayer: SlayerModelDoc;
  relationships?: unknown[];
  joinedFields?: SlayerJoinedField[];
}> {
  return request(`/api/slayer/models/${encodeURIComponent(modelId)}`);
}

/** `POST /api/slayer/validate` — syntax-check converted model(s) via the sidecar save path. */
export function validateSlayerModel(modelId?: string): Promise<SlayerValidateItem[]> {
  return request('/api/slayer/validate', {
    method: 'POST',
    body: JSON.stringify(modelId ? { modelId } : {})
  });
}
