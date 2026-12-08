import { create } from 'zustand';

export type PushPanelId = 'ai_agent';

export const DOC_PANEL_DEFAULT_WIDTH = 400;
export const DOC_PANEL_MIN_WIDTH = 360;
export const DOC_PANEL_WIDTH_KEY = 'chainlake.doc-panel-width';

type PushPanelStore = {
  activePushPanel: PushPanelId | null;
  setActivePushPanel: (panel: PushPanelId | null) => void;
  docPanelWidth: number;
  setDocPanelWidth: (width: number) => void;
};

function loadDocPanelWidth(): number {
  try {
    const stored = Number(window.localStorage.getItem(DOC_PANEL_WIDTH_KEY));
    if (Number.isFinite(stored) && stored >= DOC_PANEL_MIN_WIDTH) return stored;
  } catch {
    // localStorage unavailable
  }
  return DOC_PANEL_DEFAULT_WIDTH;
}

export const usePushPanelStore = create<PushPanelStore>((set) => ({
  activePushPanel: null,
  setActivePushPanel: (panel) => set({ activePushPanel: panel }),
  docPanelWidth: DOC_PANEL_DEFAULT_WIDTH,
  setDocPanelWidth: (width) => set({ docPanelWidth: Math.max(width, DOC_PANEL_MIN_WIDTH) })
}));

export function initDocPanelWidth(): void {
  usePushPanelStore.setState({ docPanelWidth: loadDocPanelWidth() });
}
