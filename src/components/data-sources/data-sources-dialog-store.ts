import { create } from 'zustand';

/**
 * Imperative open / close for the global Data Sources dialog. The dialog
 * itself lives in the app sidebar (mounted once at the top of the
 * shell), but features outside the sidebar (e.g. the explorer's
 * "Connected to <host> @ ..." error banner) need to be able to push it
 * open with a specific connection highlighted. A zustand store keeps
 * the two surfaces loosely coupled -- the explorer just calls
 * `openDataSourcesDialog(id)` and doesn't have to know where the
 * dialog is rendered.
 */
export interface DataSourcesDialogStore {
  isOpen: boolean;
  /**
   * Connection id the dialog should visually highlight (e.g. ring +
   * scroll-into-view). Cleared when the dialog closes so the next
   * open starts from a clean state unless the caller passes a fresh
   * id. `null` means "no highlight" -- the dialog just shows its
   * normal list.
   */
  highlightedConnectionId: string | null;
  /**
   * Connector type name the dialog should open directly at its create
   * form (the gallery page's "click card → configure" entry). Resolved
   * case-insensitively against the loaded connector types; unknown or
   * driver-missing names fall back to the normal browse list. Cleared
   * on close like the highlight.
   */
  initialTypeName: string | null;
  openDataSourcesDialog: (
    highlightedConnectionId?: string | null,
    options?: { initialTypeName?: string | null }
  ) => void;
  closeDataSourcesDialog: () => void;
}

export const useDataSourcesDialogStore = create<DataSourcesDialogStore>((set) => ({
  isOpen: false,
  highlightedConnectionId: null,
  initialTypeName: null,
  openDataSourcesDialog: (highlightedConnectionId = null, options) =>
    set({
      isOpen: true,
      highlightedConnectionId,
      initialTypeName: options?.initialTypeName ?? null
    }),
  closeDataSourcesDialog: () =>
    set({ isOpen: false, highlightedConnectionId: null, initialTypeName: null })
}));
