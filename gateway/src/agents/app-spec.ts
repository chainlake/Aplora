/**
 * Unified App Spec (CANONICAL — gateway is the source of truth).
 *
 * A single output artifact for every visual result of a chat turn. The
 * legacy `chart` and `dashboard` dialogue outputs are both expressible as
 * Apps:
 *   - kind 'chart'     = one card (single ECharts visualization + snapshot).
 *   - kind 'dashboard' = multi-card layout (embeds a DashboardSpecV2 as
 *                        `layout`; cards keep their own query bindings).
 *   - kind 'custom'    = freeform single-file HTML/JS rendered in a
 *                        sandboxed iframe (no same-origin, no secrets).
 *
 * `source` is the complete renderable HTML document (inline styles/scripts;
 * no external fetches at render time). `data.snapshot` carries the frozen
 * rows the App was built from (so history re-renders without re-executing);
 * `data.queries` carries the replayable bindings (metric/sql refs) used by
 * refresh. This mirrors the charts.ts "snapshot + replayable definition"
 * dual-store design.
 *
 * The console keeps a verbatim mirror at
 * `src/features/ai-agent/app/spec.ts`. A consistency test compares both
 * schemas structurally — change one side without the other and it fails.
 * Canonical location decision: gateway owns enforcement (server-side
 * validation is the only authority), console mirrors for rendering/editing.
 */

import { z } from 'zod';

// ---------------------------------------------------------------------------
// Data bindings
// ---------------------------------------------------------------------------

export const AppSnapshotColumnSchema = z.object({
  name: z.string().min(1),
  type: z.string().min(1)
});
export type AppSnapshotColumn = z.infer<typeof AppSnapshotColumnSchema>;

export const AppSnapshotSchema = z.object({
  columns: z.array(AppSnapshotColumnSchema).max(100),
  rows: z.array(z.record(z.string(), z.unknown())).max(1000),
  sourceSql: z.string().max(100_000).optional()
});
export type AppSnapshot = z.infer<typeof AppSnapshotSchema>;

/** Replayable query binding (metric or raw SQL). Kept loose: the gateway
 *  resolves these against visible models/connections at refresh time. */
export const AppQueryRefSchema = z.object({
  kind: z.enum(['metric', 'sql']),
  metricId: z.string().min(1).optional(),
  sql: z.string().max(100_000).optional(),
  groupBy: z.array(z.string()).max(20).optional(),
  filters: z.array(z.record(z.string(), z.unknown())).max(50).optional()
});
export type AppQueryRef = z.infer<typeof AppQueryRefSchema>;

export const AppDataSchema = z.object({
  snapshot: AppSnapshotSchema.optional(),
  queries: z.array(AppQueryRefSchema).max(20).optional()
});
export type AppData = z.infer<typeof AppDataSchema>;

// ---------------------------------------------------------------------------
// AppSpec
// ---------------------------------------------------------------------------

export const AppKindSchema = z.enum(['chart', 'dashboard', 'custom']);
export type AppKind = z.infer<typeof AppKindSchema>;

export const AppSpecSchema = z
  .object({
    kind: AppKindSchema,
    title: z.string().min(1).max(200),
    /** Complete single-file HTML document (inline everything). */
    source: z.string().min(1).max(500_000),
    data: AppDataSchema.optional(),
    /** kind 'dashboard' embeds the v2 layout; validated by the dashboard
     *  schema on the console, passed through opaquely here. */
    layout: z.unknown().optional()
  })
  .superRefine((spec, ctx) => {
    if (spec.kind === 'chart' && !spec.data?.snapshot) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "kind 'chart' requires data.snapshot (frozen rows to render).",
        path: ['data', 'snapshot']
      });
    }
    if (spec.kind === 'dashboard' && spec.layout === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "kind 'dashboard' requires layout (embedded DashboardSpecV2).",
        path: ['layout']
      });
    }
  });
export type AppSpec = z.infer<typeof AppSpecSchema>;

/** Parse + validate an unknown value as AppSpec. Returns the parsed spec or
 *  throws with a 400-friendly message. */
export function parseAppSpec(raw: unknown): AppSpec {
  const parsed = AppSpecSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid app spec: ${parsed.error.message}`);
  }
  return parsed.data;
}
