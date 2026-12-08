import { z } from 'zod';

/**
 * Dashboard DSL v1 — Agent `render_dashboard` 工具内联生成、
 * `DashboardRenderer`（右侧面板）与 `DashboardSummaryCard`（消息流）
 * 直接渲染的看板描述语言。
 *
 * 与 gateway `src/agents/dashboard-dsl.ts` 保持字段一致（双仓各持
 * 一份，避免 console 引入后端依赖）。改字段时两边同步改。
 *
 * 只存 DSL JSON，不存渲染状态。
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

const ChartSectionSchema = z.object({
  type: z.literal('chart'),
  title: z.string(),
  subtitle: z.string().optional(),
  chart_type: z.enum(['bar', 'line', 'area', 'pie', 'scatter']),
  query_id: z.string().optional(),
  // 与 gateway dashboard-dsl.ts 同步：服务端执行 query 失败时置 error，
  // data 为空 series。旧版本没有该键，optional 保证向后兼容。
  error: z.string().optional(),
  data: z.object({
    categories: z.array(z.string()).optional(),
    series: z.array(ChartSeriesSchema)
  }),
  axis: z
    .object({
      x_label: z.string().optional(),
      y_label: z.string().optional(),
      y_format: z.enum(['number', 'currency', 'percent']).optional().default('number')
    })
    .optional()
});

const TableSectionSchema = z.object({
  type: z.literal('table'),
  title: z.string(),
  query_id: z.string().optional(),
  columns: z.array(
    z.object({
      key: z.string(),
      label: z.string(),
      align: z.enum(['left', 'right', 'center']).optional().default('left'),
      format: z.enum(['number', 'currency', 'percent', 'string']).optional().default('string')
    })
  ),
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

// 横向并排：一列可含多个 section，通常 2 列（两图并排）或 3 列。
// row 内只允许叶子 section，不允许嵌套 row（类型层面直接排除）。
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

export const SectionSchema = z.discriminatedUnion('type', [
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
export type DashboardSection = z.infer<typeof SectionSchema>;
export type ChartSection = z.infer<typeof ChartSectionSchema>;
export type TableSection = z.infer<typeof TableSectionSchema>;
export type RowSection = z.infer<typeof RowSectionSchema>;
