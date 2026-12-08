'use client';

import { gatewayFetch } from '@/lib/gateway-client';
import type { ChartSection } from './dsl';
import type { QuerySpec } from './spec-v2';

/**
 * Dashboard DSL 后端调用（console → gateway BFF）。
 *
 * 刷新映射约定：`POST /api/queries/:id/run` 返回 `{ columns, rows }`
 *（rows 为按列名 key 的对象数组）。DSL data 本身不带列 key，映射按
 * 列位置来：第一列 → categories，其余列按顺序 → series[i].data。
 * 形状对不上（列不足、空结果）时抛错，调用方保留旧数据并提示。
 */

export type ChartDataOverride = ChartSection['data'];

function toNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function mapRowsToChartData(
  columns: string[],
  rows: Record<string, unknown>[],
  section: ChartSection
): ChartDataOverride {
  if (rows.length === 0) throw new Error('Query returned no rows.');
  if (columns.length < 2) throw new Error('Query must return at least 2 columns.');
  return {
    categories: rows.map((row) => String(row[columns[0]] ?? '')),
    series: section.data.series.map((s, index) => ({
      ...s,
      data: rows.map((row) => toNumber(row[columns[index + 1]]))
    }))
  };
}

export async function runDslQuery(queryId: string): Promise<{
  columns: string[];
  rows: Record<string, unknown>[];
}> {
  const response = await gatewayFetch(`/api/queries/${encodeURIComponent(queryId)}/run`, {
    method: 'POST'
  });
  if (!response.ok) {
    throw new Error(`Refresh failed (HTTP ${response.status}).`);
  }
  const json = (await response.json()) as {
    success?: boolean;
    data?: { columns?: string[]; rows?: Record<string, unknown>[] };
  };
  const columns = json.data?.columns;
  const rows = json.data?.rows;
  if (!json.success || !Array.isArray(columns) || !Array.isArray(rows)) {
    throw new Error('Unexpected refresh response.');
  }
  return { columns, rows };
}

/** 刷新单个 query 绑定的图表，返回可直接替换 section.data 的数据。 */
export async function refreshDslChartData(
  queryId: string,
  section: ChartSection
): Promise<ChartDataOverride> {
  const { columns, rows } = await runDslQuery(queryId);
  return mapRowsToChartData(columns, rows, section);
}

export async function saveDashboardDsl(dsl: unknown): Promise<{ ok: boolean; id?: string }> {
  try {
    const response = await gatewayFetch('/api/dashboards/dsl', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dsl })
    });
    if (!response.ok) return { ok: false };
    const json = (await response.json()) as { ok?: boolean; id?: string };
    return { ok: json.ok === true, id: json.id };
  } catch {
    return { ok: false };
  }
}

export interface QuerySpecResult {
  queryId: string;
  status: string;
  columns: Array<{ name: string; type?: string }>;
  rows: Record<string, unknown>[];
  sourceSql?: string;
  error?: string | null;
}

export interface V2ApplyResult {
  refreshed: Array<{
    cardId: string;
    columns: Array<{ name: string; type?: string }>;
    rows: Record<string, unknown>[];
    sourceSql?: string;
  }>;
  skipped: Array<{ cardId: string; reason: string }>;
}

/**
 * Apply v2 filter values server-side (`POST /api/dashboards/:id/v2/filter`).
 * The server merges each value as a structured filter into the affected
 * cards' QuerySpecs (auto-bound by model dimension) and executes them under
 * the caller's permissions. No stored state changes — v2 renders live.
 */
export async function applyV2Filters(
  dashboardId: string,
  values: Record<string, unknown>
): Promise<V2ApplyResult> {
  const response = await gatewayFetch(
    `/api/dashboards/${encodeURIComponent(dashboardId)}/v2/filter`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ values })
    }
  );
  if (!response.ok) throw new Error(`Filter apply failed (HTTP ${response.status}).`);
  const json = (await response.json()) as {
    success?: boolean;
    data?: Partial<V2ApplyResult> & { error?: { message?: string } | string };
  };
  if (!json.success || !json.data) {
    const err = json.data?.error;
    throw new Error(typeof err === 'string' ? err : (err?.message ?? 'Filter apply failed.'));
  }
  return {
    refreshed: Array.isArray(json.data.refreshed) ? json.data.refreshed : [],
    skipped: Array.isArray(json.data.skipped) ? json.data.skipped : []
  };
}

/**
 * Permission-gated, row-capped DISTINCT values for a model dimension
 * (filter dropdowns). Returns [] when the model hides the dimension.
 */
export async function fetchDimensionValues(
  modelId: string,
  dimension: string,
  query?: string,
  limit?: number
): Promise<string[]> {
  const params = new URLSearchParams();
  if (query) params.set('q', query);
  if (limit !== undefined) params.set('limit', String(limit));
  const suffix = params.toString() ? `?${params.toString()}` : '';
  const response = await gatewayFetch(
    `/api/models/${encodeURIComponent(modelId)}/dimensions/${encodeURIComponent(dimension)}/values${suffix}`
  );
  if (!response.ok) throw new Error(`Dimension values failed (HTTP ${response.status}).`);
  const json = (await response.json()) as { success?: boolean; data?: { values?: unknown } };
  const values = json.success ? json.data?.values : undefined;
  return Array.isArray(values) ? values.filter((v): v is string => typeof v === 'string') : [];
}

/**
 * Execute a v2 QuerySpec against the gateway (`POST /api/metric-queries/run`).
 * Metric kind only for now — the gateway rejects raw-SQL specs (400) until
 * the builder lands its own governed execution path; v2 SQL cards render
 * from their frozen snapshot instead.
 */
export async function runQuerySpec(
  query: QuerySpec,
  maxResultRows?: number
): Promise<QuerySpecResult> {
  const response = await gatewayFetch('/api/metric-queries/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      query,
      ...(maxResultRows !== undefined ? { maxResultRows } : {})
    })
  });
  if (!response.ok) throw new Error(`Query failed (HTTP ${response.status}).`);
  const json = (await response.json()) as {
    success?: boolean;
    data?: Partial<QuerySpecResult> & { status?: string };
  };
  const data = json.data ?? {};
  if (!json.success || !data.queryId || !Array.isArray(data.rows)) {
    throw new Error(
      typeof data.error === 'string' && data.error ? data.error : 'Unexpected query response.'
    );
  }
  return {
    queryId: data.queryId,
    status: data.status ?? 'success',
    columns: Array.isArray(data.columns) ? data.columns : [],
    rows: data.rows,
    ...(data.sourceSql ? { sourceSql: data.sourceSql } : {}),
    ...(data.error ? { error: data.error } : {})
  };
}
