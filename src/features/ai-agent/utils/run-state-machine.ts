import type { AgentStreamDelta } from './api.ts';
import type { AgentMessage, AgentThinking } from './types.ts';
import {
  completeToolCallById,
  createPendingToolCall,
  markPendingToolCallsFailed
} from './stream-reducers.ts';

/**
 * Explicit run state machine for the Gateway runtime
 * (`aui/use-gateway-runtime.tsx`).
 *
 * Replaces the previous `isRunning` / `isLoading` / `loadError` boolean trio
 * (which could represent impossible combinations such as "loading AND
 * failed") with one discriminated union. All transitions are pure and total:
 * unknown or out-of-order events return the state unchanged, so a late
 * history response can never clobber an in-flight stream.
 *
 * `awaiting-approval` is reserved for the gateway approval gate (a tool call
 * whose assistant-ui part reports `requires-action`). No gateway tool requests
 * approval today, so the driver exposes `notifyApprovalNeeded` as the entry
 * point; the transitions are covered by unit tests ahead of the protocol.
 */

export type RunState =
  | { status: 'idle' }
  | { status: 'preparing' }
  | { status: 'loading-history'; threadId: string }
  | { status: 'streaming'; threadId: string }
  | { status: 'awaiting-approval'; threadId: string; toolId: string; toolName?: string }
  | { status: 'failed'; threadId: string | null; error: string }
  | { status: 'cancelled'; threadId: string | null };

export type RunEvent =
  | { type: 'PREPARE' }
  | { type: 'LOAD_START'; threadId: string }
  | { type: 'LOAD_SUCCESS' }
  | { type: 'LOAD_ERROR'; error: string }
  | { type: 'STREAM_START'; threadId: string }
  | { type: 'STREAM_DONE' }
  | { type: 'STREAM_ERROR'; error: string }
  | { type: 'STREAM_ABORT' }
  | { type: 'APPROVAL_REQUESTED'; toolId: string; toolName?: string }
  | { type: 'APPROVAL_RESOLVED'; approved: boolean }
  | { type: 'RESET' };

export const initialRunState: RunState = { status: 'idle' };

export function runTransition(state: RunState, event: RunEvent): RunState {
  switch (event.type) {
    case 'RESET':
      return { status: 'idle' };
    case 'PREPARE':
      // Send pressed, thread not ensured yet (creation round-trip). Marks the
      // run active so the composer swaps to Cancel before the stream starts.
      if (state.status === 'idle' || state.status === 'failed' || state.status === 'cancelled') {
        return { status: 'preparing' };
      }
      return state;
    case 'LOAD_START':
      // A load only makes sense from rest (or over a settled failure); it
      // never interrupts an in-flight stream — the driver guards that with
      // streamingThreadRef, and the machine agrees.
      if (state.status === 'idle' || state.status === 'failed' || state.status === 'cancelled') {
        return { status: 'loading-history', threadId: event.threadId };
      }
      return state;
    case 'LOAD_SUCCESS':
      if (state.status === 'loading-history') return { status: 'idle' };
      return state;
    case 'LOAD_ERROR':
      if (state.status === 'loading-history') {
        return { status: 'failed', threadId: state.threadId, error: event.error };
      }
      return state;
    case 'STREAM_START':
      // Starting a stream supersedes loading/history-failure/cancel states.
      // It never fires while another stream owns the runtime (the driver
      // serializes sends through abortRef/sendingRef).
      if (state.status !== 'streaming' && state.status !== 'awaiting-approval') {
        return { status: 'streaming', threadId: event.threadId };
      }
      return state;
    case 'STREAM_DONE':
      if (
        state.status === 'streaming' ||
        state.status === 'awaiting-approval' ||
        state.status === 'preparing'
      ) {
        return { status: 'idle' };
      }
      return state;
    case 'STREAM_ERROR':
      if (
        state.status === 'streaming' ||
        state.status === 'awaiting-approval' ||
        state.status === 'preparing'
      ) {
        return {
          status: 'failed',
          threadId: state.status === 'preparing' ? null : state.threadId,
          error: event.error
        };
      }
      return state;
    case 'STREAM_ABORT':
      if (
        state.status === 'streaming' ||
        state.status === 'awaiting-approval' ||
        state.status === 'preparing'
      ) {
        return {
          status: 'cancelled',
          threadId: state.status === 'preparing' ? null : state.threadId
        };
      }
      return state;
    case 'APPROVAL_REQUESTED':
      if (state.status === 'streaming') {
        return {
          status: 'awaiting-approval',
          threadId: state.threadId,
          toolId: event.toolId,
          ...(event.toolName !== undefined ? { toolName: event.toolName } : {})
        };
      }
      return state;
    case 'APPROVAL_RESOLVED':
      if (state.status === 'awaiting-approval') {
        // Denying an approval ends the turn; approving resumes streaming.
        return event.approved
          ? { status: 'streaming', threadId: state.threadId }
          : { status: 'cancelled', threadId: state.threadId };
      }
      return state;
    default:
      return state;
  }
}

/** Runtime-facing projections (kept for the assistant-ui adapter). */
export function isRunActive(state: RunState): boolean {
  return (
    state.status === 'preparing' ||
    state.status === 'streaming' ||
    state.status === 'awaiting-approval'
  );
}

export function isRunLoading(state: RunState): boolean {
  return state.status === 'loading-history';
}

export function runError(state: RunState): string | null {
  return state.status === 'failed' ? state.error : null;
}

// ---------------------------------------------------------------------------
// Pure stream-delta fold. The driver (`streamInto`) applies the returned
// message patch via setMessages and executes the returned effects (toasts,
// query invalidations, thrown stream errors). Previously this switch lived
// inline in the hook where it could not be unit-tested.
// ---------------------------------------------------------------------------

/** Side effects the thin driver performs after applying the message patch. */
export type RunEffect =
  | { type: 'toast'; level: 'info' | 'warning'; text: string }
  | { type: 'invalidate-models' }
  | { type: 'invalidate-usage' }
  | { type: 'workspace-item'; itemType: string; refId: string; itemId?: string }
  | { type: 'stream-error'; error: string };

export interface FoldedDelta {
  message: AgentMessage;
  effects: RunEffect[];
}

const MODEL_WRITER_TOOLS = new Set(['define_model', 'define_metric', 'define_relationship']);

/**
 * Attachment/vision status notes the gateway pushes as `status` deltas.
 * Null = generic progress tick ('Working…', 'Still running…') — silent.
 */
export function attachmentStatusToast(
  delta: Pick<AgentStreamDelta, 'type' | 'status'>
): { level: 'info' | 'warning'; text: string } | null {
  if (delta.type !== 'status') return null;
  const text = typeof delta.status === 'string' ? delta.status.trim() : '';
  if (!text || !/attach|vision|10 ?MB/i.test(text)) return null;
  if (/needs a vision|exceeds|could not be|continuing|skipped/i.test(text)) {
    return { level: 'warning', text };
  }
  return { level: 'info', text };
}

export function appendThinkingText(
  list: AgentThinking[] | undefined,
  step: number | undefined,
  text: string
): AgentThinking[] {
  const next = [...(list ?? [])];
  const targetStep = step ?? (next.length > 0 ? next[next.length - 1].step : 0);
  const existing = next.find((entry) => entry.step === targetStep && entry.status === 'streaming');
  if (existing) {
    existing.text += text;
  } else {
    next.push({ step: targetStep, text, status: 'streaming', startedAt: Date.now() });
  }
  return next;
}

export function completeThinkingStep(
  list: AgentThinking[] | undefined,
  step: number | undefined,
  summary?: string | undefined
): AgentThinking[] {
  const now = Date.now();
  const clean = typeof summary === 'string' && summary.trim() ? summary.trim() : undefined;
  return (list ?? []).map((entry) =>
    step === undefined || entry.step === step
      ? {
          ...entry,
          status: 'done' as const,
          startedAt: entry.startedAt ?? now,
          completedAt: entry.completedAt ?? now,
          ...(clean !== undefined ? { summary: clean } : {})
        }
      : entry
  );
}

export function applyThinkingSummary(
  list: AgentThinking[] | undefined,
  step: number | undefined,
  summary: unknown
): AgentThinking[] | undefined {
  if (typeof summary !== 'string' || !summary.trim()) return list;
  const clean = summary.trim();
  let changed = false;
  const next = (list ?? []).map((entry) =>
    step !== undefined && entry.step === step && entry.summary !== clean
      ? ((changed = true), { ...entry, summary: clean })
      : entry
  );
  return changed ? next : list;
}

export function markThinkingInterrupted(list: AgentThinking[] | undefined): AgentThinking[] {
  const now = Date.now();
  return (list ?? []).map((entry) =>
    entry.status === 'streaming'
      ? { ...entry, status: 'interrupted' as const, completedAt: entry.completedAt ?? now }
      : entry
  );
}

/**
 * Fold one SSE delta into the in-flight assistant message. Pure: message in,
 * patched message + declarative effects out. The driver owns toasts,
 * invalidations and the `throw` that aborts the stream on `error` deltas.
 */
export function foldStreamDelta(message: AgentMessage, delta: AgentStreamDelta): FoldedDelta {
  const effects: RunEffect[] = [];
  switch (delta.type) {
    case 'status': {
      const toast = attachmentStatusToast(delta);
      if (toast) effects.push({ type: 'toast', level: toast.level, text: toast.text });
      return { message, effects };
    }
    case 'text-delta':
      return {
        message: { ...message, content: message.content + (delta.text ?? ''), pending: false },
        effects
      };
    case 'thinking-delta':
      return {
        message: {
          ...message,
          thinking: appendThinkingText(message.thinking, delta.step, delta.text ?? '')
        },
        effects
      };
    case 'thinking-done':
      return {
        message: {
          ...message,
          thinking: completeThinkingStep(message.thinking, delta.step, delta.summary ?? undefined)
        },
        effects
      };
    case 'thinking-summary':
      return {
        message: {
          ...message,
          thinking: applyThinkingSummary(message.thinking, delta.step, delta.summary)
        },
        effects
      };
    case 'tool-call':
      return {
        message: {
          ...message,
          toolCalls: [
            ...(message.toolCalls ?? []),
            createPendingToolCall(
              delta.tool ?? 'tool',
              delta.args,
              message.toolCalls?.length ?? 0,
              delta.step,
              delta.toolCallId
            )
          ]
        },
        effects
      };
    case 'tool-complete': {
      if (delta.tool !== undefined && MODEL_WRITER_TOOLS.has(delta.tool)) {
        effects.push({ type: 'invalidate-models' });
      }
      return {
        message: {
          ...message,
          toolCalls: completeToolCallById(
            message.toolCalls,
            typeof delta.toolCallId === 'string' ? delta.toolCallId : undefined,
            delta.tool ?? 'tool',
            delta.step,
            { summary: delta.summary ?? null, result: delta.result }
          )
        },
        effects
      };
    }
    case 'chart-data':
      return {
        message: delta.chartSpec
          ? { ...message, chartSpecs: [...(message.chartSpecs ?? []), delta.chartSpec] }
          : message,
        effects
      };
    case 'usage':
      effects.push({ type: 'invalidate-usage' });
      return { message, effects };
    case 'workspace_item_added': {
      if (typeof delta.itemType === 'string' && typeof delta.refId === 'string') {
        effects.push({
          type: 'workspace-item',
          itemType: delta.itemType,
          refId: delta.refId,
          ...(delta.itemId !== undefined ? { itemId: delta.itemId } : {})
        });
      }
      return { message, effects };
    }
    case 'error': {
      const failed = markPendingToolCallsFailed(
        message.toolCalls,
        delta.error ?? 'Request failed.'
      );
      effects.push({ type: 'stream-error', error: delta.error ?? 'Request failed.' });
      return {
        message: {
          ...message,
          toolCalls: failed,
          thinking: markThinkingInterrupted(message.thinking),
          pending: false,
          error: true,
          content: message.content || (delta.error ?? 'Request failed.')
        },
        effects
      };
    }
    default:
      return { message, effects };
  }
}
