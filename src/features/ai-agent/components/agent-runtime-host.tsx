'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { usePathname, useRouter } from '@/spa/router';
import {
  OFFICIAL_RUNTIME_ENABLED,
  OfficialDataWatcher,
  OfficialMessagesBridge,
  OfficialRunBridge,
  OfficialRuntimeScope,
  type OfficialRuntimeApi
} from '../aui/use-official-runtime';
import { useModelVariant } from '../aui/model-variant';
import { createModelOptions } from '../utils/helpers';
import {
  agentKeys,
  agentModelsQueryOptions,
  agentStatusQueryOptions,
  agentThreadQueryOptions
} from '../utils/queries';
import { agentRecordToMessage, toSeedMessages } from '../utils/official-seeds';
import { workspaceKeys } from '../utils/workspace';
import { markAgentNav, useAgentSessionStore } from '../utils/agent-session-store';
import {
  agentPendingTitle,
  agentRuntimeApi,
  useAgentRuntimeStore
} from '../utils/agent-runtime-store';

function getWorkspaceId(pathname: string): string {
  return pathname.match(/^\/w\/([^/]+)/)?.[1] ?? '';
}

/**
 * Single shared official runtime, mounted once at the app root inside
 * AgentPanelProvider. Keyed by the shared thread generation: layout switches
 * (full page <-> docked panel) keep the same thread id AND generation, so no
 * remount and the SSE stream survives. Thread switches bump the generation
 * and remount with the fresh seed. Server-side adoption never bumps it.
 */
export function AgentRuntimeHost(): React.ReactElement | null {
  const { t } = useTranslation();
  const pathname = usePathname();
  const workspaceId = getWorkspaceId(pathname);
  const threadId = useAgentSessionStore((s) => s.activeThreadId);
  const threadGen = useAgentSessionStore((s) => s.threadGen);
  const modelId = useAgentSessionStore((s) => s.modelId);
  const setMessages = useAgentRuntimeStore((s) => s.setMessages);
  const setRunning = useAgentRuntimeStore((s) => s.setRunning);
  const queryClient = useQueryClient();

  const [appliedGen, setAppliedGen] = React.useState(0);

  const modelsQuery = useQuery({
    ...agentModelsQueryOptions(workspaceId),
    enabled: OFFICIAL_RUNTIME_ENABLED && Boolean(workspaceId)
  });
  const modelOptions = React.useMemo(
    () => createModelOptions(modelsQuery.data ?? []),
    [modelsQuery.data]
  );
  const modelVariant = useModelVariant(modelId, modelOptions);
  const statusQuery = useQuery({
    ...agentStatusQueryOptions(workspaceId),
    enabled: OFFICIAL_RUNTIME_ENABLED && Boolean(workspaceId)
  });

  const seedQuery = useQuery({
    ...agentThreadQueryOptions(workspaceId, threadId ?? ''),
    enabled: OFFICIAL_RUNTIME_ENABLED && Boolean(workspaceId) && Boolean(threadId)
  });
  const officialHistory = React.useMemo(
    () => (seedQuery.data?.messages ?? []).map(agentRecordToMessage),
    [seedQuery.data]
  );
  const seedMessages = React.useMemo(() => toSeedMessages(officialHistory), [officialHistory]);

  React.useEffect(() => {
    if (appliedGen === threadGen) return;
    if (!threadId || seedQuery.data?.id === threadId || seedQuery.isError) {
      setAppliedGen(threadGen);
    }
  }, [threadGen, appliedGen, threadId, seedQuery.data, seedQuery.isError]);

  const handleApi = React.useCallback((api: OfficialRuntimeApi | null) => {
    agentRuntimeApi.current = api;
    useAgentRuntimeStore.getState().bumpRuntime();
  }, []);

  const handleRunning = React.useCallback(
    (running: boolean) => {
      setRunning(running);
    },
    [setRunning]
  );

  const handleMessages = React.useCallback(
    (messages: Parameters<Parameters<typeof OfficialMessagesBridge>[0]['onMessagesChange']>[0]) => {
      setMessages(messages);
    },
    [setMessages]
  );

  const router = useRouter();
  const handleThreadCreated = React.useCallback(
    (id: string) => {
      // Server-minted mid-stream: adopt without bumping the generation (the
      // live turn keeps rendering), and mirror the URL only on the agent
      // page — other pages carry no ?thread= param.
      markAgentNav(id);
      useAgentSessionStore.getState().adoptThread(id);
      if (/\/w\/[^/]+\/agent$/.test(pathname)) {
        router.replace(`?thread=${encodeURIComponent(id)}`);
      }
    },
    [pathname, router]
  );

  // Turn settle refreshes server state (workspace, thread list + detail),
  // mirroring the legacy stream settle.
  const prevRunning = React.useRef(false);
  const running = useAgentRuntimeStore((s) => s.isRunning);
  React.useEffect(() => {
    if (prevRunning.current && !running) {
      if (threadId) {
        void queryClient.invalidateQueries({
          queryKey: workspaceKeys.thread(workspaceId, threadId)
        });
        void queryClient.invalidateQueries({ queryKey: agentKeys.threads(workspaceId) });
        void queryClient.invalidateQueries({
          queryKey: agentKeys.thread(workspaceId, threadId)
        });
      }
    }
    prevRunning.current = running;
  }, [running, threadId, workspaceId, queryClient]);

  const resolveThreadTitle = React.useCallback((prompt: string) => {
    const pending = agentPendingTitle.current;
    if (pending) {
      agentPendingTitle.current = null;
      return pending;
    }
    return prompt.slice(0, 56);
  }, []);

  if (!OFFICIAL_RUNTIME_ENABLED) return null;

  return (
    <OfficialRuntimeScope
      key={appliedGen}
      workspaceId={workspaceId}
      threadId={threadId}
      modelId={modelId || undefined}
      reasoningEffort={modelVariant.effective}
      sendEnabled={statusQuery.data?.enabled === true && Boolean(modelId)}
      welcomeSuggestions={[]}
      t={t}
      onThreadCreated={handleThreadCreated}
      initialMessages={seedMessages}
      onApi={handleApi}
      resolveThreadTitle={resolveThreadTitle}
    >
      <OfficialRunBridge onRunningChange={handleRunning} />
      <OfficialDataWatcher threadId={threadId} onThreadCreated={handleThreadCreated} />
      <OfficialMessagesBridge onMessagesChange={handleMessages} />
    </OfficialRuntimeScope>
  );
}

/**
 * The single shared runtime object created by the host. Surfaces render
 * their own `AssistantRuntimeProvider` with it, so layout switches never
 * remount the stream. Returns the last non-null runtime across the brief
 * null window of a keyed host remount (thread switch).
 */
export function useSharedRuntime(): OfficialRuntimeApi | null {
  useAgentRuntimeStore((s) => s.runtimeVersion);
  const ref = React.useRef<OfficialRuntimeApi | null>(null);
  const current = agentRuntimeApi.current;
  if (current) ref.current = current;
  return ref.current;
}
