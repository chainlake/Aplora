import { z } from 'zod';

/**
 * Dashboard DSL v1 (gateway 侧复刻)。
 *
 * 与 console `src/features/ai-agent/dashboard/dsl.ts`
 * 保持字段一致。改字段时两边同步改。
 *
 * Phase 1 (unified render): chart sections accept an optional `query`
 * ({sql} or {metric}) executed server-side, plus an optional `error` when
 * that execution failed. `data` is optional when `query` is present — the
 * server embeds the executed rows before returning. Console versions that
 * predate these keys strip them on parse and render `data` as before.
 */

const StatCardSchema = z.object({
  label: z.string(),
  value: z.string(),
  delta: z.string().optional(),
  trend: z.enum(['up', 'down', 'neutral']).optional()
});

const ChartSeriesSchema = z.object({
  name: z.string(),
  data: z.array(z.number()),
  type: z.enum(['bar', 'line', 'area', 'scatter']).optional(),
  stack: z.string().optional(),
  color: z.string().optional()
});

const DashboardMetricFilterSchema = z.object({
  dimension: z.string(),
  op: z.enum(['=', '!=', '>', '<', '>=', '<=', 'in', 'like', 'not_like', 'is_null', 'is_not_null']),
  value: z.unknown().optional()
});

const ChartQuerySchema = z.union([
  z.object({ sql: z.string() }),
  z.object({
    metric: z.object({
      metricId: z.string(),
      groupBy: z.array(z.string()).optional(),
      filters: z.array(DashboardMetricFilterSchema).optional()
    })
  })
]);

const ChartSectionSchema = z.object({
  type: z.literal('chart'),
  title: z.string(),
  subtitle: z.string().optional(),
  chart_type: z.enum(['bar', 'line', 'area', 'pie', 'scatter']),
  query_id: z.string().optional(),
  // Server-executed data source (Phase 1 unified render). When present and
  // `data` carries no usable series, the gateway runs the query/metric,
  // embeds the rows into `data`, and sets `query_id`. Stripped from the
  // resolved DSL before it is returned.
  query: ChartQuerySchema.optional(),
  // Set by the gateway when a section `query` failed; `data` is then an
  // empty series so older consoles still render the card.
  error: z.string().optional(),
  data: z.object({
    categories: z.array(z.string()).optional(),
    series: z.array(ChartSeriesSchema)
  }).optional(),
  axis: z.object({
    x_label: z.string().optional(),
    y_label: z.string().optional(),
    y_format: z.enum(['number', 'currency', 'percent']).optional().default('number')
  }).optional()
});

const TableColumnSchema = z.object({
  key: z.string(),
  label: z.string(),
  align: z.enum(['left', 'right', 'center']).optional().default('left'),
  format: z.enum(['number', 'currency', 'percent', 'string']).optional().default('string')
});

const TableSectionSchema = z.object({
  type: z.literal('table'),
  title: z.string(),
  query_id: z.string().optional(),
  columns: z.array(TableColumnSchema),
  rows: z.array(z.record(z.string(), z.union([z.string(), z.number()])))
});

const StatCardsSectionSchema = z.object({
  type: z.literal('stat_cards'),
  cards: z.array(StatCardSchema)
});

const TextSectionSchema = z.object({
  type: z.literal('text'),
  content: z.string()
});

const RowSectionSchema = z.object({
  type: z.literal('row'),
  columns: z
    .array(
      z.array(
        z.discriminatedUnion('type', [
          StatCardsSectionSchema,
          ChartSectionSchema,
          TableSectionSchema,
          TextSectionSchema
        ])
      )
    )
    .min(2)
    .max(3)
});

const SectionSchema = z.discriminatedUnion('type', [
  StatCardsSectionSchema,
  ChartSectionSchema,
  TableSectionSchema,
  TextSectionSchema,
  RowSectionSchema
]);

const TabSchema = z.object({
  id: z.string(),
  label: z.string(),
  sections: z.array(SectionSchema)
});

export const DashboardDSLSchema = z.object({
  version: z.literal('1'),
  title: z.string(),
  description: z.string().optional(),
  period: z.string().optional(),
  tabs: z.array(TabSchema).optional(),
  sections: z.array(SectionSchema).optional(),
  footnote: z.string().optional()
});

export type DashboardDSL = z.infer<typeof DashboardDSLSchema>;
