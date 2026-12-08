'use client';

import { create } from 'zustand';

/**
 * "Active organization" is deliberately app-local state, not derived from
 * the OIDC token:
 *
 *   The session token is never re-signed client-side when switching orgs.
 *   Instead, the client picks an org from `useOrgList()` and stores it
 *   here; every gateway request sends it as `X-Org-Id`, and the gateway
 *   independently verifies (via the Zitadel Auth API) that the signed-in
 *   user actually belongs to that org before trusting it.
 *
 * This store ONLY holds the id. Anything the UI needs to render (org name,
 * role, plan) comes from `useOrgList()` / the gateway, looked up by this id
 * — this store is not a cache of org details, to avoid two sources of
 * truth going stale relative to each other.
 */

export const ACTIVE_ORG_STORAGE_KEY = 'chainlake.active-org-id';

function loadActiveOrgId(): string | null {
  try {
    return window.localStorage.getItem(ACTIVE_ORG_STORAGE_KEY);
  } catch {
    return null;
  }
}

/**
 * Whether this browser profile ever picked an org (persisted in
 * localStorage by a previous session). Captured once at module load —
 * before any component effect can auto-sync a guess into the store — so
 * fresh-device detection in RedirectToProjectPage can't lose a race with
 * useOrgList's own auto-select. Null here means "fresh device".
 */
const initialActiveOrgId: string | null = typeof window !== 'undefined' ? loadActiveOrgId() : null;

export const hadStoredActiveOrgAtBoot = initialActiveOrgId !== null;

function persistActiveOrgId(orgId: string | null) {
  try {
    if (orgId) window.localStorage.setItem(ACTIVE_ORG_STORAGE_KEY, orgId);
    else window.localStorage.removeItem(ACTIVE_ORG_STORAGE_KEY);
  } catch {
    /* storage unavailable */
  }
}

interface ActiveOrgStore {
  activeOrgId: string | null;
  /**
   * True when the current value came from an explicit user action in this
   * session (workspace switcher pick, post-create select, delete
   * fallback) rather than an automatic sync (URL param, landing
   * redirect, list auto-select). Lets the landing redirect honor a
   * just-made choice on fresh devices, where `hadStoredActiveOrgAtBoot`
   * is false and would otherwise let a stale server verdict win.
   */
  explicitPick: boolean;
  setActiveOrgId: (orgId: string | null, opts?: { explicit?: boolean }) => void;
}

export const useActiveOrgStore = create<ActiveOrgStore>((set) => ({
  activeOrgId: initialActiveOrgId,
  explicitPick: false,
  setActiveOrgId: (orgId, opts) => {
    persistActiveOrgId(orgId);
    set({ activeOrgId: orgId, explicitPick: Boolean(opts?.explicit) });
  }
}));
