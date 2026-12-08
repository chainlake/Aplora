'use client';

import { create } from 'zustand';
import type { SidebarMode } from '@/components/layout/app-sidebar';

export type TreeSidebarState = 'expanded' | 'collapsed';

/**
 * Pages that own a Tier2 tree sidebar. `'home'` has no Tier2 and is excluded,
 * so this is exactly `SidebarMode` minus `'home'`.
 */
/**
 * Pages that own a Tier2 tree sidebar. `'home'` has no Tier2 and is
 * excluded; `'org'` used to have one (a flat Projects/Team/... list) but
 * that moved into the Primary Rail itself (see primary-rail.tsx) so the
 * whole thing reads as ONE nav column instead of two stacked ones —
 * Org Home has no second-level content tree the way a project page's
 * Tier2 does, so there was nothing for a second column to actually hold.
 * This is exactly `SidebarMode` minus `'home'` and `'org'`.
 */
export type PageKey = Exclude<SidebarMode, 'home' | 'org'>;

const DEFAULT_WIDTH = 270;

const DEFAULT_STATES: Record<PageKey, TreeSidebarState> = {
  chat: 'expanded',
  dashboards: 'expanded',
  models: 'expanded'
};

const DEFAULT_WIDTHS: Record<PageKey, number> = {
  chat: DEFAULT_WIDTH,
  dashboards: DEFAULT_WIDTH,
  models: DEFAULT_WIDTH
};

export function treeSidebarStateKey(pageKey: PageKey) {
  return `chainlake.tree-sidebar-state.${pageKey}`;
}

export function treeSidebarWidthKey(pageKey: PageKey) {
  return `chainlake.tree-sidebar-width.${pageKey}`;
}

function loadState(pageKey: PageKey): TreeSidebarState {
  try {
    const stored = window.localStorage.getItem(treeSidebarStateKey(pageKey));
    if (stored === 'collapsed') return 'collapsed';
    return 'expanded';
  } catch {
    return 'expanded';
  }
}

function loadWidth(pageKey: PageKey): number {
  try {
    const stored = Number(window.localStorage.getItem(treeSidebarWidthKey(pageKey)));
    return Number.isFinite(stored) ? stored : DEFAULT_WIDTH;
  } catch {
    return DEFAULT_WIDTH;
  }
}

function persistState(pageKey: PageKey, state: TreeSidebarState) {
  try {
    window.localStorage.setItem(treeSidebarStateKey(pageKey), state);
  } catch {
    /* storage unavailable */
  }
}

function persistWidth(pageKey: PageKey, width: number) {
  try {
    window.localStorage.setItem(treeSidebarWidthKey(pageKey), String(width));
  } catch {
    /* storage unavailable */
  }
}

function initialStates(): Record<PageKey, TreeSidebarState> {
  return {
    chat: loadState('chat'),
    dashboards: loadState('dashboards'),
    models: loadState('models')
  };
}

function initialWidths(): Record<PageKey, number> {
  return {
    chat: loadWidth('chat'),
    dashboards: loadWidth('dashboards'),
    models: loadWidth('models')
  };
}

interface TreeSidebarStore {
  state: Record<PageKey, TreeSidebarState>;
  width: Record<PageKey, number>;
  /** Transient flag: the last collapse was auto-triggered (viewport too
   *  narrow for a push panel), not a user click. Not persisted, not per-page. */
  isAutoCollapsed: boolean;
  setState: (pageKey: PageKey, next: TreeSidebarState) => void;
  setWidth: (pageKey: PageKey, width: number) => void;
  collapse: (pageKey: PageKey) => void;
  expand: (pageKey: PageKey) => void;
  toggle: (pageKey: PageKey) => void;
  setAutoCollapsed: (v: boolean) => void;
}

export const useTreeSidebarStore = create<TreeSidebarStore>((set, get) => ({
  state: typeof window !== 'undefined' ? initialStates() : DEFAULT_STATES,
  width: typeof window !== 'undefined' ? initialWidths() : DEFAULT_WIDTHS,
  isAutoCollapsed: false,

  setState: (pageKey, next) => {
    persistState(pageKey, next);
    set((s) => ({ state: { ...s.state, [pageKey]: next } }));
  },

  setWidth: (pageKey, width) => {
    persistWidth(pageKey, width);
    set((s) => ({ width: { ...s.width, [pageKey]: width } }));
  },

  collapse: (pageKey) => {
    persistState(pageKey, 'collapsed');
    set((s) => ({ state: { ...s.state, [pageKey]: 'collapsed' } }));
  },

  expand: (pageKey) => {
    persistState(pageKey, 'expanded');
    set((s) => ({ state: { ...s.state, [pageKey]: 'expanded' }, isAutoCollapsed: false }));
  },

  toggle: (pageKey) => {
    const next = get().state[pageKey] === 'expanded' ? 'collapsed' : 'expanded';
    persistState(pageKey, next);
    set((s) => ({ state: { ...s.state, [pageKey]: next }, isAutoCollapsed: false }));
  },

  setAutoCollapsed: (v) => set({ isAutoCollapsed: v })
}));
