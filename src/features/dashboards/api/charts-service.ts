import type { AgentChartSpec } from '@/features/ai-agent/utils/types';
import type { QuerySpec, VizSpec } from '../../ai-agent/dashboard/spec-v2.ts';
import { request } from './service';
import { upgradeChartConfig } from './chart-spec-upgrade.ts';

// Chart <-> Metric wiring (Gateway Batch 3). A chart can be metric-backed
// (carries metricRefs + a linked metric_query) or legacy (carries a fixed
// query_id snapshot). The standalone endpoints mirror the gateway surface:
//   POST   /api/charts            create (metricRefs OR queryId)
//   GET    /api/charts/:id        fetch the chart asset (handleChartAsset)
//   POST   /api/charts/:id/refresh re-run a metric-backed chart's metric query

export interface ChartFilter {
  dimension: string;
  op: string;
  value?: unknown;
}

export interface ChartSourceMetric {
  metricId: string;
  metricName: string;
  groupBy: string[];
  filters: ChartFilter[];
}

// config_json is the exact AgentChartSpec shape the GwChartCard renders, plus an
// optional `sourceMetric` used to display the originating metric on metric-backed charts.
// Batch 1 unified spec: new assets also carry `version: 2` with an executable
// `query` (QuerySpec) and a `viz` (VizSpec); old assets are upgraded in memory
// on read (see chart-spec-upgrade.ts) — never migrated destructively.
export type ChartConfig = AgentChartSpec & {
  sourceMetric?: ChartSourceMetric;
  version?: number;
  query?: QuerySpec;
  viz?: VizSpec;
};

export interface ChartAsset {
  id: string;
  queryId: string | null;
  chartType: string;
  title: string;
  source: string;
  createdAt: string;
  metricRefsJson: string | null;
  config: ChartConfig;
}

export interface CreateChartPayload {
  title?: string;
  chartType: string;
  queryId?: string;
  metricRefs?: {
    metricId?: string;
    metricIds?: string[];
    groupBy?: string[];
    filters?: ChartFilter[];
    timeGrain?: 'day' | 'week' | 'month' | 'quarter' | 'year';
    orderBy?: Array<{ field: string; direction: 'asc' | 'desc' }>;
    limit?: number;
  };
  config?: Record<string, unknown>;
}

export interface RefreshChartResult {
  id: string;
  queryId: string;
  status: string;
  columns: string[];
  rows: Record<string, unknown>[];
  sourceSql?: string;
  error?: string | null;
  config: ChartConfig;
}

export function getChart(chartId: string): Promise<ChartAsset> {
  return request<ChartAsset>(`/api/charts/${encodeURIComponent(chartId)}`).then((asset) => ({
    ...asset,
    config: upgradeChartConfig(asset.config)
  }));
}

export function createChart(payload: CreateChartPayload): Promise<{
  id: string;
  queryId: string;
  status: string;
  config: ChartConfig;
}> {
  return request<{ id: string; queryId: string; status: string; config: ChartConfig }>(
    '/api/charts',
    {
      method: 'POST',
      body: JSON.stringify(payload)
    }
  );
}

export function refreshChartById(chartId: string): Promise<RefreshChartResult> {
  return request<RefreshChartResult>(`/api/charts/${encodeURIComponent(chartId)}/refresh`, {
    method: 'POST'
  });
}

export interface ChartAssetSummary {
  id: string;
  title: string;
  chartType: string;
  source: string;
  createdAt: string;
  hasMetric: boolean;
}

/**
 * Batch 3b: the caller's own chart assets (newest first) for the dashboard
 * editor's "add existing chart" picker. Owner-scoped server-side.
 */
export function listCharts(limit = 50): Promise<ChartAssetSummary[]> {
  return request<ChartAssetSummary[]>(`/api/charts?limit=${encodeURIComponent(String(limit))}`);
}
