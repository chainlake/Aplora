'use client';

import { create } from 'zustand';

/**
 * Global Primary Rail collapse state — entirely separate from the per-page
 * Tier2 tree state in `tree-sidebar-store.ts`. The rail has exactly ONE
 * persisted state (expanded / collapsed) that applies across every page.
 * Collapsed mode is a fixed-width icon rail with instant tooltips — there is
 * no hover-to-expand behavior, so nothing here is transient.
 */

export type PrimaryNavState = 'expanded' | 'collapsed';

export const PRIMARY_NAV_STORAGE_KEY = 'chainlake.primary-nav-state';

/** Collapsed rail width — 3rem (48px). The fixed icon slot (`size-9` = 36px)
 *  is centered inside it via `mx-1.5` (6px) margins on both nav items and
 *  the toggle button, so 6 + 36 + 6 = 48px exactly — no clipping/overflow
 *  at this width. */
export const PRIMARY_RAIL_COLLAPSED_WIDTH = 48;

/**
 * Expanded rail width (icon + label rows). 200px total = 12px gutter +
 * 176px row + 12px gutter, so the longest label ("Dashboards") fits
 * comfortably next to its icon with room to spare.
 */
export const PRIMARY_RAIL_EXPANDED_WIDTH = 200;

const DEFAULT_STATE: PrimaryNavState = 'collapsed';

function loadState(): PrimaryNavState {
  try {
    const stored = window.localStorage.getItem(PRIMARY_NAV_STORAGE_KEY);
    if (stored === 'expanded' || stored === 'collapsed') return stored;
    return DEFAULT_STATE;
  } catch {
    return DEFAULT_STATE;
  }
}

function persistState(state: PrimaryNavState) {
  try {
    window.localStorage.setItem(PRIMARY_NAV_STORAGE_KEY, state);
  } catch {
    /* storage unavailable */
  }
}

interface PrimaryNavStore {
  state: PrimaryNavState;
  setState: (next: PrimaryNavState) => void;
  collapse: () => void;
  expand: () => void;
  toggle: () => void;
}

export const usePrimaryNavStore = create<PrimaryNavStore>((set, get) => ({
  state: typeof window !== 'undefined' ? loadState() : DEFAULT_STATE,

  setState: (next) => {
    persistState(next);
    set({ state: next });
  },

  collapse: () => {
    persistState('collapsed');
    set({ state: 'collapsed' });
  },

  expand: () => {
    persistState('expanded');
    set({ state: 'expanded' });
  },

  toggle: () => {
    const next = get().state === 'expanded' ? 'collapsed' : 'expanded';
    persistState(next);
    set({ state: next });
  }
}));
