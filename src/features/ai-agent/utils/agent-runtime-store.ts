'use client';

import { create } from 'zustand';
import type { AgentMessage } from './types';
import type { OfficialRuntimeApi } from '../aui/use-official-runtime';

/** Live snapshot of the single shared runtime (host-owned). */
type AgentRuntimeState = {
  messages: AgentMessage[];
  isRunning: boolean;
  /** Bumped whenever the host (re)mounts the runtime, so views rebind. */
  runtimeVersion: number;
  setMessages: (messages: AgentMessage[]) => void;
  setRunning: (running: boolean) => void;
  bumpRuntime: () => void;
};

export const useAgentRuntimeStore = create<AgentRuntimeState>((set) => ({
  messages: [],
  isRunning: false,
  runtimeVersion: 0,
  setMessages: (messages) => set({ messages }),
  setRunning: (running) => set({ isRunning: running }),
  bumpRuntime: () => set((s) => ({ runtimeVersion: s.runtimeVersion + 1 }))
}));

/** Imperative handle to the mounted official runtime (host-owned). */
export const agentRuntimeApi: { current: OfficialRuntimeApi | null } = { current: null };

/** Draft title set via header rename before the thread exists. */
export const agentPendingTitle: { current: string | null } = { current: null };
