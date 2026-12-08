'use client';

// assistant-ui conversation surface for the docked panel, dynamically
// imported so `@assistant-ui/react` + markdown stay out of the main shell
// bundle (the panel provider mounts at the app root, always hidden — see
// the note above the old `AgentPanelMessageList` dynamic import).
//
// Everything assistant-ui lives inside this boundary. The panel itself
// (`agent-panel.tsx`) only passes plain data/callbacks and receives
// messages + an imperative send API back out.
//
// Runtime is flag-selected: the official `useChatRuntime` UIMessage path by
// default, the legacy `useGatewayRuntime` external-store path behind
// `VITE_AGENT_OFFICIAL_RUNTIME=0`.

import * as React from 'react';
import { useTranslation } from 'react-i18next';

import { AssistantRuntimeProvider } from '@assistant-ui/react';

import { Thread } from '@/components/assistant-ui/elements/thread.aui';
import { ComposerContextMeter } from '@/components/assistant-ui/elements/composer-context-meter.aui';
import { ComposerContextMenu } from './mention/composer-context-menu';
import { ComposerMentionTrigger } from './mention/composer-mention-trigger';
import { MentionProvider } from './mention/mention-context';
import { ChartPartProjectProvider } from '../aui/chart-part';
import { AuiModelSelector } from '../aui/model-selector';
import { AttachmentVisionHint } from '../aui/attachment-vision-hint';
import { useModelVariant } from '../aui/model-variant';
import { useGatewayThreadList } from '../aui/thread-list';
import { useGatewayRuntime, type GatewayThreadMeta } from '../aui/use-gateway-runtime';
import { OFFICIAL_RUNTIME_ENABLED } from '../aui/use-official-runtime';
import { useSharedRuntime } from './agent-runtime-host';
import { agentRuntimeApi, useAgentRuntimeStore } from '../utils/agent-runtime-store';
import type { AgentMessage, AgentModelOption } from '../utils/types';
import { InlineTraceContext, type InlineTraceRound } from './inline-trace-context';

export interface AgentConversationApi {
  sendText: (
    prompt: string,
    opts?: {
      threadIdOverride?: string | null;
      history?: Array<{ role: string; content: string }>;
    }
  ) => Promise<void>;
  getThreadMeta: () => GatewayThreadMeta | null;
}

export function AgentPanelConversation({
  workspaceId,
  threadId,
  navGen,
  modelId,
  modelOptions,
  modelsLoading,
  onModelChange,
  sendEnabled,
  promptPrefix,
  dashboardId,
  resolveThreadTitle,
  onSendStart,
  onThreadCreated,
  onSelectThread,
  onNewThread,
  onMessagesChange,
  onLoadError,
  onLoadingChange,
  apiRef,
  welcomeTitle,
  welcomeDescription,
  composerTopSlot
}: {
  workspaceId: string;
  threadId: string | null;
  /** Remount generation bumped by the parent on user navigation only. */
  navGen: number;
  modelId: string | undefined;
  modelOptions: AgentModelOption[];
  modelsLoading: boolean;
  onModelChange: (value: string) => void;
  sendEnabled: boolean;
  promptPrefix: string;
  dashboardId?: string;
  resolveThreadTitle: (prompt: string) => string;
  onSendStart: (threadId: string) => void;
  onThreadCreated: (threadId: string) => void;
  onSelectThread: (threadId: string) => void;
  onNewThread: () => void;
  onMessagesChange: (messages: AgentMessage[]) => void;
  onLoadError: (error: string | null) => void;
  onLoadingChange: (loading: boolean) => void;
  apiRef: React.MutableRefObject<AgentConversationApi | null>;
  welcomeTitle: string;
  welcomeDescription: string;
  composerTopSlot: React.ReactNode;
}) {
  const { adapter: threadListAdapter } = useGatewayThreadList({
    workspaceId,
    activeThreadId: threadId,
    onSelectThread,
    onNewThread
  });
  const { t } = useTranslation();
  const modelVariant = useModelVariant(modelId ?? '', modelOptions);
  const shared = useSharedRuntime();
  const hostMessages = useAgentRuntimeStore((s) => s.messages);
  const hostRunning = useAgentRuntimeStore((s) => s.isRunning);
  React.useEffect(() => {
    onMessagesChange(hostMessages);
  }, [hostMessages, onMessagesChange]);

  // Legacy path (rollback hatch): owns messages + history loading itself.
  // Kept mounted but idle under the official runtime (null thread = no
  // fetch). Panel state flows through the effects below (gated by flag).
  const gateway = useGatewayRuntime({
    workspaceId,
    threadId: OFFICIAL_RUNTIME_ENABLED ? null : threadId,
    modelId,
    reasoningEffort: modelVariant.effective,
    threadList: threadListAdapter,
    sendEnabled,
    promptPrefix,
    dashboardId,
    resolveThreadTitle,
    onSendStart,
    onThreadCreated,
    t
  });

  React.useEffect(() => {
    if (!OFFICIAL_RUNTIME_ENABLED) onMessagesChange(gateway.messages);
  }, [gateway.messages, onMessagesChange]);

  React.useEffect(() => {
    if (!OFFICIAL_RUNTIME_ENABLED) onLoadError(gateway.loadError);
  }, [gateway.loadError, onLoadError]);

  React.useEffect(() => {
    if (!OFFICIAL_RUNTIME_ENABLED) onLoadingChange(gateway.isLoading);
  }, [gateway.isLoading, onLoadingChange]);

  // Official path lives in AgentRuntimeHost (root): subscribe here.
  React.useEffect(() => {
    if (OFFICIAL_RUNTIME_ENABLED) {
      onLoadError(null);
      onLoadingChange(false);
    }
  }, [threadId, onLoadError, onLoadingChange]);
  // QA-2601: the shared <Thread> mounts <AssistantDashboardCard/> under
  // every assistant message, and that card reads useInlineTraceContext().
  // The full page provides it (ai-agent-view); the docked panel never did,
  // so any assistant message rendered in the panel threw into the error
  // boundary. Mirror the page's context value here, scoped to the panel's
  // own messages.
  const traceMessages = OFFICIAL_RUNTIME_ENABLED ? hostMessages : gateway.messages;
  const traceRounds = React.useMemo(() => {
    const map = new Map<string, InlineTraceRound>();
    let lastAssistantIndex = -1;
    for (let index = 0; index < traceMessages.length; index += 1) {
      if (traceMessages[index].role === 'assistant') lastAssistantIndex = index;
    }
    for (let index = 0; index < traceMessages.length; index += 1) {
      const message = traceMessages[index];
      if (message.role !== 'assistant') continue;
      if ((message.toolCalls ?? []).length === 0 && (message.thinking ?? []).length === 0) continue;
      let userMessageId: string | null = null;
      for (let prev = index - 1; prev >= 0; prev -= 1) {
        if (traceMessages[prev].role === 'user') {
          userMessageId = traceMessages[prev].id;
          break;
        }
      }
      map.set(message.id, {
        assistantId: message.id,
        userMessageId,
        toolCalls: message.toolCalls ?? [],
        thinking: message.thinking ?? [],
        isStreaming: hostRunning && index === lastAssistantIndex
      });
    }
    return map;
  }, [traceMessages, hostRunning]);
  const retryRoundPanel = React.useCallback(
    (userMessageId: string) => {
      if (!OFFICIAL_RUNTIME_ENABLED) {
        gateway.retryRound(userMessageId);
        return;
      }
      try {
        const runtime = agentRuntimeApi.current?.runtime;
        if (!runtime) return;
        const list = runtime.thread.getState().messages ?? [];
        let anchor = list.findIndex((m) => m.id === userMessageId);
        if (anchor < 0) anchor = list.map((m) => m.role).lastIndexOf('user');
        if (anchor < 0) return;
        const assistant = list.slice(anchor + 1).find((m) => m.role === 'assistant');
        if (!assistant) return;
        runtime.thread.getMessageById(assistant.id).reload();
      } catch {
        // Unknown ids (e.g. immediate post-send placeholder) are a no-op.
      }
    },
    [gateway]
  );
  const panelTraceContextValue = React.useMemo(
    () => ({
      workspaceId,
      getRound: (assistantId: string) => traceRounds.get(assistantId),
      // The panel has no workspace detail surface: opening a board from
      // here is a deliberate no-op (fail-closed) instead of a crash.
      // Retry works; open-in-workspace stays a full-page affordance.
      onOpenDashboard: () => {},
      onRetryRound: (userMessageId: string) => retryRoundPanel(userMessageId)
    }),
    [workspaceId, traceRounds, retryRoundPanel]
  );
  // Host owns seeding/settling; the panel only mirrors its snapshot.
  const isLoading = OFFICIAL_RUNTIME_ENABLED ? false : gateway.isLoading;
  const loadError = OFFICIAL_RUNTIME_ENABLED ? null : gateway.loadError;

  React.useEffect(() => {
    onLoadError(loadError);
  }, [loadError, onLoadError]);

  React.useEffect(() => {
    onLoadingChange(isLoading);
  }, [isLoading, onLoadingChange]);

  // Imperative send (Dock preset prompts). Official path appends to the
  // live transcript with a one-shot envelope override; the composer path
  // needs no override (transport reads the draft directly).
  const sendTextOfficial = React.useCallback(
    async (
      rawPrompt: string,
      opts?: {
        threadIdOverride?: string | null;
        history?: Array<{ role: string; content: string }>;
      }
    ) => {
      const api = agentRuntimeApi.current;
      if (!api) return;
      const prompt = rawPrompt.trim();
      if (!prompt) return;
      try {
        if (api.runtime.thread.getState().isRunning) return;
      } catch {
        // Runtime not ready — fall through and let append throw.
      }
      api.sendOverrideRef.current =
        opts?.threadIdOverride !== undefined ? { threadId: opts.threadIdOverride ?? null } : null;
      try {
        api.runtime.thread.append({
          role: 'user',
          content: [{ type: 'text', text: prompt }]
        });
      } catch (error) {
        api.sendOverrideRef.current = null;
        throw error;
      }
    },
    []
  );

  const legacyApiRef = React.useRef<AgentConversationApi | null>(null);
  React.useEffect(() => {
    legacyApiRef.current = { sendText: gateway.sendText, getThreadMeta: () => gateway.threadMeta };
  }, [gateway.sendText, gateway.threadMeta]);

  React.useEffect(() => {
    if (OFFICIAL_RUNTIME_ENABLED) {
      apiRef.current = {
        sendText: sendTextOfficial,
        getThreadMeta: () => null
      };
    } else {
      apiRef.current = legacyApiRef.current;
    }
    return () => {
      apiRef.current = null;
    };
  }, [apiRef, sendTextOfficial]);

  const handleCreated = React.useCallback(
    (id: string) => {
      const api = agentRuntimeApi.current;
      if (api) api.sendOverrideRef.current = null;
      onThreadCreated(id);
    },
    [onThreadCreated]
  );

  // Static shell for the brief window before the host runtime mounts
  // (first paint after refresh): no assistant-ui consumers, so no provider
  // requirement and no crash.
  const boardWithoutAui = (
    <div className='flex h-full flex-col'>
      <div className='min-h-0 flex-1 p-4 text-sm text-muted-foreground'>{welcomeTitle}</div>
    </div>
  );
  // Fresh runtime per thread (keyed scope): the seed is consumed once per
  // mount, so switching threads or starting a new chat mounts clean instead
  // of showing stale messages. Server-side adoption never bumps the key,
  // so the in-flight stream is never unmounted.
  // QA-2601: the whole board (including <Thread/>) sits inside the
  // panel-scoped InlineTraceContext so assistant cards never throw.
  const board = (
    <InlineTraceContext.Provider value={panelTraceContextValue}>
      <>
        <ChartPartProjectProvider workspaceId={workspaceId}>
          {/* Composer mirrors the fullscreen page exactly: same @ mention
              trigger, same + context menu, same in-composer model picker —
              one composer implementation, one behavior. */}
          <MentionProvider>
            <div className='flex h-full flex-col'>
              <div className='min-h-0 flex-1'>
                <Thread
                  welcomeTitle={welcomeTitle}
                  welcomeDescription={welcomeDescription}
                  // Side panel docks the empty-state composer to the bottom
                  // (Databricks); the fullscreen page keeps the centered
                  // welcome + composer block.
                  emptyComposer='docked'
                  composerMeterSlot={
                    <ComposerContextMeter
                      windowTokens={
                        modelOptions.find((option) => option.value === modelId)?.contextLimit
                      }
                    />
                  }
                  composerTriggerSlot={
                    <ComposerMentionTrigger workspaceId={workspaceId} threadId={threadId} />
                  }
                  composerActionSlot={
                    <>
                      <ComposerContextMenu workspaceId={workspaceId} threadId={threadId} />
                      <AuiModelSelector
                        value={modelId ?? ''}
                        options={modelOptions}
                        isLoading={modelsLoading}
                        onChange={onModelChange}
                        effort={modelVariant.variant}
                        onEffortChange={modelVariant.set}
                      />
                      <AttachmentVisionHint model={modelId ?? ''} modelOptions={modelOptions} />
                    </>
                  }
                  composerTopSlot={composerTopSlot}
                />
              </div>
            </div>
          </MentionProvider>
        </ChartPartProjectProvider>
      </>
    </InlineTraceContext.Provider>
  );

  void navGen;
  void dashboardId;
  void promptPrefix;
  void resolveThreadTitle;
  void onSendStart;
  void handleCreated;

  if (!OFFICIAL_RUNTIME_ENABLED) {
    return <AssistantRuntimeProvider runtime={gateway.runtime}>{board}</AssistantRuntimeProvider>;
  }

  // Official runtime is host-owned (single mount at the app root): bind this
  // view to the shared object so layout switches never remount the stream.
  if (!shared) return <>{boardWithoutAui}</>;
  return <AssistantRuntimeProvider runtime={shared.runtime}>{board}</AssistantRuntimeProvider>;
}
