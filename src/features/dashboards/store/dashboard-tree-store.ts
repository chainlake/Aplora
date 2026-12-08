'use client';

// Dashboard folder tree UI state — parallel to `useExplorerStore` in
// `src/features/sql-editor/store/explorer-store.ts`.
//
// Two things to keep in mind when reading this file:
//
//   1. We deliberately do NOT extend `useExplorerStore` to add folder
//      expansion state. The Explorer store is a single, well-scoped piece
//      of feature-local UI state (pinned, recent, expanded). Mixing
//      dashboard tree state into it would couple two unrelated features
//      through a shared mutable store, and would break the per-feature
//      blast radius that motivated the original split.
//
//   2. The store only holds *display* state — which folders are
//      expanded. Folder rows themselves are fetched fresh from the
//      server on every project navigation. The store never re-hydrates
//      a folder from a previous project; on a project switch the
//      `expandedFolderIds` for the previous project become orphans but
//      that's harmless (they will never match a real id again and the
//      `isExpanded(folderId)` lookup returns false by default).

import { create } from 'zustand';

const STORAGE_KEY = 'chainlake.dashboard-tree.expanded';

function loadExpanded(): string[] {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (stored) {
      const parsed = JSON.parse(stored) as unknown;
      if (Array.isArray(parsed)) {
        return parsed.filter((item): item is string => typeof item === 'string');
      }
    }
  } catch {
    // localStorage may be unavailable (e.g. SSR / private browsing quirks);
    // fall through to the default empty list.
  }
  return [];
}

function persistExpanded(ids: string[]): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(ids));
  } catch {
    /* storage unavailable — silently drop */
  }
}

interface DashboardTreeStore {
  expandedFolderIds: string[];
  /**
   * Folder currently in inline-rename mode. Transient (never persisted):
   * a rename box that survives a page reload would be surprising. This
   * lives in the store rather than in component state because the node
   * that has to enter edit mode is rendered by a *different* component
   * than the "+ New folder" affordance that creates it.
   */
  editingFolderId: string | null;
  setEditingFolderId: (folderId: string | null) => void;
  toggleExpanded: (folderId: string) => void;
  setExpanded: (folderId: string, expanded: boolean) => void;
  expand: (folderId: string) => void;
  collapse: (folderId: string) => void;
  isExpanded: (folderId: string) => boolean;
  /** Drop every expanded-id record. Used when the user explicitly resets
   * the tree (e.g. via a "Collapse all" affordance) or when the project
   * changes. */
  clear: () => void;
}

export const useDashboardTreeStore = create<DashboardTreeStore>((set, get) => ({
  expandedFolderIds: typeof window !== 'undefined' ? loadExpanded() : [],
  editingFolderId: null,

  setEditingFolderId: (folderId) => set({ editingFolderId: folderId }),

  toggleExpanded: (folderId) =>
    set((state) => {
      const next = new Set(state.expandedFolderIds);
      if (next.has(folderId)) next.delete(folderId);
      else next.add(folderId);
      const ids = [...next];
      persistExpanded(ids);
      return { expandedFolderIds: ids };
    }),

  setExpanded: (folderId, expanded) =>
    set((state) => {
      const next = new Set(state.expandedFolderIds);
      if (expanded) next.add(folderId);
      else next.delete(folderId);
      const ids = [...next];
      persistExpanded(ids);
      return { expandedFolderIds: ids };
    }),

  expand: (folderId) => {
    const state = get();
    if (state.expandedFolderIds.includes(folderId)) return;
    const ids = [...state.expandedFolderIds, folderId];
    persistExpanded(ids);
    set({ expandedFolderIds: ids });
  },

  collapse: (folderId) => {
    const state = get();
    if (!state.expandedFolderIds.includes(folderId)) return;
    const ids = state.expandedFolderIds.filter((id) => id !== folderId);
    persistExpanded(ids);
    set({ expandedFolderIds: ids });
  },

  isExpanded: (folderId) => get().expandedFolderIds.includes(folderId),

  clear: () => {
    persistExpanded([]);
    set({ expandedFolderIds: [] });
  }
}));
