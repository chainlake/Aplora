/**
 * Unified App Spec (console mirror — gateway is the source of truth).
 *
 * Verbatim mirror of `gateway/src/agents/app-spec.ts`. A consistency test
 * compares both schemas structurally — change one side without the other
 * and it fails. Canonical location decision: gateway owns enforcement
 * (server-side validation is the only authority), console mirrors for
 * rendering/editing.
 */

import { z } from 'zod';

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

export const AppKindSchema = z.enum(['chart', 'dashboard', 'custom']);
export type AppKind = z.infer<typeof AppKindSchema>;

export const AppSpecSchema = z
  .object({
    kind: AppKindSchema,
    title: z.string().min(1).max(200),
    source: z.string().min(1).max(500_000),
    data: AppDataSchema.optional(),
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

export function parseAppSpec(raw: unknown): AppSpec {
  const parsed = AppSpecSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid app spec: ${parsed.error.message}`);
  }
  return parsed.data;
}
