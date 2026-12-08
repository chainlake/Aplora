'use client';

// Gateway-backed assistant-ui runtime (full page + docked panel).
//
// Owns `AgentMessage[]` as the source of truth so the existing stream
// reducers, trace panel, and canvas keep working unchanged. `convertMessage`
// translates to `ThreadMessageLike` at the render boundary only.
//
// Streaming reuses `streamAgentMessage` (SSE + stall detection) and folds
// deltas with the shared `stream-reducers` helpers.

import * as React from 'react';
import {
  AssistantRuntimeProvider,
  useExternalStoreRuntime,
  type AppendMessage,
  type ExternalStoreThreadListAdapter,
  type ThreadMessageLike,
  type ThreadSuggestion
} from '@assistant-ui/react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import {
  AgentStreamInterruptedError,
  createAgentThread,
  getAgentThread,
  streamAgentMessage,
  type AgentThreadRecord
} from '../utils/api';
import { agentKeys, agentThreadsQueryOptions } from '../utils/queries';
import { markPendingToolCallsFailed } from '../utils/stream-reducers';
import {
  completeThinkingStep,
  foldStreamDelta,
  initialRunState,
  isRunActive,
  isRunLoading,
  markThinkingInterrupted,
  runError,
  runTransition
} from '../utils/run-state-machine';
import { createAssistantMessage, createUserMessage } from '../utils/helpers';
import type { AgentMessage } from '../utils/types';
import { agentMessageToAui, auiAppendAttachments, auiAppendText } from './convert';
import type { AuiOutgoingAttachment } from './convert';
import { resolveMentions } from '../components/mention/mention-registry';
import {
  gatewayAttachmentAdapter,
  getAttachmentBusySnapshot,
  subscribeAttachmentBusy
} from './gateway-attachments';
import { resolveThreadSuggestions } from './suggestions';
import { userFacingError } from '@/lib/user-error';
import type { I18nKey } from '@/lib/i18n-keys';

class StreamSurfacedError extends Error {}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

export interface GatewayThreadMeta {
  userId: string;
  connectionId: string | null;
  createdAt: string;
}

export interface GatewayRuntimeOptions {
  workspaceId: string;
  /** Active thread; null = new chat (created on first send). */
  threadId: string | null;
  /** Selected model id; read via ref at send time. */
  modelId: string | undefined;
  /** Thinking-strength override (P2 picker); undefined = gateway default. Read via ref at send time. */
  reasoningEffort?: string | undefined;
  /** Gateway thread list wiring (threads query + navigation live in the view). */
  threadList: ExternalStoreThreadListAdapter;
  /** `false` gates sending (AI disabled) while keeping the input usable. */
  sendEnabled: boolean;
  onThreadCreated: (threadId: string) => void;
  /** Welcome prompts shown on an empty thread (follow-ups derive from messages). */
  welcomeSuggestions?: ThreadSuggestion[];
  /** Translator for follow-up suggestion strings. */
  t?: (key: I18nKey) => string;
  /** Dashboard scope carried into the stream call (panel sessions). */
  dashboardId?: string;
  /** Text prepended to the user prompt (e.g. page-context blocks). */
  promptPrefix?: string;
  /** Override auto-titling for newly created threads. */
  resolveThreadTitle?: (prompt: string) => string;
  /** Fires after the thread is ensured, before streaming starts. */
  onSendStart?: (threadId: string) => void;
  /** Fires when the gateway pushes a workspace item (dashboard/chart added
   * mid-stream). The view invalidates the workspace query in response. */
  onWorkspaceItemAdded?: (item: { itemType: string; refId: string; itemId?: string }) => void;
}

export function useGatewayRuntime(options: GatewayRuntimeOptions) {
  const { workspaceId, threadId, threadList, sendEnabled, onThreadCreated } = options;
  const queryClient = useQueryClient();
  const modelIdRef = React.useRef(options.modelId);
  modelIdRef.current = options.modelId;
  const reasoningEffortRef = React.useRef(options.reasoningEffort);
  reasoningEffortRef.current = options.reasoningEffort;
  // Volatile send-time values read through a ref so the send callbacks keep
  // stable identity across chip/model/dashboard changes.
  const sendContextRef = React.useRef({
    dashboardId: options.dashboardId,
    promptPrefix: options.promptPrefix,
    resolveThreadTitle: options.resolveThreadTitle,
    onSendStart: options.onSendStart,
    onWorkspaceItemAdded: options.onWorkspaceItemAdded
  });
  sendContextRef.current = {
    dashboardId: options.dashboardId,
    promptPrefix: options.promptPrefix,
    resolveThreadTitle: options.resolveThreadTitle,
    onSendStart: options.onSendStart,
    onWorkspaceItemAdded: options.onWorkspaceItemAdded
  };

  const [messages, setMessages] = React.useState<AgentMessage[]>([]);
  // Explicit run state machine (see `utils/run-state-machine.ts`): the single
  // source of truth for history loading / streaming / approval / failure.
  // `isRunning` / `isLoading` / `loadError` are pure projections of it.
  const [runState, dispatchRun] = React.useReducer(runTransition, initialRunState);
  const isRunning = isRunActive(runState);
  const isLoading = isRunLoading(runState);
  const loadError = runError(runState);
  // Ref mirror for event handlers that must read the current status without
  // re-subscribing (e.g. "reset on thread change only when not streaming").
  const runStateRef = React.useRef(runState);
  runStateRef.current = runState;
  const [threadMeta, setThreadMeta] = React.useState<GatewayThreadMeta | null>(null);
  const abortRef = React.useRef<AbortController | null>(null);
  const sendingRef = React.useRef(false);
  // Id of the thread currently owned by an in-flight stream. While set, the
  // history-load effect below skips its server fetch: the server copy lacks
  // the in-flight assistant reply, and server message ids differ from the
  // local optimistic ids — loading it mid-stream forks visible branches
  // ("2/2") and wipes streaming output until the next refresh.
  const streamingThreadRef = React.useRef<string | null>(null);

  // Load history whenever the active thread changes.
  React.useEffect(() => {
    let cancelled = false;
    if (!threadId) {
      setMessages([]);
      // A fresh (null) thread clears a settled run; an in-flight stream keeps
      // its state so the composer Cancel button survives a thread switch.
      if (!isRunActive(runStateRef.current)) dispatchRun({ type: 'RESET' });
      setThreadMeta(null);
      return () => {
        cancelled = true;
      };
    }
    if (threadId === streamingThreadRef.current) {
      // Our own newly-created thread while its first stream is in flight —
      // keep the local messages; the server history converges on next visit.
      if (runStateRef.current.status === 'loading-history') {
        dispatchRun({ type: 'LOAD_SUCCESS' });
      }
      return () => {
        cancelled = true;
      };
    }
    // Leaving a streaming thread for another one: stop the old stream so
    // its deltas can't land in the new thread's message list.
    abortRef.current?.abort();
    dispatchRun({ type: 'LOAD_START', threadId });
    void getAgentThread(threadId)
      .then((thread) => {
        if (cancelled) return;
        dispatchRun({ type: 'LOAD_SUCCESS' });
        setThreadMeta({
          userId: thread.userId,
          connectionId: thread.connectionId,
          createdAt: thread.createdAt
        });
        setMessages(
          thread.messages
            .filter(
              (record): record is NonNullable<typeof record> =>
                !!record && typeof record === 'object'
            )
            .map(
              (record): AgentMessage => ({
                id: record.id,
                role: record.role,
                content: record.content ?? '',
                createdAt: record.createdAt,
                thinking: Array.isArray(record.thinking)
                  ? record.thinking.filter((entry) => !!entry && typeof entry === 'object')
                  : undefined,
                toolCalls: Array.isArray(record.toolCalls)
                  ? record.toolCalls.filter((call) => !!call && typeof call === 'object')
                  : undefined,
                chartSpecs: Array.isArray(record.chartSpecs)
                  ? record.chartSpecs.filter((spec) => !!spec && typeof spec === 'object')
                  : undefined,
                attachments: Array.isArray(record.attachments)
                  ? record.attachments.filter((item) => !!item && typeof item === 'object')
                  : undefined
              })
            )
        );
      })
      .catch((reason) => {
        if (!cancelled) dispatchRun({ type: 'LOAD_ERROR', error: userFacingError(reason) });
      });
    return () => {
      cancelled = true;
    };
  }, [workspaceId, threadId]);

  const patchMessage = React.useCallback((messageId: string, patch: Partial<AgentMessage>) => {
    setMessages((prev) =>
      prev.map((message) => (message.id === messageId ? { ...message, ...patch } : message))
    );
  }, []);

  /** Patch a single message (e.g. chart-spec edits from the canvas). */
  const updateMessage = React.useCallback(
    (messageId: string, updater: (message: AgentMessage) => AgentMessage) => {
      setMessages((prev) =>
        prev.map((message) => (message.id === messageId ? updater(message) : message))
      );
    },
    []
  );

  // Latest messages for paths that must not re-subscribe the stream loop.
  const messagesRef = React.useRef(messages);
  messagesRef.current = messages;

  const streamInto = React.useCallback(
    async (args: {
      activeThreadId: string;
      prompt: string;
      history: Array<{ role: string; content: string }>;
      assistantMessageId: string;
      keepMessageCount?: number;
      attachments?: Array<{ fileId: string; kind: string }>;
      dashboardId?: string;
      mentions?: Array<{ type: string; id?: string; ref?: unknown }>;
    }) => {
      const controller = new AbortController();
      abortRef.current = controller;
      streamingThreadRef.current = args.activeThreadId;
      dispatchRun({ type: 'STREAM_START', threadId: args.activeThreadId });
      // Client-side stream timing for the official useMessageTiming hook
      // (badge + hover tooltip). First content-bearing delta marks TTFT;
      // output tokens arrive with the trailing usage delta.
      const streamStartedAt = Date.now();
      let firstTokenAt: number | undefined;
      let chunkCount = 0;
      let outputTokens: number | null | undefined;
      const finishStreamTiming = () => ({
        startedAt: streamStartedAt,
        ...(firstTokenAt !== undefined ? { firstTokenAt } : {}),
        completedAt: Date.now(),
        ...(typeof outputTokens === 'number' ? { outputTokens } : {}),
        chunks: chunkCount
      });
      // Thin driver: the pure `foldStreamDelta` computes the message patch
      // (test-covered in `run-state-machine.test.ts`); this loop only applies
      // it and executes the declarative effects.
      const runEffects = (messageId: string, delta: Parameters<typeof foldStreamDelta>[1]) => {
        const probe =
          messagesRef.current.find((entry) => entry.id === messageId) ?? null;
        // Effect selection never depends on message content (toasts,
        // invalidations and workspace notifications are delta-only), so a
        // mid-render probe is sufficient — the patch itself folds inside the
        // setMessages updater below.
        const { effects } = foldStreamDelta(
          (probe ?? { id: messageId, role: 'assistant', content: '' }) as AgentMessage,
          delta
        );
        for (const effect of effects) {
          switch (effect.type) {
            case 'toast':
              if (effect.level === 'warning') toast.warning(effect.text);
              else toast.info(effect.text);
              break;
            case 'invalidate-models':
              void queryClient.invalidateQueries({ queryKey: ['models'] });
              void queryClient.invalidateQueries({ queryKey: ['metrics'] });
              void queryClient.invalidateQueries({ queryKey: ['relationships'] });
              break;
            case 'invalidate-usage':
              void queryClient.invalidateQueries({
                queryKey: agentKeys.usage(workspaceId, args.activeThreadId)
              });
              break;
            case 'workspace-item':
              sendContextRef.current.onWorkspaceItemAdded?.({
                itemType: effect.itemType,
                refId: effect.refId,
                itemId: effect.itemId
              });
              break;
            case 'stream-error':
              throw new StreamSurfacedError(effect.error);
          }
        }
      };
      try {
        for await (const delta of streamAgentMessage(
          args.dashboardId,
          args.activeThreadId,
          args.prompt,
          args.history,
          modelIdRef.current ?? undefined,
          controller.signal,
          args.keepMessageCount,
          args.attachments,
          reasoningEffortRef.current ?? undefined,
          args.mentions
        )) {
          chunkCount += 1;
          if (
            firstTokenAt === undefined &&
            (delta.type === 'text-delta' || delta.type === 'thinking-delta')
          ) {
            firstTokenAt = Date.now();
          }
          if (delta.type === 'usage') {
            outputTokens = delta.usage?.outputTokens ?? delta.usage?.totalTokens ?? undefined;
          }
          setMessages((prev) =>
            prev.map((message) =>
              message.id === args.assistantMessageId
                ? foldStreamDelta(message, delta).message
                : message
            )
          );
          runEffects(args.assistantMessageId, delta);
        }
        dispatchRun({ type: 'STREAM_DONE' });
        patchMessage(args.assistantMessageId, {
          pending: false,
          streamTiming: finishStreamTiming()
        });
        // A run can settle without a trailing `thinking-done` (or with
        // deltas still marked streaming) — finalize them so the dialog's
        // single thinking row stops spinning instead of hanging forever.
        updateMessage(args.assistantMessageId, (message) => ({
          ...message,
          thinking: completeThinkingStep(message.thinking, undefined)
        }));
      } catch (error) {
        if (isAbortError(error)) {
          dispatchRun({ type: 'STREAM_ABORT' });
          setMessages((prev) =>
            prev.map((message) =>
              message.id === args.assistantMessageId
                ? {
                    ...message,
                    pending: false,
                    cancelled: true,
                    toolCalls: markPendingToolCallsFailed(message.toolCalls, 'Stopped.'),
                    thinking: markThinkingInterrupted(message.thinking)
                  }
                : message
            )
          );
        } else if (error instanceof AgentStreamInterruptedError) {
          dispatchRun({ type: 'STREAM_DONE' });
          patchMessage(args.assistantMessageId, {
            pending: false,
            interrupted: true,
            thinking: markThinkingInterrupted(
              messagesRef.current.find((m) => m.id === args.assistantMessageId)?.thinking
            ),
            streamTiming: finishStreamTiming()
          });
        } else if (error instanceof StreamSurfacedError) {
          dispatchRun({ type: 'STREAM_ERROR', error: userFacingError(error) });
        } else {
          dispatchRun({ type: 'STREAM_ERROR', error: userFacingError(error) });
          patchMessage(args.assistantMessageId, {
            pending: false,
            error: true,
            content: userFacingError(error),
            streamTiming: finishStreamTiming()
          });
          updateMessage(args.assistantMessageId, (message) => ({
            ...message,
            thinking: completeThinkingStep(message.thinking, undefined)
          }));
        }
      } finally {
        abortRef.current = null;
        if (streamingThreadRef.current === args.activeThreadId) {
          streamingThreadRef.current = null;
        }
        void queryClient.invalidateQueries({ queryKey: agentKeys.threads(workspaceId) });
      }
    },
    [workspaceId, queryClient, patchMessage, updateMessage]
  );

  // Latest messages for the interrupt path without re-subscribing the stream loop.
  // (messagesRef is declared above, next to patchMessage.)

  const historyOf = React.useCallback((list: AgentMessage[]) => {
    return list
      .filter(
        (message) => !message.pending && !message.error && !message.cancelled && message.content
      )
      .map((message) => ({ role: message.role, content: message.content }));
  }, []);

  /**
   * Programmatic send (composer bypass): used by the docked panel for
   * preset prompts. `threadIdOverride: null` forces a fresh thread even
   * when the `threadId` prop hasn't caught up yet.
   */
  const sendText = React.useCallback(
    async (
      rawPrompt: string,
      opts?: {
        threadIdOverride?: string | null;
        attachments?: AuiOutgoingAttachment[];
        /** Override the history sent to the backend (force-new flows). */
        history?: Array<{ role: string; content: string }>;
      }
    ) => {
      const prompt = rawPrompt.trim();
      // Synchronous re-entry guard: `abortRef` is only set once the stream
      // starts, so a second submit landing during thread creation would
      // otherwise slip through and send twice. A ref (not state) closes
      // the gap before the next render.
      if (!prompt || abortRef.current || sendingRef.current) return;
      sendingRef.current = true;
      // Mark the run active BEFORE any network round-trip (thread creation)
      // so the composer swaps to Cancel immediately and double submits can't
      // slip through while the first send is still being set up.
      dispatchRun({ type: 'PREPARE' });
      const {
        promptPrefix = '',
        dashboardId,
        resolveThreadTitle,
        onSendStart
      } = sendContextRef.current;

      // Single atomic commit: user bubble + assistant placeholder land in one
      // render, in DOM order, so the placeholder can never paint before the
      // user bubble and then get displaced (the old two-phase commit added
      // the assistant a tick later, which read as a flicker exactly when
      // the thread-creation commit landed). Thread creation still happens
      // afterwards; the placeholder simply waits for the first delta.
      // Attachments are kept on the optimistic user message so the thumbnail
      // is visible instantly (file object URL) before history reload, and
      // the gateway still receives fileId/kind for vision/doc inlining.
      const pendingAttachments = opts?.attachments?.map((a) => ({
        fileId: a.fileId,
        name: a.name ?? a.fileId,
        mime:
          a.mime ??
          (a.kind === 'image' ? 'image/png' : a.kind === 'document' ? 'application/pdf' : ''),
        sizeBytes: 0,
        kind: a.kind as 'image' | 'document' | 'table' | 'audio' | 'other',
        ...(a.file ? { file: a.file } : {})
      }));
      const userMessage: AgentMessage = {
        ...createUserMessage(prompt),
        ...(pendingAttachments?.length
          ? { attachments: pendingAttachments as unknown as AgentMessage['attachments'] }
          : {}),
        pending: false
      };
      const assistantMessage = createAssistantMessage();
      const history = opts?.history ?? historyOf(messagesRef.current);
      if (opts?.threadIdOverride === null) {
        setMessages([userMessage, assistantMessage]);
      } else {
        setMessages((prev) => [...prev, userMessage, assistantMessage]);
      }

      let activeThreadId = opts?.threadIdOverride !== undefined ? opts.threadIdOverride : threadId;
      try {
        if (!activeThreadId) {
          const created = await createAgentThread(
            workspaceId,
            resolveThreadTitle ? resolveThreadTitle(prompt) : prompt.slice(0, 56)
          );
          activeThreadId = created.id;
          setThreadMeta({
            userId: created.userId,
            connectionId: created.connectionId,
            createdAt: created.createdAt
          });
          onThreadCreated(activeThreadId);
          // The full-page thread list reads this same cache — prime it so a
          // just-created panel thread is immediately navigable.
          queryClient.setQueryData<AgentThreadRecord[]>(
            agentThreadsQueryOptions(workspaceId).queryKey,
            (current) => [created, ...(current ?? []).filter((entry) => entry.id !== created.id)]
          );
          void queryClient.invalidateQueries({
            queryKey: agentThreadsQueryOptions(workspaceId).queryKey
          });
        }
      } catch (creationError) {
        // Thread creation failed before streaming started (streamInto's
        // finally never runs) — roll back the optimistic pair, release the
        // running flag and rethrow so callers can surface it.
        setMessages((prev) =>
          prev.filter(
            (message) => message.id !== userMessage.id && message.id !== assistantMessage.id
          )
        );
        sendingRef.current = false;
        dispatchRun({ type: 'STREAM_ERROR', error: userFacingError(creationError) });
        throw creationError;
      }
      onSendStart?.(activeThreadId);

      try {
        await streamInto({
          activeThreadId,
          prompt: `${promptPrefix}${prompt}`,
          history,
          assistantMessageId: assistantMessage.id,
          dashboardId,
          // Wire shape is exactly the gateway contract `{fileId, kind}`:
          // `opts.attachments` also carries display-only extras (live File,
          // name, mime) which must never reach the wire — a File serializes
          // to `{}` and strict server-side parsing may drop the whole
          // attachment item, leaving the model blind to the upload.
          attachments: opts?.attachments?.length
            ? opts.attachments.map(({ fileId, kind }) => ({ fileId, kind }))
            : undefined,
          // P3 @ mentions resolve from the prompt text (stale chips whose
          // @name was edited away resolve to nothing — never a wrong pin).
          mentions: resolveMentions(`${promptPrefix}${prompt}`)
        });
      } finally {
        sendingRef.current = false;
      }
    },
    [workspaceId, threadId, historyOf, onThreadCreated, queryClient, streamInto]
  );

  const onNew = React.useCallback(
    async (message: AppendMessage) => {
      // Belt-and-braces behind the adapter (which throws on unsettled
      // uploads so the runtime returns the submission to the draft): never
      // dispatch a turn while an attachment is still uploading or failed.
      // Without this, the Enter key bypasses the Send button's disabled
      // state and the turn goes out with the file silently dropped.
      const unsettled = (message.attachments ?? []).some(
        (attachment) =>
          attachment == null ||
          (attachment as { status?: { type?: string } }).status?.type !== 'complete'
      );
      if (unsettled) return;
      await sendText(auiAppendText(message), { attachments: auiAppendAttachments(message) });
    },
    [sendText]
  );

  const onEdit = React.useCallback(
    async (message: AppendMessage) => {
      const prompt = auiAppendText(message).trim();
      if (!prompt || !threadId || abortRef.current) return;
      // The external-store `onEdit` carries only the new text, not the
      // edited message's id — resend from the last user turn, which is the
      // overwhelmingly common edit target. Truncate-and-resend semantics
      // via `keepMessageCount`.
      const list = messagesRef.current;
      const targetIndex = list.map((entry) => entry.role).lastIndexOf('user');
      if (targetIndex < 0) return;
      const userMessage = { ...createUserMessage(prompt), pending: false };
      const assistantMessage = createAssistantMessage();
      const kept = list.slice(0, targetIndex);
      setMessages([...kept, userMessage, assistantMessage]);
      await streamInto({
        activeThreadId: threadId,
        prompt,
        history: historyOf(kept),
        assistantMessageId: assistantMessage.id,
        keepMessageCount: targetIndex,
        mentions: resolveMentions(prompt)
      });
    },
    [historyOf, streamInto, threadId]
  );

  const onReload = React.useCallback(
    async (parentId: string | null) => {
      const list = messagesRef.current;
      // `parentId` is the user message whose answer regenerates; fall back
      // to the last user turn when it can't be resolved.
      const anchor = parentId ? list.findIndex((entry) => entry.id === parentId) : -1;
      const targetIndex =
        anchor >= 0 ? anchor : list.map((entry) => entry.role).lastIndexOf('user');
      if (targetIndex < 0 || !threadId || abortRef.current) return;
      const prompt = list[targetIndex].content;
      const assistantMessage = createAssistantMessage();
      setMessages([...list.slice(0, targetIndex + 1), assistantMessage]);
      await streamInto({
        activeThreadId: threadId,
        prompt,
        history: historyOf(list.slice(0, targetIndex + 1)),
        assistantMessageId: assistantMessage.id,
        mentions: resolveMentions(prompt)
      });
    },
    [historyOf, streamInto, threadId]
  );

  const onCancel = React.useCallback(async () => {
    abortRef.current?.abort();
  }, []);

  const onRefetchThread = React.useCallback(async () => {
    if (!threadId) return;
    const thread = await getAgentThread(threadId);
    setMessages(
      thread.messages
        .filter(
          (record): record is NonNullable<typeof record> => !!record && typeof record === 'object'
        )
        .map(
          (record): AgentMessage => ({
            id: record.id,
            role: record.role,
            content: record.content,
            createdAt: record.createdAt,
            // Same null-entry filtering as the history-load effect above:
            // persisted rows can carry legacy/malformed nulls, and one bad
            // entry must never white-screen the thread inside
            // fromThreadMessageLike (which reads part.type unguarded).
            thinking: Array.isArray(record.thinking)
              ? record.thinking.filter((entry) => !!entry && typeof entry === 'object')
              : undefined,
            toolCalls: Array.isArray(record.toolCalls)
              ? record.toolCalls.filter((call) => !!call && typeof call === 'object')
              : undefined,
            chartSpecs: Array.isArray(record.chartSpecs)
              ? record.chartSpecs.filter((spec) => !!spec && typeof spec === 'object')
              : undefined,
            attachments: Array.isArray(record.attachments)
              ? record.attachments.filter((item) => !!item && typeof item === 'object')
              : undefined
          })
        )
    );
  }, [workspaceId, threadId]);

  /** Regenerate the last answer (trace panel retry). */
  const retryLast = React.useCallback(() => onReload(null), [onReload]);
  const retryRound = React.useCallback(
    (userMessageId: string) => onReload(userMessageId),
    [onReload]
  );

  // Approval gate (gateway protocol extension point): when a tool call
  // requires user approval the trace marks it `requires-action`; the driver
  // pauses the run here and resumes/cancels on resolve. No gateway tool
  // requests approval today — these are wired and unit-tested ahead of the
  // protocol.
  const notifyApprovalNeeded = React.useCallback((toolId: string, toolName?: string) => {
    dispatchRun({ type: 'APPROVAL_REQUESTED', toolId, toolName });
  }, []);
  const resolveApproval = React.useCallback((approved: boolean) => {
    dispatchRun({ type: 'APPROVAL_RESOLVED', approved });
  }, []);

  // Uploads in flight (any composer — the adapter is shared). While set,
  // sending is disabled at the runtime level so the Enter key — which
  // bypasses the Send button — becomes a silent no-op instead of
  // dispatching a turn before its files exist (Claude/ChatGPT behavior).
  const uploadBusy = React.useSyncExternalStore(
    subscribeAttachmentBusy,
    getAttachmentBusySnapshot,
    () => false
  );

  // P4: welcome prompts on an empty thread, context-aware follow-ups
  // after answers — one suggestion source for both surfaces.
  const suggestions = React.useMemo(
    () =>
      resolveThreadSuggestions(
        messages,
        options.welcomeSuggestions ?? [],
        options.t ?? ((key: string) => key)
      ),
    [messages, options.welcomeSuggestions, options.t]
  );

  const runtime = useExternalStoreRuntime<AgentMessage>({
    messages,
    // The runtime hands back frozen snapshots; copy so local mutation
    // helpers keep working on plain arrays.
    setMessages: (next) => setMessages([...next]),
    // Last-resort guard: `fromThreadMessageLike` (inside the runtime's
    // external-store snapshot) reads `part.type` unguarded, so one malformed
    // message used to white-screen the whole thread
    // (`Cannot read properties of undefined (reading 'type')`). Degrade that
    // single message to a visible error row instead.
    convertMessage: (message): ThreadMessageLike => {
      try {
        return agentMessageToAui(message, { workspaceId });
      } catch (error) {
        console.error('[agent] convertMessage degraded a malformed message', {
          messageId: message?.id,
          error: userFacingError(error, String(error))
        });
        if (message?.role === 'assistant') {
          return {
            id: message.id,
            role: 'assistant',
            content: [{ type: 'text', text: 'This reply could not be displayed.' }],
            createdAt: new Date(),
            status: { type: 'incomplete', reason: 'error' }
          };
        }
        return {
          id: message?.id ?? `user-${Date.now()}`,
          role: 'user',
          content: [
            {
              type: 'text',
              text: typeof message?.content === 'string' ? message.content : ''
            }
          ],
          createdAt: new Date()
        };
      }
    },
    onNew,
    onEdit,
    onReload,
    onCancel,
    onRefetchThread,
    isRunning,
    isLoading,
    isSendDisabled: !sendEnabled || uploadBusy,
    adapters: { attachments: gatewayAttachmentAdapter, threadList },
    suggestions
  });

  return {
    runtime,
    messages,
    runState,
    isRunning,
    isLoading,
    loadError,
    updateMessage,
    retryLast,
    retryRound,
    sendText,
    notifyApprovalNeeded,
    resolveApproval,
    threadMeta
  };
}

export function GatewayRuntimeProvider({
  children,
  ...options
}: GatewayRuntimeOptions & { children: React.ReactNode }) {
  const { runtime } = useGatewayRuntime(options);
  return <AssistantRuntimeProvider runtime={runtime}>{children}</AssistantRuntimeProvider>;
}
