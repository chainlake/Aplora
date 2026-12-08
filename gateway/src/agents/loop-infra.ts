import type { AgentToolCategory } from './tools';
import type { TokenUsage } from './model-factory';

/**
 * Framework-neutral loop infrastructure. Quotas, audit shapes, the
 * DeltaBatcher, heartbeats, ledger and diag collectors shared by the
 * ReAct loop.
 */

export const MAX_AGENT_STEPS = 24;
export const MAX_CONVERGE_ROUNDS = 3;

export interface AgentLoopStepState {
  current: number;
}

export interface AgentLoopResult {
  finalAnswer: string;
  usages: TokenUsage[];
  /** Public commentary between tool steps (everything that is not the final
   * answer), step-tagged for deterministic history ordering. */
  commentary: AgentCommentaryRecord[];
}

/**
 * One thinking round of a turn, collected by the ReAct loop for
 * persistence. Only rounds that produced a model `summary` are recorded —
 * full thinking text is deliberately NOT persisted (tens of KB per step;
 * history stays snappy and the console only needs titles for past turns).
 * Shape mirrors the console's `AgentThinking` ({step, summary}).
 */
export interface AgentThinkingRecord {
  step: number;
  summary: string;
}

/**
 * Public commentary of one tool step: the model's user-visible text while it
 * still had work to do ("Let me check the schema first…"). Persisted apart
 * from the final answer so history rebuilds the same Run activity the live
 * stream showed (commentary + tools folded, answer always visible).
 */
export interface AgentCommentaryRecord {
  step: number;
  text: string;
}

// ---------------------------------------------------------------------------
// Diagnostic timing (AGENT_DIAG gate)
// ---------------------------------------------------------------------------

export type FetchDiag = {
  bodyBefore_bytes: number;
  bodyAfter_bytes: number;
  /** Duration of JSON.parse — synchronous, no await inside */
  parse_ms: number;
  /** Duration of ledger.apply — synchronous, no await inside */
  apply_ms: number;
  /** Duration of JSON.stringify — synchronous, no await inside */
  stringify_ms: number;
  /** parse + apply + stringify as one uninterrupted synchronous block */
  syncBlock_ms: number;
};

export type ToolResultDiag = {
  toolName: string;
  result_bytes: number;
  /** Duration of JSON.stringify(result) — synchronous, no await inside */
  stringify_ms: number;
};

export type ChunkStats = {
  count: number;
  /** Sum of all per-chunk sync-body durations (no await inside each body) */
  totalSync_ms: number;
  /** Slowest single chunk body */
  maxSync_ms: number;
};

export type StepDiag = {
  step: number;
  /** Populated by reasoningAwareFetch, once per API call = once per step */
  fetch?: FetchDiag;
  toolResults: ToolResultDiag[];
  /** Per-chunk sync-body timing across the for-await loop */
  chunks?: ChunkStats;
};


export const DEFAULT_NAV_TOOL_LIMIT = 20;
// Single budget for every turn: a 5-chart dashboard + filter needs ~24 data
// queries (observed live), so 16 starved those turns before compose/filter.
// Tunable without a code change via AGENT_SUBSTANTIVE_TOOL_LIMIT.
export const DEFAULT_SUBSTANTIVE_TOOL_LIMIT = 28;



// Coalescing window for forwarding SSE deltas: chunks arriving within one
// window are merged into a single processing pass / single emit instead of one
// emit per upstream chunk.
export const DELTA_BATCH_MS = 40;



export function quotaExhaustedResult(category: AgentToolCategory, used: number, limit: number): Record<string, unknown> {
  const label = category === 'substantive' ? 'Data query' : 'Navigation';
  return {
    error: `${label} tool quota exhausted (${used}/${limit} successful calls used). You may not call ${category} tools again. Based on the information you already have, provide your final answer now without further tool calls.`,
    quotaExceeded: true,
    category
  };
}



export class DeltaBatcher {
  private reasoning = '';
  private content = '';
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly windowMs: number,
    private readonly onFlush: (reasoning: string, content: string) => void
  ) {}

  push(reasoning: string, content: string): void {
    if (reasoning) this.reasoning += reasoning;
    if (content) this.content += content;
    if (this.timer === null) {
      this.timer = setTimeout(() => this.flush(), this.windowMs);
    }
  }

  flush(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.reasoning && !this.content) return;
    const reasoning = this.reasoning;
    const content = this.content;
    this.reasoning = '';
    this.content = '';
    this.onFlush(reasoning, content);
  }
}



export class DiagCollector {
  readonly steps: StepDiag[] = [];

  get current(): StepDiag | undefined { return this.steps[this.steps.length - 1]; }

  beginStep(step: number): void {
    this.steps.push({ step, toolResults: [] });
  }

  recordFetch(d: FetchDiag): void {
    if (this.current) this.current.fetch = d;
  }

  recordToolResult(d: ToolResultDiag): void {
    this.current?.toolResults.push(d);
  }

  recordChunk(ms: number): void {
    if (!this.current) return;
    const c = this.current.chunks;
    if (c) {
      c.count += 1;
      c.totalSync_ms += ms;
      if (ms > c.maxSync_ms) c.maxSync_ms = ms;
    } else {
      this.current.chunks = { count: 1, totalSync_ms: ms, maxSync_ms: ms };
    }
  }

  stepSummary(s: StepDiag): Record<string, unknown> {
    const toolBytes = s.toolResults.reduce((a, t) => a + t.result_bytes, 0);
    const toolMs = s.toolResults.reduce((a, t) => a + t.stringify_ms, 0);
    const avgChunkSync = s.chunks && s.chunks.count > 0
      ? s.chunks.totalSync_ms / s.chunks.count
      : null;
    return {
      step: s.step,
      fetch_bodyBefore_bytes: s.fetch?.bodyBefore_bytes ?? null,
      fetch_bodyAfter_bytes: s.fetch?.bodyAfter_bytes ?? null,
      fetch_parse_ms: s.fetch?.parse_ms ?? null,
      fetch_apply_ms: s.fetch?.apply_ms ?? null,
      fetch_stringify_ms: s.fetch?.stringify_ms ?? null,
      /** The single uninterrupted synchronous block in reasoningAwareFetch */
      fetch_syncBlock_ms: s.fetch?.syncBlock_ms ?? null,
      toolResults_count: s.toolResults.length,
      toolResults_totalBytes: toolBytes,
      toolResults_stringify_ms: toolMs,
      /** Longest uninterrupted sync segment across the whole step */
      longestSyncSegment_ms: Math.max(s.fetch?.syncBlock_ms ?? 0, ...s.toolResults.map(t => t.stringify_ms)),
      /** Chunk iteration: sync body time per chunk (between consecutive awaits) */
      chunks_count: s.chunks?.count ?? null,
      chunks_totalSync_ms: s.chunks ? +s.chunks.totalSync_ms.toFixed(4) : null,
      chunks_maxSync_ms: s.chunks ? +s.chunks.maxSync_ms.toFixed(4) : null,
      chunks_avgSync_ms: avgChunkSync !== null ? +avgChunkSync.toFixed(4) : null,
    };
  }
}



export class ReasoningLedger {
  private readonly byToolCallId = new Map<string, string>();

  record(toolCallIds: string[], reasoning: string): void {
    if (!reasoning) return;
    for (const id of toolCallIds) {
      if (id) this.byToolCallId.set(id, reasoning);
    }
  }

  apply(messages: unknown[]): unknown[] {
    return messages.map((message) => {
      if (!message || typeof message !== 'object') return message;
      const item = message as { role?: unknown; tool_calls?: unknown; reasoning_content?: unknown };
      if (item.role !== 'assistant' || !Array.isArray(item.tool_calls)) return message;
      if (typeof item.reasoning_content === 'string' && item.reasoning_content) return message;
      const toolCallIds = item.tool_calls
        .map((call) => (call && typeof call === 'object' ? (call as { id?: unknown }).id : undefined))
        .filter((id): id is string => Boolean(id));
      const reasoning = toolCallIds.map((id) => this.byToolCallId.get(id)).find(Boolean);
      if (!reasoning) return message;
      return { ...item, reasoning_content: reasoning };
    });
  }
}



/**
 * Heartbeat interval for long tool executions. The console aborts the SSE
 * stream as interrupted after 30s of silence (60s right after a tool-call
 * event) — a metadata fan-out across several data sources easily exceeds
 * that with zero emits. A `status` beat resets the frontend stall timer and
 * renders nothing (no consumer has a branch for it), so slow tools stop
 * surfacing as "Response interrupted".
 */
export const TOOL_HEARTBEAT_MS = 15_000;

export async function invokeToolWithHeartbeat<T>(
  invoke: () => Promise<T>,
  onBeat: () => void,
  intervalMs = TOOL_HEARTBEAT_MS
): Promise<T> {
  let settled = false;
  const timer = setInterval(() => {
    if (!settled) onBeat();
  }, intervalMs);
  try {
    return await invoke();
  } finally {
    settled = true;
    clearInterval(timer);
  }
}
