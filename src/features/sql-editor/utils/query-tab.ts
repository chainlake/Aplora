/**
 * Pure planner for sidebar-initiated query tabs (the single creation path
 * behind menu New query / preview / saved-open-by-SQL flows).
 *
 * Rule: when the active tab is a blank, unsaved query tab, fill it in
 * place (title, SQL, connection); otherwise mint a new tab. A tab counts
 * as blank when it is a query tab with empty/whitespace SQL, no saved
 * query id and no result columns yet. Anything else (table_info, home,
 * error/result-bearing, saved) forces creation — browsing never destroys
 * user content.
 */

export interface QueryTabLike {
  id: string;
  kind: string;
  title: string;
  query?: string;
  savedQueryId?: string | null;
  connectionId?: string | null;
  result?: { columns?: unknown[] } | null;
}

export interface PlannedQueryTab {
  action: 'reuse' | 'create';
  title: string;
  query: string;
  connectionId: string | null;
}

export function isBlankQueryTab(tab: QueryTabLike | undefined): boolean {
  if (!tab || tab.kind !== 'query') return false;
  if ((tab.query ?? '').trim() !== '') return false;
  if (tab.savedQueryId != null) return false;
  if ((tab.result?.columns?.length ?? 0) > 0) return false;
  return true;
}

/** First free title: `base`, `base (2)`, `base (3)`, … (case-insensitive). */
export function uniqueTabTitle(tabs: Array<{ title: string }>, base: string): string {
  const taken = new Set(tabs.map((tab) => tab.title.toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;
  let index = 2;
  while (taken.has(`${base} (${index})`.toLowerCase())) index += 1;
  return `${base} (${index})`;
}

export function planQueryTab(
  tabs: QueryTabLike[],
  activeTabId: string | null,
  input: { title: string; query: string; connectionId?: string | null }
): PlannedQueryTab {
  const active = tabs.find((tab) => tab.id === activeTabId);
  const title = uniqueTabTitle(
    isBlankQueryTab(active) ? tabs.filter((tab) => tab.id !== active!.id) : tabs,
    input.title
  );
  if (isBlankQueryTab(active)) {
    return { action: 'reuse', title, query: input.query, connectionId: input.connectionId ?? null };
  }
  return { action: 'create', title, query: input.query, connectionId: input.connectionId ?? null };
}
