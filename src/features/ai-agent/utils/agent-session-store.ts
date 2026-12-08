'use client';

import { create } from 'zustand';

type AgentSessionState = {
  /** Active thread id shared by the full page and the docked panel. */
  activeThreadId: string | null;
  /** Remount generation bumped on user navigation only (never on adoption). */
  threadGen: number;
  /** Model id shared by both surfaces. Empty = not yet resolved. */
  modelId: string;
  selectThread: (id: string) => void;
  newThread: () => void;
  adoptThread: (id: string) => void;
  setModelId: (id: string) => void;
  resetForWorkspace: (workspaceId: string) => void;
};

const lastWorkspaceRef: { id: string | null } = { id: null };

export const useAgentSessionStore = create<AgentSessionState>((set) => ({
  activeThreadId: null,
  threadGen: 0,
  modelId: '',
  selectThread: (id) =>
    set((s) => {
      if (s.activeThreadId === id) return s;
      return { activeThreadId: id, threadGen: s.threadGen + 1 };
    }),
  newThread: () =>
    set((s) => {
      if (s.activeThreadId === null) return s;
      return { activeThreadId: null, threadGen: s.threadGen + 1 };
    }),
  adoptThread: (id) =>
    set((s) => {
      if (s.activeThreadId === id) return s;
      return { activeThreadId: id };
    }),
  setModelId: (id) => set((s) => (s.modelId === id ? s : { modelId: id })),
  resetForWorkspace: (workspaceId) => {
    if (lastWorkspaceRef.id === workspaceId) return;
    lastWorkspaceRef.id = workspaceId;
    set({ activeThreadId: null, threadGen: 0 });
  }
}));

/**
 * Last thread id WE navigated to (set synchronously at action sites before
 * the store update + navigate). The URL-follow effect skips echoes of our
 * own pushes and only adopts genuine external navs (back/forward, links).
 * `undefined` = no action recorded yet (fresh mount reads below).
 */
export const lastAgentNav: { threadId: string | null | undefined } = { threadId: undefined };

export function markAgentNav(threadId: string | null): void {
  lastAgentNav.threadId = threadId;
}
