'use client';

// Model favorites + recents for the composer model picker, mirroring
// opencode's provider-dialog groupings. Both lists persist in localStorage
// (no gateway dependency — model ids are stable catalog keys), unknown ids
// are ignored so a changed catalog never renders ghost rows.

import * as React from 'react';

const FAVORITES_KEY = 'chainlake:agent-model-favorites';
const RECENTS_KEY = 'chainlake:agent-model-recents';

/** Max recent models shown. Matches the thread-list "recent" scale. */
export const MAX_RECENTS = 5;

function parseIds(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is string => typeof entry === 'string');
  } catch {
    return [];
  }
}

/** Toggle an id in the list (pure — unit-tested without storage). */
export function toggleId(list: string[], id: string): string[] {
  return list.includes(id) ? list.filter((entry) => entry !== id) : [...list, id];
}

/** Move an id to the front, deduped and capped (pure — unit-tested). */
export function touchRecentId(list: string[], id: string, max: number = MAX_RECENTS): string[] {
  return [id, ...list.filter((entry) => entry !== id)].slice(0, max);
}

function readList(key: string): string[] {
  try {
    return parseIds(window.localStorage.getItem(key));
  } catch {
    return [];
  }
}

function writeList(key: string, list: string[]) {
  try {
    window.localStorage.setItem(key, JSON.stringify(list));
  } catch {
    // Storage unavailable (private mode): keep it in memory only.
  }
}

export function useModelFavorites() {
  const [favorites, setFavorites] = React.useState<string[]>(() => readList(FAVORITES_KEY));
  const [recents, setRecents] = React.useState<string[]>(() => readList(RECENTS_KEY));

  const toggleFavorite = React.useCallback((id: string) => {
    setFavorites((current) => {
      const next = toggleId(current, id);
      writeList(FAVORITES_KEY, next);
      return next;
    });
  }, []);

  const touchRecent = React.useCallback((id: string) => {
    setRecents((current) => {
      const next = touchRecentId(current, id);
      writeList(RECENTS_KEY, next);
      return next;
    });
  }, []);

  return {
    favorites,
    recents,
    toggleFavorite,
    touchRecent,
    isFavorite: React.useCallback((id: string) => favorites.includes(id), [favorites])
  };
}
