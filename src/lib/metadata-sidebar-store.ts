'use client';

import { create } from 'zustand';

export const METADATA_SIDEBAR_WIDTH = 316;

export type MetadataSubTab = 'overview' | 'schema' | 'sample';

export type MetadataEntity = {
  database: string;
  table?: string;
  type?: string;
  /**
   * Owning data source id. The metadata sidebar needs to know which
   * connection the entity lives on so the table-details / sample /
   * database-details fetches hit the right data source instead of
   * falling back to `getDefaultConnection` on the gateway. Optional
   * for backwards compatibility with code that hasn't migrated yet;
   * callers that pin the entity to a connection should always set
   * it explicitly.
   */
  connectionId?: string | null;
};

function sameEntity(a: MetadataEntity | null, b: MetadataEntity): boolean {
  return Boolean(
    a &&
    a.database === b.database &&
    a.table === b.table &&
    (a.connectionId ?? null) === (b.connectionId ?? null)
  );
}

type MetadataSidebarStore = {
  isOpen: boolean;
  entity: MetadataEntity | null;
  subTab: MetadataSubTab;
  openEntity: (entity: MetadataEntity, tab?: MetadataSubTab) => void;
  toggleEntity: (entity: MetadataEntity, tab?: MetadataSubTab) => void;
  setSubTab: (tab: MetadataSubTab) => void;
  close: () => void;
  toggle: () => void;
};

export const useMetadataSidebarStore = create<MetadataSidebarStore>((set) => ({
  isOpen: false,
  entity: null,
  subTab: 'overview',

  openEntity: (entity, tab = 'overview') => set({ isOpen: true, entity, subTab: tab }),

  toggleEntity: (entity, tab = 'overview') =>
    set((state) => {
      if (!state.isOpen) return { isOpen: true, entity, subTab: tab };
      if (sameEntity(state.entity, entity)) return { isOpen: false };
      return { entity, subTab: tab };
    }),

  setSubTab: (tab) => set({ subTab: tab }),

  close: () => set({ isOpen: false }),

  toggle: () => set((state) => ({ isOpen: !state.isOpen }))
}));
