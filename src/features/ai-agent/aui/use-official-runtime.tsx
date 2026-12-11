'use client';

// Official assistant-ui + AI SDK runtime (DEFAULT ON).
//
// `useChatRuntime` from `@assistant-ui/ai-sdk` speaks the standard UIMessage
// protocol to the gateway's `/api/ai-chat/stream-v2` endpoint. Auth mirrors
// `gatewayFetch`: Bearer token when a gateway base URL is configured, plus
// the ambient `X-Org-Id`.
//
// Gating: this runtime is the default. Set `VITE_AGENT_OFFICIAL_RUNTIME=0`
// to fall back to the legacy `useGatewayRuntime` (custom SSE) — rollback
// hatch only, new work lands on the official path. Known gap vs legacy:
// workspace refresh happens on turn settle (not mid-stream).

import * as React from 'react';
import { AssistantChatTransport, useChatRuntime } from '@assistant-ui/ai-sdk';
import {
  AssistantRuntimeProvider,
  useAuiState,
  type AssistantRuntime,
  type SuggestionAdapter,
  type ThreadSuggestion
} from '@assistant-ui/react';
import type { UIMessage } from 'ai';
import { toast } from 'sonner';

import { gatewayApiUrl } from '@/lib/gateway-client';
import type { I18nKey } from '@/lib/i18n-keys';
import { gatewayAuthHeaders } from '../utils/api';
import { getCurrentLanguageCode } from '@/lib/i18n';
import { resolveMentions } from '../components/mention/mention-registry';
import { gatewayAttachmentAdapter } from './gateway-attachments';
import { threadMessagesToAgentMessages } from '../utils/official-seeds';
import { buildFollowupSuggestions } from './suggestions';
import { markRunStart } from '@/components/assistant-ui/elements/pending-run-timer';
import type { AgentMessage } from '../utils/types';

export const OFFICIAL_RUNTIME_ENABLED =
  typeof import.meta === 'undefined' ||
  (import.meta as unknown as { env?: Record<string, string | undefined> }).env
    ?.VITE_AGENT_OFFICIAL_RUNTIME !== '0';

async function authFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers);
  try {
    const auth = await gatewayAuthHeaders();
    auth.forEach((value: string, key: string) => {
      if (!headers.has(key)) headers.set(key, value);
    });
  } catch {
    // Fall through without auth — the gateway returns 401 either way.
  }
  if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  return fetch(input, { ...init, headers, cache: 'no-store' });
}

export interface OfficialRuntimeOptions {
  workspaceId: string;
  threadId: string | null;
  dashboardId?: string;
  modelId?: string;
  /** `false` gates sending (AI disabled / no model), mirroring legacy. */
  sendEnabled?: boolean;
  /** Thinking-strength override (P2 picker); undefined = gateway default. */
  reasoningEffort?: string;
  /** Text prepended to the user prompt (e.g. page-context blocks). */
  promptPrefix?: string;
  /** Title for a server-minted thread (rename customized pre-send). */
  resolveThreadTitle?: (prompt: string) => string;
  /** Welcome prompts on an empty thread (follow-ups derive from messages). */
  welcomeSuggestions?: ThreadSuggestion[];
  /** Translator for follow-up suggestion strings. */
  t?: (key: I18nKey) => string;
  /** Seed history for a freshly mounted thread (official `messageRepository`
   * prop, UIMessage format). Consumed exactly once per mount by the runtime's
   * own seeding effect — this is the ONLY path that populates a
   * `useChatRuntime` thread: `thread.import()` wipes the chat transcript
   * (unbound parts map to nothing) and `thread.reset()` is overwritten by
   * the empty chat state. Thread switching therefore remounts (see
   * `OfficialRuntimeScope` + an explicit remount generation); the same
   * `threadId` never re-seeds in place. */
  initialMessages?: UIMessage[];
  /** Fires when the gateway mints the thread server-side (first send). */
  onThreadCreated?: (threadId: string) => void;
  /** Fires when a turn starts streaming (mirrors legacy onSendStart). */
  onSendStart?: (threadId: string) => void;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Extract this turn's verified-upload refs from the outgoing user message. */
function outgoingAttachments(messages: UIMessage[]): Array<{ fileId: string; kind: string }> {
  const out: Array<{ fileId: string; kind: string }> = [];
  const lastUser = messages.findLast((m) => m.role === 'user');
  for (const part of lastUser?.parts ?? []) {
    if (!isObject(part) || part.type !== 'data-gateway-file' || !isObject(part.data)) continue;
    const data = part.data as { fileId?: unknown; kind?: unknown };
    if (typeof data.fileId === 'string' && data.fileId) {
      out.push({ fileId: data.fileId, kind: typeof data.kind === 'string' ? data.kind : 'other' });
    }
  }
  return out;
}

function lastUserText(messages: UIMessage[]): string {
  const lastUser = messages.findLast((m) => m.role === 'user');
  return (lastUser?.parts ?? [])
    .filter((p): p is { type: 'text'; text: string } => isObject(p) && p.type === 'text')
    .map((p) => (typeof p.text === 'string' ? p.text : ''))
    .join('\n');
}

function textLengthOf(message: UIMessage): number {
  return (message.parts ?? [])
    .filter((p): p is { type: 'text'; text: string } => isObject(p) && p.type === 'text')
    .reduce((sum, p) => sum + (typeof p.text === 'string' ? p.text.length : 0), 0);
}

/** Text of every text part, for suggestion shaping + mention resolving. */
function threadText(message: unknown): string {
  if (!isObject(message)) return '';
  const content = (message as { content?: unknown }).content;
  const parts = Array.isArray(content) ? content : (message as { parts?: unknown }).parts;
  if (!Array.isArray(parts)) return '';
  return parts
    .filter((p): p is { type: string; text: string } => isObject(p) && p.type === 'text')
    .map((p) => (typeof p.text === 'string' ? p.text : ''))
    .join('\n');
}

function toLiteMessage(message: unknown): AgentMessage {
  const m = isObject(message) ? message : {};
  const role = (m as { role?: unknown }).role === 'assistant' ? 'assistant' : 'user';
  const content = Array.isArray((m as { content?: unknown }).content)
    ? ((m as { content: unknown[] }).content as unknown[])
    : Array.isArray((m as { parts?: unknown }).parts)
      ? ((m as { parts: unknown[] }).parts as unknown[])
      : [];
  const toolNames = new Set<string>();
  let hasChart = false;
  for (const part of content) {
    if (!isObject(part)) continue;
    if (part.type === 'tool-call' && typeof part.toolName === 'string') {
      toolNames.add(part.toolName);
    }
    if (part.type === 'data' && part.name === 'chart') hasChart = true;
    if (part.type === 'data' && part.name === 'dashboard') toolNames.add('render_dashboard');
    if (part.type === 'data' && part.name === 'app') toolNames.add('render_app');
  }
  const status = isObject((m as { status?: unknown }).status)
    ? ((m as { status: { type?: unknown; reason?: unknown } }).status as {
        type?: unknown;
        reason?: unknown;
      })
    : null;
  const running = status?.type === 'running';
  const reason = typeof status?.reason === 'string' ? status.reason : undefined;
  return {
    id:
      typeof (m as { id?: unknown }).id === 'string'
        ? ((m as { id: string }).id as string)
        : 'lite',
    role: role as 'user' | 'assistant',
    content: threadText(message),
    createdAt: '',
    toolCalls: [...toolNames].map((name) => ({ id: name, name, status: 'complete' as const })),
    ...(hasChart ? { chartSpecs: [{ chartType: 'seeded', xAxis: '', yAxis: '' }] } : {}),
    ...(running
      ? { pending: true as const }
      : reason === 'cancelled'
        ? { cancelled: true as const }
        : reason === 'error'
          ? { error: true as const }
          : reason === 'other'
            ? { interrupted: true as const }
            : {})
  } as AgentMessage;
}

export function useOfficialRuntime(options: OfficialRuntimeOptions) {
  const { workspaceId, dashboardId, modelId } = options;
  const threadIdRef = React.useRef(options.threadId);
  threadIdRef.current = options.threadId;
  const metaRef = React.useRef({
    workspaceId,
    dashboardId,
    modelId,
    reasoningEffort: options.reasoningEffort,
    promptPrefix: options.promptPrefix,
    resolveThreadTitle: options.resolveThreadTitle
  });
  metaRef.current = {
    workspaceId,
    dashboardId,
    modelId,
    reasoningEffort: options.reasoningEffort,
    promptPrefix: options.promptPrefix,
    resolveThreadTitle: options.resolveThreadTitle
  };
  // One-shot envelope override for imperative sends (Dock preset prompts):
  // force-new thread, targeted thread, or replacement transcript. Consumed
  // by the next prepareSendMessagesRequest, then cleared.
  const sendOverrideRef = React.useRef<OfficialSendOverride | null>(null);
  const configRef = React.useRef({
    sendEnabled: options.sendEnabled,
    welcomeSuggestions: options.welcomeSuggestions,
    t: options.t,
    onThreadCreated: options.onThreadCreated,
    onSendStart: options.onSendStart
  });
  configRef.current = {
    sendEnabled: options.sendEnabled,
    welcomeSuggestions: options.welcomeSuggestions,
    t: options.t,
    onThreadCreated: options.onThreadCreated,
    onSendStart: options.onSendStart
  };

  // Edit detection for server-side truncation: an edit resend is shorter
  // than (or same-length-but-different from) the previous transcript, while
  // fresh turns and regenerations keep/grow it. Mirrors legacy onEdit's
  // keepMessageCount without touching the regenerate path.
  const lastSentRef = React.useRef<{ threadId: string | null; sig: string; length: number } | null>(
    null
  );

  const transport = React.useMemo(
    () =>
      new AssistantChatTransport({
        api: gatewayApiUrl('/api/ai-chat/stream-v2'),
        fetch: authFetch,
        // Inject the per-turn envelope the V2 endpoint expects alongside
        // the standard `{messages}` payload. Read through refs so the
        // transport identity stays stable across thread/model switches.
        prepareSendMessagesRequest: ({ messages }) => {
          // One-shot imperative override (Dock preset prompts): targeted
          // thread, forced-new transcript, or both. Consumed here.
          const override = sendOverrideRef.current;
          sendOverrideRef.current = null;
          const overrideThreadId =
            override && 'threadId' in override ? (override.threadId ?? null) : undefined;
          const effectiveThreadId =
            overrideThreadId !== undefined ? overrideThreadId : threadIdRef.current;
          let outgoing: UIMessage[] = messages as UIMessage[];
          if (override?.messages) {
            outgoing = override.messages;
          } else if (overrideThreadId === null) {
            // Force-new thread: fresh context only, like legacy
            // `threadIdOverride: null, history: []`.
            const lastUser = outgoing.findLast((m) => m.role === 'user');
            outgoing = lastUser ? [lastUser] : [];
          }
          // Server-side prompt prefix (page context): wire-only, the
          // displayed transcript keeps the raw prompt like legacy. Only
          // the last user turn carries it (regenerates re-prefix server-side
          // from the stored raw text, like the legacy path).
          const prefix = metaRef.current.promptPrefix ?? '';
          const withPrefix: UIMessage[] = prefix
            ? (() => {
                const next = [...outgoing];
                for (let i = next.length - 1; i >= 0; i--) {
                  if (next[i]!.role === 'user') {
                    const target = next[i]!;
                    next[i] = {
                      ...target,
                      parts: (target.parts ?? []).map((p) =>
                        isObject(p) && p.type === 'text' && typeof p.text === 'string'
                          ? { ...p, text: `${prefix}${p.text}` }
                          : p
                      )
                    };
                    break;
                  }
                }
                return next;
              })()
            : outgoing;
          const attachments = outgoingAttachments(withPrefix);
          const text = lastUserText(withPrefix);
          const mentions = resolveMentions(text);
          const sig = withPrefix.map((m) => `${m.id}:${m.role}:${textLengthOf(m)}`).join('|');
          const prev = lastSentRef.current;
          let keepMessageCount: number | undefined;
          if (!override && prev && prev.threadId === effectiveThreadId) {
            if (
              withPrefix.length < prev.length ||
              (withPrefix.length === prev.length && sig !== prev.sig)
            ) {
              // Edited turn: drop superseded server rows (the new user
              // message is persisted fresh, like the legacy path).
              keepMessageCount = Math.max(0, withPrefix.length - 1);
            }
          }
          lastSentRef.current = {
            threadId: effectiveThreadId,
            sig,
            length: withPrefix.length
          };
          // Stamp the pending-indicator clock at dispatch: the indicator
          // lives inside a message the runtime replaces later, so the clock
          // must not depend on component state (and must never inherit a
          // previous run's value).
          markRunStart();
          // Mirrors legacy onSendStart (session-ref tracking etc.).
          configRef.current.onSendStart?.(effectiveThreadId ?? '');
          hasSentRef.current = true;
          const resolveTitle = metaRef.current.resolveThreadTitle;
          return {
            body: {
              messages: withPrefix,
              threadId: effectiveThreadId,
              workspaceId: metaRef.current.workspaceId,
              ...(metaRef.current.dashboardId ? { dashboardId: metaRef.current.dashboardId } : {}),
              ...(metaRef.current.modelId ? { modelId: metaRef.current.modelId } : {}),
              ...(metaRef.current.reasoningEffort
                ? { reasoningEffort: metaRef.current.reasoningEffort }
                : {}),
              ...(effectiveThreadId === null && resolveTitle ? { title: resolveTitle(text) } : {}),
              ...(attachments.length ? { attachments } : {}),
              ...(mentions.length ? { mentions } : {}),
              ...(keepMessageCount !== undefined ? { keepMessageCount } : {}),
              locale: getCurrentLanguageCode()
            }
          };
        }
      }),
    []
  );

  // Follow-up suggestions shaped from the live thread (welcome prompts on
  // an empty thread), mirroring the legacy runtime's suggestion source.
  const suggestionAdapter = React.useMemo<SuggestionAdapter>(
    () => ({
      key: options.threadId ?? 'welcome',
      generate: async ({ messages }) => {
        const welcome = configRef.current.welcomeSuggestions ?? [];
        if (!messages.length) return welcome;
        const t = configRef.current.t ?? ((key: string) => key);
        return buildFollowupSuggestions(messages.map((m) => toLiteMessage(m)) as AgentMessage[], t);
      }
    }),
    // Rebuilt per thread; message changes flow through generate's argument.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [options.threadId]
  );

  // Seed identity is pinned, with ONE allowed transition: the first seed to
  // arrive for this mount, while nothing has been sent yet.
  //
  // Why not follow it: the turn-settle invalidation refetches the thread and
  // hands the mounted runtime a NEW repository identity. The core then
  // reconciles against that server snapshot — which does not yet include the
  // just-finished turn — and deletes the live messages. The transcript
  // collapsed by ~400px, the viewport re-anchored, and the thread appeared to
  // jump to the top and briefly re-paint the previous answer.
  //
  // Why not freeze outright: on first load the scope mounts before the seed
  // resolves, so the empty -> loaded transition is what seeds the thread.
  // After a send, that transition is exactly the bug above (the adopted
  // thread's seed lands mid-stream), so `hasSentRef` closes the door.
  const hasSentRef = React.useRef(false);
  const seedRef = React.useRef(options.initialMessages ?? []);
  const incomingSeed = options.initialMessages ?? [];
  if (!hasSentRef.current && seedRef.current.length === 0 && incomingSeed.length > 0) {
    seedRef.current = incomingSeed;
  }
  const initialSeed = seedRef.current;

  const messageRepository = React.useMemo(
    () =>
      initialSeed.length === 0
        ? undefined
        : {
            headId: initialSeed[initialSeed.length - 1]!.id,
            messages: initialSeed.map((message, index) => ({
              message,
              parentId: index === 0 ? null : initialSeed[index - 1]!.id
            }))
          },
    // Pinned for the life of the mount (see above).
    [initialSeed]
  );

  const runtime = useChatRuntime({
    transport,
    // History seed: linear parent-linked chain, consumed once per mount by
    // the runtime's own seeding effect (no seed = fresh welcome thread).
    // Prop changes on a mounted instance are ignored by design — thread
    // switches remount through a keyed `OfficialRuntimeScope` (explicit
    // generation bumped on user navigation only).
    ...(messageRepository ? { messageRepository } : {}),
    adapters: {
      attachments: gatewayAttachmentAdapter,
      suggestion: suggestionAdapter
    },
    isSendDisabled: configRef.current.sendEnabled === false
  });

  return { runtime, enabled: OFFICIAL_RUNTIME_ENABLED, sendOverrideRef };
}

/**
 * Convert persisted gateway records into the UIMessage seed rows the
 * official runtime consumes on fresh mounts (`messageRepository` prop).
 * Re-exported here so call sites keep a single aui import; the mapping
 * itself lives in `utils/official-seeds` next to the other history mappers.
 */
export { toSeedMessages as toSeedThreads } from '../utils/official-seeds';

/** Live handle to a mounted official runtime (for retry/append call sites
 * that live outside the provider). */
export interface OfficialRuntimeApi {
  runtime: AssistantRuntime;
  sendOverrideRef: React.MutableRefObject<OfficialSendOverride | null>;
}

/**
 * Mount boundary for the official runtime. Key it by an explicit remount
 * generation that callers bump on USER navigation only (sidebar select,
 * new chat, back/forward) — never on server-side thread adoption. Each
 * mount consumes its history seed once (the only seeding path
 * `useChatRuntime` honors); an adopted mount keeps rendering the live
 * turn while the transport already sends against the new id through refs.
 */
export function OfficialRuntimeScope({
  initialMessages,
  onApi,
  children,
  ...options
}: OfficialRuntimeOptions & {
  onApi?: (api: OfficialRuntimeApi | null) => void;
  children: React.ReactNode;
}): React.ReactElement {
  const { runtime, sendOverrideRef } = useOfficialRuntime({ ...options, initialMessages });
  const onApiRef = React.useRef(onApi);
  onApiRef.current = onApi;
  React.useEffect(() => {
    onApiRef.current?.({ runtime, sendOverrideRef });
    return () => {
      onApiRef.current?.(null);
    };
  }, [runtime, sendOverrideRef]);
  return <AssistantRuntimeProvider runtime={runtime}>{children}</AssistantRuntimeProvider>;
}

/**
 * One-shot envelope override for imperative sends (Dock preset prompts):
 * force-new thread, targeted thread, or replacement transcript. The hook
 * consumes it in the next prepareSendMessagesRequest.
 */
export interface OfficialSendOverride {
  /** Target thread id; null forces a fresh server-side thread. */
  threadId?: string | null;
  /** Replacement transcript; omitted sends the full live transcript. */
  messages?: UIMessage[];
}

/**
 * Reports live thread messages to the parent as `AgentMessage[]` (mapped
 * back into gateway terms) so Dock chrome that reads messages — context
 * checklist, export, fullscreen priming — keeps working on the official
 * runtime.
 */
export function OfficialMessagesBridge({
  onMessagesChange
}: {
  onMessagesChange: (messages: AgentMessage[]) => void;
}): React.ReactElement | null {
  const messages = useAuiState((s) => s.thread.messages);
  const ref = React.useRef(onMessagesChange);
  ref.current = onMessagesChange;
  React.useEffect(() => {
    try {
      ref.current(
        threadMessagesToAgentMessages(
          messages as unknown as Parameters<typeof threadMessagesToAgentMessages>[0]
        )
      );
    } catch {
      // A malformed part must never break the thread surface.
    }
  }, [messages]);
  return null;
}

/**
 * Reports the official runtime's running state to the parent (which lives
 * outside the provider). Lets the page reuse the same polling/settle logic
 * as the legacy path: usage refetch while running, workspace invalidation
 * when a turn settles.
 */
export function OfficialRunBridge({
  onRunningChange
}: {
  onRunningChange: (running: boolean) => void;
}): React.ReactElement | null {
  const isRunning = useAuiState((s) => s.thread.isRunning);
  const ref = React.useRef(onRunningChange);
  ref.current = onRunningChange;
  React.useEffect(() => {
    ref.current(isRunning);
  }, [isRunning]);
  return null;
}

/**
 * Consumes the gateway's live `data-*` parts: attachment fallback notes
 * surface as toasts (mirroring the legacy `status`-delta toasts), and the
 * server-minted thread id is adopted into the URL without a round trip.
 */
export function OfficialDataWatcher({
  threadId,
  onThreadCreated
}: {
  threadId: string | null;
  onThreadCreated?: (threadId: string) => void;
}): React.ReactElement | null {
  const snapshot = useAuiState((s) => {
    const out: Array<{ kind: 'status' | 'thread'; text?: string; id?: string }> = [];
    for (const message of s.thread.messages ?? []) {
      const content = (message as { content?: unknown }).content;
      if (!Array.isArray(content)) continue;
      for (const part of content) {
        if (!isObject(part) || part.type !== 'data' || typeof part.name !== 'string') continue;
        if (part.name === 'status' && isObject(part.data) && typeof part.data.status === 'string') {
          out.push({ kind: 'status', text: part.data.status });
        }
        if (
          part.name === 'thread' &&
          isObject(part.data) &&
          typeof part.data.threadId === 'string'
        ) {
          out.push({ kind: 'thread', id: part.data.threadId });
        }
      }
    }
    return JSON.stringify(out);
  });
  const seenRef = React.useRef(new Set<string>());
  const threadIdRef = React.useRef(threadId);
  threadIdRef.current = threadId;
  const createdRef = React.useRef(onThreadCreated);
  createdRef.current = onThreadCreated;
  React.useEffect(() => {
    for (const item of JSON.parse(snapshot) as Array<{
      kind: string;
      text?: string;
      id?: string;
    }>) {
      if (item.kind === 'status' && item.text && !seenRef.current.has(`status:${item.text}`)) {
        seenRef.current.add(`status:${item.text}`);
        // Same filter as the legacy path: attachment/vision notes toast,
        // generic progress ticks stay silent.
        if (!/attach|vision|10 ?MB/i.test(item.text)) continue;
        if (/needs a vision|exceeds|could not be|continuing|skipped/i.test(item.text)) {
          toast.warning(item.text);
        } else {
          toast.info(item.text);
        }
      }
      if (item.kind === 'thread' && item.id && !seenRef.current.has(`thread:${item.id}`)) {
        seenRef.current.add(`thread:${item.id}`);
        if (item.id !== threadIdRef.current) createdRef.current?.(item.id);
      }
    }
  }, [snapshot]);
  return null;
}
