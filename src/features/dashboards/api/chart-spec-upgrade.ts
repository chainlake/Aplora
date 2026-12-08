// Batch 1 unified spec: read-time upgrade for pre-v2 chart configs.
// Pure module (imports only the spec mirror) so it stays unit-testable
// under plain node. charts-service applies it on read; nothing is migrated
// destructively — dashboards keep rendering frozen rows either way.
import type { AgentChartSpec } from '../../ai-agent/utils/types.ts';
import type { QueryFilter, QuerySpec, VizSpec } from '../../ai-agent/dashboard/spec-v2.ts';
import { ChartTypeV2Schema } from '../../ai-agent/dashboard/spec-v2.ts';

export type UpgradeableChartConfig = AgentChartSpec & {
  sourceMetric?: unknown;
  version?: unknown;
  query?: unknown;
  viz?: unknown;
};

export interface UpgradedFields {
  version: 2;
  query?: QuerySpec;
  viz: VizSpec;
}

interface LegacySourceMetric {
  metricId?: unknown;
  metricIds?: unknown;
  groupBy?: unknown;
  filters?: unknown;
  timeGrain?: unknown;
  orderBy?: unknown;
  limit?: unknown;
}

/**
 * Derive the executable QuerySpec + VizSpec from legacy fields
 * (sourceMetric / sourceSql / xAxis / yAxis) when a config predates v2.
 * Already-v2 configs pass through untouched (same reference). Generic over
 * the input so strict legacy shapes (e.g. ChartConfig) survive the round
 * trip without widening.
 */
export function upgradeChartConfig<T extends UpgradeableChartConfig>(
  config: T
): T & UpgradedFields {
  if (
    (config as { version?: unknown }).version === 2 &&
    (config as { query?: unknown }).query !== undefined &&
    (config as { viz?: unknown }).viz !== undefined
  ) {
    return config as T & UpgradedFields;
  }
  const chartType = ChartTypeV2Schema.safeParse(
    typeof config.chartType === 'string' ? config.chartType : ''
  );
  const viz: VizSpec = {
    type: chartType.success ? chartType.data : 'bar',
    mapping: {
      ...(typeof config.xAxis === 'string' && config.xAxis ? { x: config.xAxis } : {}),
      ...(config.yAxis !== undefined ? { y: config.yAxis as string | string[] } : {})
    },
    options: {}
  };
  const rawMetric =
    config.sourceMetric !== undefined && config.sourceMetric !== null
      ? (config.sourceMetric as LegacySourceMetric)
      : undefined;
  const metricIds = Array.isArray(rawMetric?.metricIds)
    ? (rawMetric.metricIds as unknown[]).filter((m): m is string => typeof m === 'string')
    : typeof rawMetric?.metricId === 'string' && rawMetric.metricId
      ? [rawMetric.metricId]
      : [];
  const rawOrderBy = (rawMetric as { orderBy?: unknown } | undefined)?.orderBy;
  const orderBy = Array.isArray(rawOrderBy)
    ? rawOrderBy
        .filter(
          (o): o is { field: string; direction: 'asc' | 'desc' } =>
            !!o &&
            typeof o === 'object' &&
            typeof (o as { field?: unknown }).field === 'string' &&
            ((o as { direction?: unknown }).direction === 'asc' ||
              (o as { direction?: unknown }).direction === 'desc')
        )
        .map((o) => ({ field: o.field, direction: o.direction }))
    : [];
  const timeGrain = rawMetric?.timeGrain;
  const query: QuerySpec | undefined =
    metricIds.length > 0
      ? {
          kind: 'metric',
          metrics: metricIds,
          groupBy: Array.isArray(rawMetric?.groupBy)
            ? (rawMetric.groupBy as unknown[]).filter((g): g is string => typeof g === 'string')
            : [],
          filters: Array.isArray(rawMetric?.filters)
            ? (rawMetric.filters as unknown as QueryFilter[])
            : [],
          orderBy,
          ...(typeof timeGrain === 'string' && timeGrain
            ? { timeGrain: timeGrain as 'day' | 'week' | 'month' | 'quarter' | 'year' }
            : {}),
          ...(typeof (rawMetric as { limit?: unknown })?.limit === 'number'
            ? { limit: (rawMetric as { limit: number }).limit }
            : {})
        }
      : typeof config.sourceSql === 'string' && config.sourceSql
        ? { kind: 'sql', sql: config.sourceSql }
        : undefined;
  return {
    ...config,
    version: 2,
    ...(query !== undefined ? { query } : {}),
    viz
  };
}
