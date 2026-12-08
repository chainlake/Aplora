/**
 * Run activity classification — the one place that decides what a single
 * assistant turn folds into its disclosure and what stays visible.
 *
 * One assistant message is one run (official Run activity recipe): the
 * model's commentary and tool calls fold into the disclosure, the final
 * answer and rendered result cards stay outside it. Dependency-free so the
 * node suite can cover it.
 *
 * The answer boundary is positional, not "the last text part": every text
 * part that comes AFTER the final tool call belongs to the answer step, so a
 * multi-part answer is never folded in half. Text emitted before a tool call
 * is commentary ("Let me check the schema first…").
 */
import { DASHBOARD_RENDER_TOOL_NAMES } from './dashboard-card-select.ts';

export interface RunActivityPart {
  type?: unknown;
  name?: unknown;
  text?: unknown;
  toolName?: unknown;
  status?: { type?: unknown } | undefined;
  isError?: unknown;
  unstable_summary?: unknown;
}

export type RunActivityEntryKind = 'commentary' | 'tool';

/** Consecutive same-family tool calls folded into one disclosure row
 *  (opencode FileGroup pattern): singletons are never grouped, so a lone
 *  call renders exactly as before. */
export type RunToolGroupFamily = 'read' | 'query';

export interface RunToolGroup {
  family: RunToolGroupFamily;
  /** Entry-array positions (NOT part indices) of the grouped rows. */
  entries: number[];
}

export interface RunActivityPlan {
  /** Folded into the disclosure, in original part order. */
  entries: { index: number; kind: RunActivityEntryKind }[];
  /** Rendered outside the disclosure (answer text, chart cards). */
  visible: number[];
  /** Needs the user: failed/awaiting-approval tools and confirm cards. */
  attention: number[];
  /** Groups over `entries` positions; members render inside one row. */
  groups: RunToolGroup[];
}

/** File reads that fold into a "Read N files" group row. */
const READ_FILE_TOOLS = new Set(['query_file']);

/** SQL queries that fold into a "Ran N queries" group row. */
const QUERY_TOOLS = new Set(['run_select_query', 'run_query']);

function groupFamilyOf(toolName: unknown): RunToolGroupFamily | null {
  if (typeof toolName !== 'string') return null;
  if (READ_FILE_TOOLS.has(toolName)) return 'read';
  if (QUERY_TOOLS.has(toolName)) return 'query';
  return null;
}

/** Tools with their own visible confirmation card (undo affordance). */
const ATTENTION_TOOL_NAMES = new Set(['patch_dashboard']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function textOf(part: RunActivityPart): string {
  return typeof part.text === 'string' ? part.text : '';
}

function isDashboardCall(part: RunActivityPart): boolean {
  return typeof part.toolName === 'string' && DASHBOARD_RENDER_TOOL_NAMES.has(part.toolName);
}

/** Tool calls the user must see even when collapsed. */
export function needsAttention(part: RunActivityPart): boolean {
  if (typeof part.toolName === 'string' && ATTENTION_TOOL_NAMES.has(part.toolName)) return true;
  if (part.isError === true) return true;
  const status = part.status?.type;
  // Failed (`incomplete`) and approval-gated calls must stay visible.
  return status === 'incomplete' || status === 'requires-action';
}

/**
 * Classify one assistant message's parts. Dashboard renders are excluded
 * entirely: they surface as the message's single terminal card
 * (`AssistantDashboardCard`), never as a disclosure row.
 */
export function buildRunActivityPlan(
  parts: ReadonlyArray<RunActivityPart | null | undefined>
): RunActivityPlan {
  const plan: RunActivityPlan = { entries: [], visible: [], attention: [], groups: [] };

  let lastToolIndex = -1;
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (!part || typeof part !== 'object') continue;
    if (part.type !== 'tool-call') continue;
    // Dashboard calls still bound the commentary region (their text is
    // commentary), even though they render as the terminal card.
    lastToolIndex = index;
  }

  // No tools at all: the final non-empty text part is the answer.
  let lastTextIndex = -1;
  if (lastToolIndex < 0) {
    for (let index = parts.length - 1; index >= 0; index -= 1) {
      const part = parts[index];
      if (part?.type === 'text' && textOf(part).trim()) {
        lastTextIndex = index;
        break;
      }
    }
  }

  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (!part || typeof part !== 'object') continue;
    const type = part.type;

    if (type === 'tool-call') {
      // Dashboard renders are the terminal card, never a row.
      if (isDashboardCall(part)) continue;
      if (needsAttention(part)) plan.attention.push(index);
      else plan.entries.push({ index, kind: 'tool' });
      continue;
    }

    if (type === 'text') {
      if (!textOf(part).trim()) continue;
      const isAnswer = lastToolIndex >= 0 ? index > lastToolIndex : index === lastTextIndex;
      if (isAnswer) plan.visible.push(index);
      else plan.entries.push({ index, kind: 'commentary' });
      continue;
    }

    if (type === 'reasoning') {
      // Summary-only history rows carry empty text but still own a title row.
      const hasContent = textOf(part).trim().length > 0;
      const hasSummary = typeof part.unstable_summary === 'string' && part.unstable_summary.trim();
      if (!hasContent && !hasSummary) continue;
      plan.entries.push({ index, kind: 'commentary' });
      continue;
    }

    if (type === 'data') {
      // `data/chart` is user-visible output; `data/dashboard` is the terminal
      // card. Unknown data parts stay unrendered (as before).
      if (part.name === 'chart') plan.visible.push(index);
      continue;
    }
  }

  // Fold consecutive same-family tool rows into one group row (opencode
  // FileGroup pattern). Only ADJACENT entry positions group, and only when
  // their part indices are adjacent too: commentary breaks the run through
  // its own entry, while attention members and dashboard cards render
  // visibly outside/between entries, so a part-index gap starts a fresh run.
  // Singletons never group; attention members never reach `entries`.
  let runStart = -1;
  let runFamily: RunToolGroupFamily | null = null;
  let runLastPart = -1;
  const flushRun = (end: number) => {
    if (runStart >= 0 && runFamily !== null && end - runStart >= 2) {
      const entries: number[] = [];
      for (let position = runStart; position < end; position += 1) entries.push(position);
      plan.groups.push({ family: runFamily, entries });
    }
    runStart = -1;
    runFamily = null;
    runLastPart = -1;
  };
  for (let position = 0; position <= plan.entries.length; position += 1) {
    const entry = plan.entries[position];
    const partIndex = entry?.index ?? -1;
    const family =
      entry !== undefined && entry.kind === 'tool'
        ? groupFamilyOf((parts[partIndex] as RunActivityPart | undefined)?.toolName)
        : null;
    if (family !== null && family === runFamily && partIndex === runLastPart + 1) {
      runLastPart = partIndex;
      continue;
    }
    flushRun(position);
    if (family !== null) {
      runStart = position;
      runFamily = family;
      runLastPart = partIndex;
    }
  }

  return plan;
}

/** Human duration for the settled disclosure ("42s", "2m 13s", "1h 04m"). */
export function formatRunDuration(ms: number): string | null {
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes < 60)
    return rest === 0 ? `${minutes}m` : `${minutes}m ${String(rest).padStart(2, '0')}s`;
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  return restMinutes === 0 ? `${hours}h` : `${hours}h ${String(restMinutes).padStart(2, '0')}m`;
}

/**
 * Live elapsed label for a running disclosure: "<1s" until the first full
 * second, then the settled duration format ("1s", "2s", "1m 05s").
 */
export function formatRunElapsed(ms: number): string | null {
  if (!Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1000) return '<1s';
  return formatRunDuration(ms);
}

/** Whether a part would render as a visible chart card (kept for tests). */
export function isChartPart(part: RunActivityPart | null | undefined): boolean {
  return isRecord(part) && part.type === 'data' && part.name === 'chart';
}
