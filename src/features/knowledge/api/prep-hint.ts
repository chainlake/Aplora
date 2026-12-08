export type PrepHint = 'unreadable' | 'empty';

/** Minimal list-level shape the hint needs (a `KnowledgeFile` satisfies it). */
export interface PrepHintInput {
  kind: string;
  status: string;
  sheets: ReadonlyArray<{ name: string; table: string | null }>;
  rowCount: number;
  isEphemeral: boolean;
}

/**
 * Which Knowledge table uploads genuinely need a Data Prep pass, computed
 * from list-level metadata only (no extra fetch, no API change).
 *
 * - `unreadable`: kind=table but no sheets — the parse produced nothing
 *   queryable (`schema_json` null at rest; failed or ready alike).
 * - `empty`: sheets exist but the summed row count is zero.
 * - `null`: nothing to flag — healthy tables, non-table kinds, and
 *   in-flight (`processing`) or composer (`ephemeral`) rows, which are
 *   filtered or transient by design.
 *
 * Column-level dirt (generic headers, multi-header rows, merged cells)
 * cannot be seen here — `KnowledgeFileSummary.sheets` carries only
 * `{name, table}`. That detection belongs to a follow-up once the parse
 * contract emits per-sheet warnings; this helper is its single decision
 * point.
 */
export function needsPrepHint(file: PrepHintInput): PrepHint | null {
  if (file.kind !== 'table') return null;
  if (file.isEphemeral) return null;
  if (file.status !== 'ready' && file.status !== 'failed') return null;
  // A failed row is unusable even if a stale sheet entry lingers.
  if (file.status === 'failed' || file.sheets.length === 0) return 'unreadable';
  if (file.rowCount === 0) return 'empty';
  return null;
}
