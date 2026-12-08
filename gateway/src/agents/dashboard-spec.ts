/**
 * Unified Chart/Dashboard Spec v2 (CANONICAL — gateway is the source of truth).
 *
 * QuerySpec  = "how to fetch"  (metric query compiled by buildMetricSql, or raw SQL fallback).
 * VizSpec    = "how to render" (ECharts; the console's chart-registry compiles it).
 * DashboardSpecV2 = layout + cards + filters. Cards never inline query RESULTS
 * (except the deprecated `snapshot` escape hatch for legacy imports); the
 * console renders v2 by executing each card's QuerySpec.
 *
 * The console keeps a verbatim mirror at
 * `src/features/ai-agent/dashboard/spec-v2.ts`. A consistency test compares
 * both schemas structurally — change one side without the other and it fails.
 * Canonical location decision: gateway owns enforcement (server-side validation
 * is the only authority), console mirrors for rendering/editing.
 */

import { z } from 'zod';

// ---------------------------------------------------------------------------
// QuerySpec
// ---------------------------------------------------------------------------

export const TimeGrainSchema = z.enum(['day', 'week', 'month', 'quarter', 'year']);
export type TimeGrain = z.infer<typeof TimeGrainSchema>;

export const QueryFilterOpSchema = z.enum([
  '=',
  '!=',
  '>',
  '<',
  '>=',
  '<=',
  'in',
  'like',
  'not_like',
  'is_null',
  'is_not_null'
]);
export type QueryFilterOp = z.infer<typeof QueryFilterOpSchema>;

export const QueryFilterSchema = z.object({
  dimension: z.string().min(1, 'filter.dimension is required'),
  op: QueryFilterOpSchema,
  value: z.unknown().optional(),
  castAs: z.literal('datetime64_3').optional()
});
export type QueryFilter = z.infer<typeof QueryFilterSchema>;

export const OrderBySchema = z.object({
  // A group-by dimension name, or a metric alias (`metric_value` for a single
  // metric, `metric_value_0..N` for multi-metric queries).
  field: z.string().min(1, 'orderBy.field is required'),
  direction: z.enum(['asc', 'desc'])
});
export type OrderBy = z.infer<typeof OrderBySchema>;

const MetricQuerySpecSchema = z.object({
  kind: z.literal('metric'),
  // Optional: when absent the executor resolves the model from the metrics
  // (all metrics must belong to the same model either way).
  modelId: z.string().min(1).optional(),
  metrics: z.array(z.string().min(1)).min(1, 'at least one metric is required'),
  groupBy: z.array(z.string().min(1)).default([]),
  timeGrain: TimeGrainSchema.optional(),
  filters: z.array(QueryFilterSchema).default([]),
  orderBy: z.array(OrderBySchema).default([]),
  // Row cap applied by the engine. Wrappers may impose a lower cap.
  limit: z.number().int().positive().max(10000).optional()
});

const SqlQuerySpecSchema = z.object({
  kind: z.literal('sql'),
  sql: z.string().min(1, 'sql text is required'),
  columns: z
    .array(z.object({ name: z.string().min(1), type: z.string().optional() }))
    .optional()
});

export const QuerySpecSchema = z.discriminatedUnion('kind', [MetricQuerySpecSchema, SqlQuerySpecSchema]);
export type QuerySpec = z.infer<typeof QuerySpecSchema>;
export type MetricQuerySpec = z.infer<typeof MetricQuerySpecSchema>;

// ---------------------------------------------------------------------------
// VizSpec (ECharts only — no new chart types in this task)
// ---------------------------------------------------------------------------

export const ChartTypeV2Schema = z.enum([
  'bar',
  'horizontal_bar',
  'stacked_bar',
  'line',
  'area',
  'stacked_area',
  'pie',
  'donut',
  'scatter',
  // Tabular card. Rendered as an HTML table, not ECharts, but it is a
  // first-class card type so converted DSL table sections have a home.
  'table'
]);
export type ChartTypeV2 = z.infer<typeof ChartTypeV2Schema>;

export const VizMappingSchema = z.object({
  x: z.string().optional(),
  y: z.union([z.string(), z.array(z.string())]).optional(),
  series: z.string().optional()
});
export type VizMapping = z.infer<typeof VizMappingSchema>;

export const VizSpecSchema = z.object({
  type: ChartTypeV2Schema,
  // Field roles. The renderer falls back positionally (first column → x,
  // rest → y) when a role is empty, mirroring the legacy positional mapping.
  mapping: VizMappingSchema.default({}),
  // Per-type validated by the console's chart-registry optionSchema (used by
  // the Batch 3 builder form); the gateway treats options as opaque.
  options: z.record(z.string(), z.unknown()).default({})
});
export type VizSpec = z.infer<typeof VizSpecSchema>;

// ---------------------------------------------------------------------------
// DashboardSpec v2
// ---------------------------------------------------------------------------

const ChartRefSchema = z.object({ chartId: z.string().min(1) });

const QuerySnapshotSchema = z.object({
  columns: z.array(z.object({ name: z.string().min(1), type: z.string().optional() })),
  rows: z.array(z.record(z.string(), z.unknown())),
  refreshedAt: z.string().optional()
});

/**
 * Legacy-import escape hatch ONLY: frozen rows for a chart that has no
 * executable query (converted legacy sections). Never written for new cards —
 * v2 renders by executing `query`. The console shows a stale-data affordance
 * for snapshot-only cards.
 */
const ChartInlineSchema = z.object({
  query: QuerySpecSchema.optional(),
  viz: VizSpecSchema,
  snapshot: QuerySnapshotSchema.optional()
});

const ChartCardSchema = z.object({
  kind: z.literal('chart'),
  ref: ChartRefSchema.optional(),
  inline: ChartInlineSchema.optional()
});

const TextCardSchema = z.object({
  kind: z.literal('text'),
  markdown: z.string()
});

const StatCardSchema = z.object({
  kind: z.literal('stat'),
  label: z.string().optional(),
  query: QuerySpecSchema.optional(),
  value: z.string().optional(),
  delta: z.string().optional()
});

const DashboardCardBaseSchema = z.object({
  id: z.string().min(1, 'card.id is required'),
  tabId: z.string().min(1).optional(),
  title: z.string().optional(),
  /**
   * Explicit per-card filter binding overrides (Batch 2). By default a
   * chart card auto-adopts every spec filter whose target dimension its
   * model uses; `ignore` unbinds listed filters, `force` binds listed
   * filters even when the auto rule says no (the dimension must still
   * exist on the card's model, and date_range still needs a time column).
   */
  filterOverrides: z
    .object({
      ignore: z.array(z.string().min(1)).default([]),
      force: z.array(z.string().min(1)).default([])
    })
    .optional()
});

export const DashboardCardSchema = z.union([ChartCardSchema, TextCardSchema, StatCardSchema]).and(
  DashboardCardBaseSchema
);
export type DashboardCard = z.infer<typeof DashboardCardSchema>;

export const DashboardFilterTypeSchema = z.enum(['date_range', 'dimension_filter', 'text']);
export type DashboardFilterType = z.infer<typeof DashboardFilterTypeSchema>;

export const DashboardFilterSchema = z.object({
  id: z.string().min(1, 'filter.id is required'),
  name: z.string().min(1, 'filter.name is required'),
  type: DashboardFilterTypeSchema,
  // A filter binds to a model DIMENSION. Cards whose QuerySpec model uses
  // that dimension adopt the filter automatically (explicit per-card
  // overrides live on, see Batch 2).
  target: z.object({
    modelId: z.string().min(1).optional(),
    dimension: z.string().min(1, 'filter.target.dimension is required')
  }),
  default: z.unknown().optional(),
  multi: z.boolean().default(false)
});
export type DashboardFilter = z.infer<typeof DashboardFilterSchema>;

export const DashboardTabSchema = z.object({
  id: z.string().min(1, 'tab.id is required'),
  label: z.string().min(1, 'tab.label is required')
});
export type DashboardTab = z.infer<typeof DashboardTabSchema>;

export const DashboardLayoutItemSchema = z.object({
  cardId: z.string().min(1),
  x: z.number().int().min(0),
  y: z.number().int().min(0),
  w: z.number().int().min(1),
  h: z.number().int().min(1),
  minW: z.number().int().min(1).optional(),
  minH: z.number().int().min(1).optional()
});
export type DashboardLayoutItem = z.infer<typeof DashboardLayoutItemSchema>;

export const DashboardSpecV2Schema = z
  .object({
    version: z.literal(2),
    title: z.string().min(1, 'dashboard title is required'),
    description: z.string().optional(),
    tabs: z.array(DashboardTabSchema).default([]),
    // Empty is a legal intermediate state (e.g. the editor removed the last
    // card); rendering treats it as the empty state, not an error.
    cards: z.array(DashboardCardSchema).default([]),
    layout: z.array(DashboardLayoutItemSchema).default([]),
    filters: z.array(DashboardFilterSchema).default([])
  })
  .superRefine((spec, ctx) => {
    const cardIds = new Set(spec.cards.map((c) => c.id));
    for (const item of spec.layout) {
      if (!cardIds.has(item.cardId)) {
        ctx.addIssue({
          code: 'custom',
          message: `layout references unknown card "${item.cardId}"`,
          path: ['layout']
        });
      }
    }
    const tabIds = new Set(spec.tabs.map((t) => t.id));
    for (const card of spec.cards) {
      if (card.tabId !== undefined && !tabIds.has(card.tabId)) {
        ctx.addIssue({
          code: 'custom',
          message: `card "${card.id}" references unknown tab "${card.tabId}"`,
          path: ['cards']
        });
      }
      if (card.kind === 'chart') {
        const hasRef = card.ref !== undefined;
        const hasInline = card.inline !== undefined;
        if (hasRef === hasInline) {
          ctx.addIssue({
            code: 'custom',
            message: `chart card "${card.id}" needs exactly one of ref/inline`,
            path: ['cards']
          });
        }
      }
    }
    const ids = spec.cards.map((c) => c.id);
    if (new Set(ids).size !== ids.length) {
      ctx.addIssue({ code: 'custom', message: 'card ids must be unique', path: ['cards'] });
    }
  });
export type DashboardSpecV2 = z.infer<typeof DashboardSpecV2Schema>;
