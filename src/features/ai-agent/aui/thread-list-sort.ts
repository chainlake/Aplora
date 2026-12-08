/**
 * Pure thread-list ordering helpers, deliberately dependency-free (relative
 * imports only) so the node unit suite can cover them — same pattern as
 * utils/official-seeds. Batch-3 item 1: malformed entries are dropped
 * fail-closed here, the single choke point feeding both the runtime
 * adapter list and the rendered rows.
 */
import type { AgentThreadRecord } from '../utils/api';

function groupRankOf(thread: AgentThreadRecord, today: Date): number {
  const date = new Date(thread.updatedAt);
  const dateOnly = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const diffDays = Math.floor((today.getTime() - dateOnly.getTime()) / 86400000);
  if (diffDays <= 0) return 0;
  if (diffDays === 1) return 1;
  if (diffDays <= 7) return 2;
  if (diffDays <= 30) return 3;
  return 4;
}

function isListableThread(value: unknown): value is AgentThreadRecord {
  return (
    !!value &&
    typeof value === 'object' &&
    typeof (value as { id?: unknown }).id === 'string' &&
    typeof (value as { updatedAt?: unknown }).updatedAt === 'string'
  );
}

/**
 * Display order for the runtime list AND the rendered rows (both must agree
 * because `Items` iterates in runtime order): pinned threads first as their
 * own section, then time groups by recency. Same grouping as the v1 agent
 * sidebar, with the pinned section on top like the official picker.
 */
export function sortThreadsForList(threads: readonly unknown[]): AgentThreadRecord[] {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return [...threads]
    .filter(isListableThread)
    .toSorted(
      (a, b) =>
        Number(b.pinned === true) - Number(a.pinned === true) ||
        groupRankOf(a, today) - groupRankOf(b, today) ||
        new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
    );
}
