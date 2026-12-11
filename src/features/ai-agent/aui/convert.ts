'use client';

// Mapping between the console's own agent message model (`utils/types.ts`,
// persisted via the Gateway) and assistant-ui's `ThreadMessageLike`.
// The aui store keeps `AgentMessage[]` as the source of truth so the
// existing stream reducers, trace panel, and canvas keep working unchanged;
// `convertMessage` only translates at the render boundary.

import type { AppendMessage, ThreadMessageLike } from '@assistant-ui/react';

import { attachmentContentUrl, type AgentAttachment } from '../utils/attachments';
import type { AgentMessage, AgentToolCall } from '../utils/types';
import { DashboardDSLSchema } from '../dashboard/dsl';
import { isSupersededByLaterValidCall } from '../utils/dashboard-card-select';
import { AppSpecSchema } from '../app/spec';
import { isSupersededByLaterValidAppCall } from '../utils/app-card-select';

type AuiPart = Exclude<ThreadMessageLike['content'], string>[number];

type AuiSource = {
  sourceType: 'url' | 'document';
  title: string;
  url?: string;
};

/** Tools whose results identify a queryable data asset worth citing. */
const SOURCE_DB_TOOLS = new Set([
  'run_select_query',
  'run_query',
  'render_chart',
  'render_query_metric'
]);

/** Derive citation sources from one completed tool call (DB assets +
 * knowledge/document reads). Returns [] for anything not citable. */
function toolSources(call: AgentToolCall, workspaceId: string | undefined): AuiSource[] {
  if (call.status !== 'complete') return [];
  const result =
    call.result && typeof call.result === 'object' && !Array.isArray(call.result)
      ? (call.result as Record<string, unknown>)
      : null;

  if (call.name === 'search_knowledge') {
    const hits = result?.hits;
    if (!Array.isArray(hits)) return [];
    const out: AuiSource[] = [];
    for (const hit of hits.slice(0, 5)) {
      if (!hit || typeof hit !== 'object') continue;
      const record = hit as Record<string, unknown>;
      const title = typeof record.documentTitle === 'string' ? record.documentTitle : null;
      if (!title) continue;
      const section =
        typeof record.headingPath === 'string' && record.headingPath
          ? ` · ${record.headingPath}`
          : '';
      out.push({ sourceType: 'document', title: `${title}${section}` });
    }
    return out;
  }

  if (call.name === 'read_upload_document') {
    const file = result?.file;
    const record = file && typeof file === 'object' ? (file as Record<string, unknown>) : null;
    const name =
      (record && typeof record.name === 'string' && record.name) ||
      (typeof call.args?.name === 'string' && call.args.name) ||
      null;
    return name ? [{ sourceType: 'document', title: name }] : [];
  }

  if (SOURCE_DB_TOOLS.has(call.name)) {
    const args = call.args ?? {};
    const db = typeof args.database === 'string' && args.database ? args.database : null;
    const table = typeof args.table === 'string' && args.table ? args.table : null;
    const source =
      result?.source && typeof result.source === 'object' && !Array.isArray(result.source)
        ? (result.source as Record<string, unknown>)
        : null;
    const sourceName = typeof source?.name === 'string' && source.name ? source.name : null;
    const title = sourceName ?? (db && table ? `${db}.${table}` : (db ?? table));
    if (!title) return [];
    const url =
      workspaceId && db
        ? `/w/${workspaceId}/sql-editor?database=${encodeURIComponent(db)}`
        : undefined;
    return [{ sourceType: url ? 'url' : 'document', title, ...(url ? { url } : {}) }];
  }

  return [];
}

function toolCallToPart(call: AgentToolCall, messageCreatedAtMs: number | undefined): AuiPart {
  const args = call.args ?? {};
  // Official ToolFallback duration reads part.timing via useToolCallElapsed.
  // History only carries durationMs, so anchor it at the message timestamp
  // for a stable value; live runs converge on the next history load.
  const timing =
    typeof call.durationMs === 'number' && messageCreatedAtMs !== undefined
      ? {
          startedAt: messageCreatedAtMs - Math.max(0, call.durationMs),
          completedAt:
            call.status === 'complete' || call.status === 'failed' ? messageCreatedAtMs : undefined
        }
      : undefined;
  // Backend 'failed' maps to the Tool UI 'incomplete/error' state (red X +
  // error reason + retry). Without this every history row defaults to
  // complete and failures render as green checks.
  const failed = call.status === 'failed';
  const failureMessage = failed
    ? typeof call.error === 'string' && call.error
      ? call.error
      : (() => {
          const result = call.result;
          const message =
            isRecord(result) && typeof result.error === 'string' ? result.error : null;
          return message && message.trim() ? message.slice(0, 500) : null;
        })()
    : null;
  return {
    type: 'tool-call',
    toolCallId: call.id,
    toolName: call.name,
    args,
    argsText: JSON.stringify(args, null, 2),
    ...(timing ? { timing } : {}),
    ...(failed && failureMessage
      ? { status: { type: 'incomplete', reason: 'error', error: failureMessage } }
      : {}),
    // NOTE: missing results stay undefined (never null) — history rows
    // predate result persistence, and rendering an explicit "Result: null"
    // for them is pure noise. A genuinely null tool result is likewise
    // uninformative, so it renders nothing too.
    ...(call.status === 'complete' || call.status === 'failed'
      ? { result: call.result ?? call.summary ?? undefined, isError: call.status === 'failed' }
      : {})
  } as AuiPart;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function attachmentToAui(attachment: AgentAttachment): {
  attachment: NonNullable<ThreadMessageLike['attachments']>[number];
}['attachment'] {
  const safe = isRecord(attachment) ? attachment : ({} as Record<string, unknown>);
  const kind = (safe as { kind?: unknown }).kind;
  const fileId = (safe as { fileId?: unknown }).fileId;
  const name = (safe as { name?: unknown }).name;
  const mime = (safe as { mime?: unknown }).mime;
  const sizeBytes = (safe as { sizeBytes?: unknown }).sizeBytes;
  const pages = (safe as { pages?: unknown }).pages;
  const file = (safe as { file?: unknown }).file as File | undefined;
  const type = kind === 'image' ? ('image' as const) : ('document' as const);
  const base: Record<string, unknown> = {
    id: typeof fileId === 'string' ? fileId : '',
    name: typeof name === 'string' && name ? name : typeof fileId === 'string' ? fileId : '',
    type,
    contentType: typeof mime === 'string' ? mime : '',
    // Message attachments are settled rows: without an explicit `complete`
    // status the runtime keeps `status` undefined and every tile selector
    // reading `status.type` throws inside useSyncExternalStore, crashing the
    // whole thread right after send (the optimistic user message is the
    // first message-attachment render).
    status: { type: 'complete' },
    ...(file instanceof File ? { file } : {}),
    content:
      kind === 'image' && typeof fileId === 'string'
        ? [{ type: 'image', image: attachmentContentUrl(fileId) }]
        : []
  };
  // P2: surface gateway metadata through a plain `data` part named
  // `gateway-file` — the exact shape composer uploads produce in
  // gateway-attachments.ts `send()`, and the shape the attachment tile
  // (`useGatewayFileMeta`) and `auiAppendAttachments` read back. A previous
  // revision emitted `type: 'data-gateway-file'` here; core only passes
  // `data-*` prefixed types through its converter, anything else falls to
  // `?? part` passthrough, so history attachments diverged from composer
  // ones and `auiAppendAttachments` could not resolve them.
  const meta: unknown[] =
    typeof sizeBytes === 'number' || typeof pages === 'number'
      ? [
          {
            type: 'data',
            name: 'gateway-file',
            data: {
              fileId: typeof fileId === 'string' ? fileId : '',
              kind: typeof kind === 'string' ? kind : 'other',
              sizeBytes: typeof sizeBytes === 'number' ? sizeBytes : 0,
              pages: typeof pages === 'number' ? pages : null
            }
          }
        ]
      : [];
  return { ...base, content: [...(base.content as unknown[]), ...meta] } as unknown as NonNullable<
    ThreadMessageLike['attachments']
  >[number];
}

export function agentMessageToAui(
  message: AgentMessage,
  opts?: { workspaceId?: string }
): ThreadMessageLike {
  const createdAt = message.createdAtFull
    ? new Date(message.createdAtFull)
    : new Date(message.createdAt);
  // Persisted history can carry legacy/malformed rows (null entries inside
  // toolCalls/chartSpecs/thinking/attachments). Filter them here — one bad
  // entry must never white-screen the whole conversation inside
  // fromThreadMessageLike (which reads part.type unguarded).
  const attachments = (message.attachments ?? []).filter(isRecord) as AgentAttachment[];
  if (message.role === 'user') {
    return {
      id: message.id,
      role: 'user',
      content: [{ type: 'text', text: typeof message.content === 'string' ? message.content : '' }],
      createdAt,
      ...(attachments.length ? { attachments: attachments.map(attachmentToAui) } : {})
    };
  }

  const parts: AuiPart[] = [];
  // One reasoning part per thinking round so the official Reasoning group
  // shows per-step streaming state + duration (timing drives the
  // `Reasoning(12s)` label). Streaming entries omit completedAt, which keeps
  // the trigger in shimmer/blue state until thinking-done lands.
  const messageCreatedAtMs = Number.isNaN(createdAt.getTime()) ? undefined : createdAt.getTime();
  const thinkings = (message.thinking ?? []).filter(isRecord);
  const toolCalls = (message.toolCalls ?? []).filter(isRecord) as AgentToolCall[];
  // Unified chronological trace: thinking entries and (non-dashboard) tool
  // calls share gateway `step` ids. Emitting them interleaved by step —
  // thinking first within a step — lets GroupedParts coalesce everything
  // into one `group-trace` timeline instead of a reasoning block followed by
  // a tools block. Turns with no steps at all (legacy history) keep the old
  // reasoning-then-tools order; unstepped tools trail, mirroring the side
  // trace panel's buildTimeline.
  const stepOf = (item: unknown): number | undefined => {
    const step = (item as { step?: unknown }).step;
    return typeof step === 'number' ? step : undefined;
  };
  const tracePlan: Array<
    { kind: 'thinking'; entry: unknown } | { kind: 'tool'; call: AgentToolCall }
  > = [];
  {
    const stepped = new Set<number>();
    for (const entry of thinkings) {
      const step = stepOf(entry);
      if (step !== undefined) stepped.add(step);
    }
    for (const call of toolCalls) {
      if (
        call.name === 'render_dashboard' ||
        call.name === 'create_dashboard_from_spec' ||
        call.name === 'render_app' ||
        call.name === 'patch_app'
      )
        continue;
      const step = stepOf(call);
      if (step !== undefined) stepped.add(step);
    }
    if (stepped.size === 0) {
      for (const entry of thinkings) tracePlan.push({ kind: 'thinking', entry });
      for (const call of toolCalls) {
        if (
          call.name === 'render_dashboard' ||
          call.name === 'create_dashboard_from_spec' ||
          call.name === 'render_app' ||
          call.name === 'patch_app'
        )
          continue;
        tracePlan.push({ kind: 'tool', call });
      }
    } else {
      for (const entry of thinkings) {
        if (stepOf(entry) === undefined) tracePlan.push({ kind: 'thinking', entry });
      }
      for (const step of [...stepped].toSorted((a, b) => a - b)) {
        for (const entry of thinkings) {
          if (stepOf(entry) === step) tracePlan.push({ kind: 'thinking', entry });
        }
        for (const call of toolCalls) {
          if (
            call.name === 'render_dashboard' ||
            call.name === 'create_dashboard_from_spec' ||
            call.name === 'render_app' ||
            call.name === 'patch_app'
          )
            continue;
          if (stepOf(call) === step) tracePlan.push({ kind: 'tool', call });
        }
      }
      for (const call of toolCalls) {
        if (
          call.name === 'render_dashboard' ||
          call.name === 'create_dashboard_from_spec' ||
          call.name === 'render_app' ||
          call.name === 'patch_app'
        )
          continue;
        if (stepOf(call) === undefined) tracePlan.push({ kind: 'tool', call });
      }
    }
  }
  for (const item of tracePlan) {
    if (item.kind === 'thinking') {
      const entry = item.entry;
      const text = (entry as { text?: unknown }).text;
      const status = (entry as { status?: unknown }).status;
      const isStreaming = status === 'streaming';
      // Gateway-provided one-line summary (Claude-style trace title), when
      // the model emits one. assistant-ui carries it as the experimental
      // `unstable_summary` on reasoning parts; the thread renderer prefers
      // it over the frontend first-sentence heuristic.
      const summary = (entry as { summary?: unknown }).summary;
      const summaryText =
        typeof summary === 'string' && summary.trim() ? summary.trim() : undefined;
      // NOTE: text may be absent (gateway persists summaries, not full
      // thinking) — coerce first so `.trim()` below can never throw on a
      // history row. A missing-text crash here would blank the whole thread
      // on reload.
      const textStr = typeof text === 'string' ? text : '';
      if (!textStr.trim() && !isStreaming && !summaryText) continue;
      const startedAt =
        typeof (entry as { startedAt?: unknown }).startedAt === 'number'
          ? ((entry as { startedAt?: number }).startedAt as number)
          : messageCreatedAtMs;
      const completedAt =
        typeof (entry as { completedAt?: unknown }).completedAt === 'number'
          ? ((entry as { completedAt?: number }).completedAt as number)
          : status === 'done' || status === 'interrupted'
            ? messageCreatedAtMs
            : undefined;
      parts.push({
        type: 'reasoning',
        // Summary-only history rows (gateway persists summaries, not full
        // thinking) carry empty text — still emit the part so the timeline
        // keeps its title row; the renderer shows it statically.
        text: textStr,
        status: status === 'streaming' ? { type: 'running' } : { type: 'complete' },
        ...(summaryText ? { unstable_summary: summaryText } : {}),
        ...(startedAt !== undefined
          ? { timing: completedAt !== undefined ? { startedAt, completedAt } : { startedAt } }
          : {})
      } as AuiPart);
    } else {
      parts.push(toolCallToPart(item.call, messageCreatedAtMs));
    }
  }
  if (message.content) parts.push({ type: 'text', text: message.content } as AuiPart);
  // Citations: knowledge/document reads + queried DB assets surface as
  // official `source` parts (rendered as badges/cards by Sources). Deduped
  // across calls, capped so a tool-heavy answer can't flood the thread.
  {
    const seen = new Set<string>();
    let emitted = 0;
    for (const call of (message.toolCalls ?? []).filter(isRecord) as AgentToolCall[]) {
      if (emitted >= 6) break;
      for (const source of toolSources(call, opts?.workspaceId)) {
        if (emitted >= 6) break;
        const key = `${source.sourceType}|${source.title}|${source.url ?? ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        parts.push({
          type: 'source',
          id: `${call.id}:src:${emitted}`,
          sourceType: source.sourceType,
          title: source.title,
          ...(source.url ? { url: source.url } : {})
        } as AuiPart);
        emitted += 1;
      }
    }
  }
  // `render_dashboard` calls are excluded from the trace above: a valid DSL
  // surfaces as a `data/dashboard` part (summary card) after the answer
  // text, and the trace panel still reads the raw call from
  // message.toolCalls. Invalid dsl is dropped (the tool side already errored).
  for (const call of toolCalls) {
    if (call.name !== 'render_dashboard' && call.name !== 'create_dashboard_from_spec') continue;
    // Prefer the server-resolved DSL (section queries executed, data
    // embedded) over the input args; fall back to args for older turns.
    // Unknown keys (`query`, `error`) are stripped by the schema parse.
    const raw = (call.result as { dsl?: unknown } | undefined)?.dsl ?? call.args?.dsl;
    const parsed = DashboardDSLSchema.safeParse(raw);
    if (parsed.success) {
      // One answer may render several dashboards (the agent re-renders to
      // fix mistakes — only the last VALID one is current). Mark earlier
      // ones superseded so the thread renders them collapsed instead of
      // showing stale boards next to the fix. A failed later call does not
      // supersede (shared rule in dashboard-card-select.ts).
      const callIndex = (message.toolCalls ?? []).indexOf(call);
      const superseded = isSupersededByLaterValidCall(
        (message.toolCalls ?? []) as AgentToolCall[],
        callIndex
      );
      parts.push({
        type: 'data',
        name: 'dashboard',
        data: superseded ? { ...parsed.data, superseded: true } : parsed.data
      } as AuiPart);
    }
  }
  for (const spec of (message.chartSpecs ?? []).filter(isRecord)) {
    parts.push({ type: 'data', name: 'chart', data: spec } as AuiPart);
  }
  // `render_app` / `patch_app` calls are excluded from the trace above: a
  // valid spec surfaces as a `data/app` part (terminal app card) after the
  // answer text, and the trace panel still reads the raw call from
  // message.toolCalls. Invalid specs are dropped (the tool side errored).
  for (const call of toolCalls) {
    if (call.name !== 'render_app' && call.name !== 'patch_app') continue;
    // Prefer the server-resolved spec (validated + persisted) over the
    // input args; fall back to args for older turns.
    const raw =
      ((call.result as { spec?: unknown } | undefined)?.spec as unknown) ??
      ((call.args as { spec?: unknown } | undefined)?.spec as unknown);
    const parsed = AppSpecSchema.safeParse(raw);
    if (parsed.success) {
      // One answer may render several apps (the agent re-renders to fix
      // mistakes — only the last VALID one is current). Mark earlier ones
      // superseded so the thread renders them collapsed instead of showing
      // stale apps next to the fix. A failed later call does not supersede
      // (shared rule in app-card-select.ts).
      const callIndex = (message.toolCalls ?? []).indexOf(call);
      const superseded = isSupersededByLaterValidAppCall(
        (message.toolCalls ?? []) as AgentToolCall[],
        callIndex
      );
      // zod strips unknown keys, so re-attach the persisted app id for
      // version navigation (the card reads it, the spec validator ignores it).
      const resultAppId = (call.result as { appId?: unknown } | undefined)?.appId;
      const appId = typeof resultAppId === 'string' ? resultAppId : undefined;
      parts.push({
        type: 'data',
        name: 'app',
        data: {
          ...parsed.data,
          ...(appId ? { appId } : {}),
          ...(superseded ? { superseded: true } : {})
        }
      } as AuiPart);
    }
  }

  const status = message.pending
    ? { type: 'running' as const }
    : message.cancelled
      ? { type: 'incomplete' as const, reason: 'cancelled' as const }
      : message.error
        ? { type: 'incomplete' as const, reason: 'error' as const }
        : message.interrupted
          ? { type: 'incomplete' as const, reason: 'other' as const }
          : { type: 'complete' as const, reason: 'stop' as const };

  // Client-measured stream timing for the official useMessageTiming hook
  // (message-timing badge + hover tooltip). Only present once a run
  // settles; history rows never carry it.
  const timing = message.streamTiming;
  const totalStreamTime =
    timing !== undefined ? Math.max(0, timing.completedAt - timing.startedAt) : undefined;
  // Prefer the gateway-reported usage; fall back to the official client-side
  // estimate (1 token ≈ 4 chars of answer text) so Speed doesn't randomly
  // disappear when a run settles without a usage delta (e.g. interrupted).
  const outputTokens =
    timing?.outputTokens ??
    (message.content.trim() ? Math.max(1, Math.round(message.content.length / 4)) : undefined);
  return {
    id: message.id,
    role: 'assistant',
    content: parts,
    createdAt,
    status,
    ...(timing !== undefined && totalStreamTime !== undefined
      ? {
          metadata: {
            timing: {
              streamStartTime: timing.startedAt,
              ...(timing.firstTokenAt !== undefined
                ? { firstTokenTime: Math.max(0, timing.firstTokenAt - timing.startedAt) }
                : {}),
              totalStreamTime,
              ...(typeof outputTokens === 'number'
                ? {
                    tokenCount: outputTokens,
                    ...(totalStreamTime > 0
                      ? { tokensPerSecond: outputTokens / (totalStreamTime / 1000) }
                      : {})
                  }
                : {}),
              toolCallCount: (message.toolCalls ?? []).filter(isRecord).length,
              totalChunks: timing.chunks
            }
          }
        }
      : {})
  };
}

/** Plain text of an outgoing composer message (for the Gateway `message` field). */
export function auiAppendText(message: AppendMessage): string {
  // Defensive: composer content is renderer-owned; a single malformed entry
  // must not throw inside the send path (core reads `part.type` unguarded in
  // fromThreadMessageLike, so anything we touch here gets the same guard).
  const content = Array.isArray(message?.content) ? message.content : [];
  const part = content.find(
    (entry): entry is Extract<(typeof content)[number], { type: 'text' }> =>
      !!entry && typeof entry === 'object' && (entry as { type?: unknown }).type === 'text'
  );
  const text = (part as { text?: unknown } | undefined)?.text;
  return typeof text === 'string' ? text : '';
}

export interface AuiOutgoingAttachment {
  fileId: string;
  kind: string;
  file?: File;
  name?: string;
  mime?: string;
}

/** Gateway `{fileId, kind}` refs carried on composer attachments via `data/gateway-file` parts. */
export function auiAppendAttachments(message: AppendMessage): AuiOutgoingAttachment[] {
  const out: AuiOutgoingAttachment[] = [];
  // Defensive: attachment slots and their content parts are runtime-owned
  // (pending/uploading tiles recycle them). Skip non-object entries instead
  // of throwing on `part.type` — a throw here surfaces as the
  // `Cannot read properties of undefined (reading 'type')` white-screen.
  for (const attachment of message?.attachments ?? []) {
    if (!attachment || typeof attachment !== 'object') continue;
    const content = Array.isArray(attachment.content) ? attachment.content : [];
    for (const part of content) {
      if (!part || typeof part !== 'object') continue;
      if (part.type === 'data' && (part as { name?: unknown }).name === 'gateway-file') {
        const data = (part as { data?: { fileId?: unknown; kind?: unknown } }).data;
        if (data && typeof data.fileId === 'string' && data.fileId) {
          const file = (attachment as { file?: unknown }).file as File | undefined;
          const name = (attachment as { name?: unknown }).name as string | undefined;
          const mime = (attachment as { contentType?: unknown }).contentType as string | undefined;
          out.push({
            fileId: data.fileId,
            kind: typeof data.kind === 'string' ? data.kind : 'other',
            ...(file ? { file } : {}),
            ...(name ? { name } : {}),
            ...(mime ? { mime } : {})
          });
        }
      }
    }
  }
  return out;
}
