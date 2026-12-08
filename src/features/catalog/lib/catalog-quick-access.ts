'use client';

import * as React from 'react';

/**
 * Quick access: favorites (star) + recently viewed assets.
 * Browser-local per workspace (same pattern as the SQL editor's
 * pinned/recent items and the agent's history collapse): no backend
 * concept exists for collections, so this never pretends to be server
 * state — it is a personal shortcut list only.
 */

export interface QuickAccessEntry {
  kind: string;
  id: string;
  label: string;
  detail: string;
  href: string;
  viewedAt: string;
}

const FAVORITES_KEY = (workspaceId: string) => `chainlake.catalog.favorites.${workspaceId}`;
const RECENT_KEY = (workspaceId: string) => `chainlake.catalog.recent.${workspaceId}`;

const MAX_RECENT = 20;

function readList(key: string): QuickAccessEntry[] {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is QuickAccessEntry =>
        !!entry && typeof entry === 'object' && typeof (entry as { id?: unknown }).id === 'string'
    );
  } catch {
    return [];
  }
}

function writeList(key: string, entries: QuickAccessEntry[]): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(entries.slice(0, 100)));
  } catch {
    /* storage unavailable — quick access degrades to absent */
  }
}

export function useCatalogQuickAccess(workspaceId: string) {
  const [favorites, setFavorites] = React.useState<QuickAccessEntry[]>([]);
  const [recent, setRecent] = React.useState<QuickAccessEntry[]>([]);

  React.useEffect(() => {
    if (!workspaceId) return;
    setFavorites(readList(FAVORITES_KEY(workspaceId)));
    setRecent(readList(RECENT_KEY(workspaceId)));
  }, [workspaceId]);

  const isFavorite = React.useCallback(
    (id: string) => favorites.some((entry) => entry.id === id),
    [favorites]
  );

  const toggleFavorite = React.useCallback(
    (entry: Omit<QuickAccessEntry, 'viewedAt'>) => {
      setFavorites((prev) => {
        const next = prev.some((item) => item.id === entry.id)
          ? prev.filter((item) => item.id !== entry.id)
          : [...prev, { ...entry, viewedAt: new Date().toISOString() }];
        writeList(FAVORITES_KEY(workspaceId), next);
        return next;
      });
    },
    [workspaceId]
  );

  const recordRecent = React.useCallback(
    (entry: Omit<QuickAccessEntry, 'viewedAt'>) => {
      setRecent((prev) => {
        const next = [
          { ...entry, viewedAt: new Date().toISOString() },
          ...prev.filter((item) => item.id !== entry.id)
        ].slice(0, MAX_RECENT);
        writeList(RECENT_KEY(workspaceId), next);
        return next;
      });
    },
    [workspaceId]
  );

  return { favorites, recent, isFavorite, toggleFavorite, recordRecent };
}
