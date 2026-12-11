import { DashboardDSLSchema } from '../dashboard/dsl.ts';
import { isSupersededByLaterValidCall } from './dashboard-card-select.ts';
import { AppSpecSchema } from '../app/spec.ts';
import { isSupersededByLaterValidAppCall } from './app-card-select.ts';
import type { UIMessage } from 'ai';
import type { AgentMessageRecord } from './api.ts';
import type { AgentAttachment } from './attachments.ts';
import type {
  AgentChartSpec,
  AgentCommentary,
  AgentMessage,
  AgentThinking,
  AgentToolCall
} from './types.ts';

/** Minimal structural view of an assistant-ui thread message — enough to
 * map live runtime messages back onto `AgentMessage` for panels that keep
 * working in gateway terms (context options, export, cache priming). */
export interface LiteThreadMessage {
  id?: unknown;
  role?: unknown;
  content?: unknown;
  parts?: unknown;
  status?: unknown;
  attachments?: unknown;
}

function partText(part: unknown): string {
  if (!isRecord(part) || part.type !== 'text') return '';
  return typeof part.text === 'string' ? part.text : '';
}

function partsOf(message: LiteThreadMessage): unknown[] {
  if (Array.isArray(message.parts)) return message.parts;
  if (Array.isArray(message.content)) return message.content;
  return [];
}

function attachmentsOf(message: LiteThreadMessage): AgentAttachment[] {
  if (!Array.isArray(message.attachments)) return [];
  const out: AgentAttachment[] = [];
  for (const attachment of message.attachments) {
    if (!isRecord(attachment)) continue;
    const content = Array.isArray(attachment.content) ? attachment.content : [];
    for (const part of content) {
      if (!isRecord(part) || part.type !== 'data' || part.name !== 'gateway-file') continue;
      const data = isRecord(part.data) ? part.data : {};
      if (typeof data.fileId !== 'string' || !data.fileId) continue;
      out.push({
        fileId: data.fileId,
        name: typeof attachment.name === 'string' ? attachment.name : data.fileId,
        mime: typeof attachment.contentType === 'string' ? attachment.contentType : '',
        sizeBytes: typeof data.sizeBytes === 'number' ? data.sizeBytes : 0,
        kind:
          data.kind === 'image' ||
          data.kind === 'document' ||
          data.kind === 'table' ||
          data.kind === 'audio'
            ? data.kind
            : 'other'
      });
    }
  }
  return out;
}

/**
 * Map live assistant-ui thread messages back onto `AgentMessage` so Dock
 * panels (context checklist, export, fullscreen priming) keep working in
 * gateway terms on the official runtime. Lossy by design: reasoning keeps
 * text only, tool calls keep name/args/result, chart specs keep the raw
 * DSL payload.
 */
export function threadMessagesToAgentMessages(messages: LiteThreadMessage[]): AgentMessage[] {
  const out: AgentMessage[] = [];
  for (const message of messages) {
    if (!isRecord(message)) continue;
    const role =
      message.role === 'assistant' ? 'assistant' : message.role === 'user' ? 'user' : null;
    if (!role) continue;
    const id = typeof message.id === 'string' ? message.id : `lite-${out.length}`;
    const parts = partsOf(message as LiteThreadMessage);
    const content = parts
      .map(partText)
      .filter((t) => t !== '')
      .join('\n');
    if (role === 'user') {
      out.push({
        id,
        role,
        content,
        createdAt: new Date().toISOString(),
        ...(attachmentsOf(message as LiteThreadMessage).length
          ? { attachments: attachmentsOf(message as LiteThreadMessage) }
          : {})
      });
      continue;
    }
    const toolCalls: AgentToolCall[] = [];
    const thinking: AgentThinking[] = [];
    const chartSpecs: AgentChartSpec[] = [];
    for (const part of parts) {
      if (!isRecord(part)) continue;
      if (part.type === 'reasoning' && typeof part.text === 'string' && part.text.trim()) {
        thinking.push({
          step: 0,
          text: part.text,
          status: part.state === 'streaming' ? 'streaming' : 'done'
        });
      } else if (
        (part.type === 'dynamic-tool' ||
          (typeof part.type === 'string' && part.type.startsWith('tool-'))) &&
        typeof part.toolName === 'string'
      ) {
        const state = typeof part.state === 'string' ? part.state : '';
        const args = isRecord(part.input) ? part.input : {};
        if (state === 'output-error') {
          toolCalls.push({
            id: typeof part.toolCallId === 'string' ? part.toolCallId : `${id}:${toolCalls.length}`,
            name: part.toolName,
            args,
            status: 'failed',
            error: typeof part.errorText === 'string' && part.errorText ? part.errorText : 'Failed.'
          });
        } else if (state === 'output-available' || state === 'output-denied') {
          toolCalls.push({
            id: typeof part.toolCallId === 'string' ? part.toolCallId : `${id}:${toolCalls.length}`,
            name: part.toolName,
            args,
            status: 'complete',
            result: (part as { output?: unknown }).output ?? null
          });
        } else {
          toolCalls.push({
            id: typeof part.toolCallId === 'string' ? part.toolCallId : `${id}:${toolCalls.length}`,
            name: part.toolName,
            args,
            status: 'pending'
          });
        }
      } else if (part.type === 'data' && part.name === 'chart' && isRecord(part.data)) {
        chartSpecs.push(part.data as unknown as AgentChartSpec);
      }
    }
    const status = isRecord((message as { status?: unknown }).status)
      ? ((message as { status: { type?: unknown; reason?: unknown } }).status as {
          type?: unknown;
          reason?: unknown;
        })
      : null;
    const statusType = typeof status?.type === 'string' ? status.type : '';
    const reason = typeof status?.reason === 'string' ? status.reason : '';
    out.push({
      id,
      role,
      content,
      createdAt: new Date().toISOString(),
      ...(thinking.length ? { thinking } : {}),
      ...(toolCalls.length ? { toolCalls } : {}),
      ...(chartSpecs.length ? { chartSpecs } : {}),
      ...(statusType === 'running'
        ? { pending: true as const }
        : reason === 'cancelled'
          ? { cancelled: true as const }
          : reason === 'error'
            ? { error: true as const }
            : statusType === 'incomplete'
              ? { interrupted: true as const }
              : {})
    });
  }
  return out;
}

/**
 * Pure history-mapping helpers shared by the official runtime path.
 * Deliberately dependency-free (relative imports only) so the node
 * unit suite can cover them; the `.tsx` runtime imports from here.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Map a persisted gateway message row onto the client `AgentMessage` shape.
 * Same null-entry filtering as the history loaders: one malformed entry
 * must never break the thread.
 */
export function agentRecordToMessage(record: AgentMessageRecord): AgentMessage {
  return {
    id: record.id,
    role: record.role,
    content: record.content ?? '',
    createdAt: record.createdAt,
    thinking: Array.isArray(record.thinking)
      ? (record.thinking.filter(isRecord) as AgentThinking[])
      : undefined,
    toolCalls: Array.isArray(record.toolCalls)
      ? (record.toolCalls.filter(isRecord) as AgentToolCall[])
      : undefined,
    commentary: Array.isArray(record.commentary)
      ? (record.commentary.filter(isRecord) as AgentCommentary[])
      : undefined,
    durationMs: typeof record.durationMs === 'number' ? record.durationMs : undefined,
    chartSpecs: Array.isArray(record.chartSpecs)
      ? (record.chartSpecs.filter(isRecord) as AgentChartSpec[])
      : undefined,
    attachments: Array.isArray(record.attachments)
      ? (record.attachments.filter(isRecord) as AgentAttachment[])
      : undefined
  };
}

/**
 * Full server-history seed: text + reasoning + tool + chart/dashboard
 * parts, mirroring the legacy `convertMessage` mapping so reloaded turns
 * render identically on both runtimes. Sources/citations are skipped (the
 * thread renders them as null anyway). User turns stay text-only: live
 * attachment pixels are resolved server-side per turn.
 */
export function toSeedMessages(messages: AgentMessage[]): UIMessage[] {
  return messages.map((message) => {
    if (message.role === 'user') {
      return {
        id: message.id,
        role: 'user' as const,
        parts: message.content ? [{ type: 'text' as const, text: message.content }] : []
      };
    }
    const parts: UIMessage['parts'] = [];
    // Rebuild the run chronologically, step by step: thinking, then that
    // step's public commentary, then that step's tool calls. The final answer
    // text trails everything, which is what lets the console classify
    // "commentary (folded) vs answer (visible)" after a reload.
    type SeedItem = { step: number | null; order: number; part: UIMessage['parts'][number] };
    const items: SeedItem[] = [];
    let order = 0;
    const stepOf = (value: unknown): number | null => {
      const step = isRecord(value) ? value.step : undefined;
      return typeof step === 'number' ? step : null;
    };
    for (const entry of message.thinking ?? []) {
      if (!isRecord(entry)) continue;
      const text = typeof entry.text === 'string' ? entry.text : '';
      if (!text.trim()) continue;
      items.push({
        step: stepOf(entry),
        order: order++,
        part: { type: 'reasoning', text, state: 'done' }
      });
    }
    for (const entry of message.commentary ?? []) {
      if (!isRecord(entry)) continue;
      const text = typeof entry.text === 'string' ? entry.text : '';
      if (!text.trim()) continue;
      items.push({ step: stepOf(entry), order: order++, part: { type: 'text', text } });
    }
    const toolCalls = (message.toolCalls ?? []).filter(isObjectRecord);
    for (const call of toolCalls) {
      if (call.name === 'render_dashboard') continue;
      const status = call.status === 'complete' ? 'output-available' : 'output-error';
      items.push({
        step: stepOf(call),
        order: order++,
        part: {
          type: 'dynamic-tool',
          toolName: typeof call.name === 'string' ? call.name : 'tool',
          toolCallId: typeof call.id === 'string' ? call.id : `seed-${order}`,
          ...(status === 'output-available'
            ? {
                state: status,
                input: isRecord(call.args) ? call.args : {},
                output: (call.result ?? call.summary ?? null) as unknown
              }
            : {
                state: status,
                input: isRecord(call.args) ? call.args : {},
                errorText: typeof call.error === 'string' && call.error ? call.error : 'Failed.'
              })
        } as UIMessage['parts'][number]
      });
    }
    // Unstepped rows (legacy history) trail the stepped ones, in stored order.
    items.sort((a, b) => {
      if (a.step === null && b.step === null) return a.order - b.order;
      if (a.step === null) return 1;
      if (b.step === null) return -1;
      return a.step - b.step || a.order - b.order;
    });
    for (const item of items) parts.push(item.part);
    if (message.content) parts.push({ type: 'text', text: message.content });
    for (const call of toolCalls) {
      if (call.name !== 'render_dashboard') continue;
      const raw = isRecord(call.result)
        ? ((call.result as Record<string, unknown>).dsl ??
          (isRecord(call.args) ? (call.args as Record<string, unknown>).dsl : undefined))
        : undefined;
      const parsed = DashboardDSLSchema.safeParse(raw);
      if (!parsed.success) continue;
      const callIndex = toolCalls.indexOf(call);
      const superseded = isSupersededByLaterValidCall(
        toolCalls as Parameters<typeof isSupersededByLaterValidCall>[0],
        callIndex
      );
      parts.push({
        type: 'data-dashboard',
        data: superseded ? { ...parsed.data, superseded: true } : parsed.data
      });
    }
    // Batch App-4: seed persisted render_app/patch_app calls as data-app
    // parts so reloaded threads render the terminal app card. The persisted
    // result already carries appId (convert.ts attaches it); seeds without
    // one still render (versions UI simply hides).
    for (const call of toolCalls) {
      if (call.name !== 'render_app' && call.name !== 'patch_app') continue;
      const raw = isRecord(call.result)
        ? ((call.result as Record<string, unknown>).spec ??
          (isRecord(call.args) ? (call.args as Record<string, unknown>).spec : undefined))
        : undefined;
      const parsed = AppSpecSchema.safeParse(raw);
      if (!parsed.success) continue;
      const callIndex = toolCalls.indexOf(call);
      const superseded = isSupersededByLaterValidAppCall(
        toolCalls as Parameters<typeof isSupersededByLaterValidAppCall>[0],
        callIndex
      );
      const resultAppId = isRecord(call.result)
        ? (call.result as Record<string, unknown>).appId
        : undefined;
      parts.push({
        type: 'data-app',
        data: {
          ...parsed.data,
          ...(typeof resultAppId === 'string' ? { appId: resultAppId } : {}),
          ...(superseded ? { superseded: true } : {})
        }
      });
    }
    for (const spec of (message.chartSpecs ?? []).filter(isRecord)) {
      parts.push({ type: 'data-chart', data: spec as unknown as Record<string, unknown> });
    }
    // Persisted turn duration (0057): the Run activity header reads
    // `metadata.timing.totalStreamTime`, which only the live runtime used to
    // provide — so a refreshed thread fell back to a bare "Completed" while
    // the live view said "Worked for 36s". Seeding the same metadata keeps
    // the label identical after a reload.
    const durationMs =
      typeof message.durationMs === 'number' && message.durationMs > 0 ? message.durationMs : null;
    return {
      id: message.id,
      role: 'assistant' as const,
      parts,
      ...(durationMs === null
        ? {}
        : { metadata: { timing: { streamStartTime: 0, totalStreamTime: durationMs } } })
    };
  });
}

function isObjectRecord(value: unknown): value is Record<string, unknown> & {
  id?: unknown;
  name?: unknown;
  status?: unknown;
  args?: unknown;
  result?: unknown;
  summary?: unknown;
  error?: unknown;
} {
  return isRecord(value);
}
