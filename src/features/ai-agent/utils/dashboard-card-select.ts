import { DashboardDSLSchema } from '../dashboard/dsl.ts';
import type { AgentToolCall } from './types.ts';

/**
 * 2.4 (post-review): one message shows at most one dashboard card.
 * Pure selection logic (tested in node; the component only renders).
 */

const DASHBOARD_TOOL_NAMES = new Set(['compose_dashboard', 'render_dashboard']);

/** Tool names whose completed calls render the dashboard card (live tool
 * parts + history seeds). `create_dashboard_from_spec` is the Batch-5
 * persisted-board alias of `render_dashboard` (same DSL card). */
export const DASHBOARD_RENDER_TOOL_NAMES = new Set([
  'compose_dashboard',
  'render_dashboard',
  'create_dashboard_from_spec'
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Candidate DSL from a live tool-call part: the completed result wins,
 * the input args are the fallback (older turns / still-running calls).
 * New gateway tools pass the document as a JSON string (`dslJson`; plain
 * `dsl` objects are the legacy shape) — parse defensively either way.
 * Pure + dependency-free so the node suite can cover it.
 */
export function dashboardDslFromToolCall(input: { result?: unknown; argsText?: unknown }): unknown {
  if (isRecord(input.result) && input.result.dsl !== undefined) return input.result.dsl;
  if (typeof input.argsText !== 'string' || !input.argsText) return undefined;
  try {
    const args: unknown = JSON.parse(input.argsText);
    if (!isRecord(args)) return undefined;
    if (typeof args.dslJson === 'string') {
      try {
        return JSON.parse(args.dslJson) as unknown;
      } catch {
        return undefined;
      }
    }
    return args.dsl;
  } catch {
    return undefined;
  }
}

/** Whether this live tool-call part carries a renderable dashboard. */
export function hasUsableDashboardDsl(input: { result?: unknown; argsText?: unknown }): boolean {
  return DashboardDSLSchema.safeParse(dashboardDslFromToolCall(input)).success;
}

export interface DashboardToolPartLike {
  type?: unknown;
  name?: unknown;
  data?: unknown;
  toolName?: unknown;
  toolCallId?: unknown;
  result?: unknown;
  argsText?: unknown;
}

/**
 * The dashboard a message renders at its BOTTOM (one terminal card per
 * assistant reply). Reads the live runtime parts — NOT the persisted
 * AgentMessage round — because the persisted transcript only refreshes when
 * a turn settles (that lag is why the card used to appear only after a page
 * reload). Later valid renders win; superseded seed copies are skipped.
 */
export function selectTerminalDashboardDsl(
  parts: ReadonlyArray<DashboardToolPartLike | null | undefined>
): unknown {
  let out: unknown;
  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'data') {
      if (part.name !== 'dashboard') continue;
      if (isRecord(part.data) && part.data.superseded === true) continue;
      if (DashboardDSLSchema.safeParse(part.data).success) out = part.data;
      continue;
    }
    if (part.type !== 'tool-call') continue;
    if (typeof part.toolName !== 'string' || !DASHBOARD_RENDER_TOOL_NAMES.has(part.toolName)) {
      continue;
    }
    // Running calls have args but no result — their input DSL is not a result.
    if (part.result === undefined) continue;
    const raw = dashboardDslFromToolCall(part);
    if (DashboardDSLSchema.safeParse(raw).success) out = raw;
  }
  return out;
}

/**
 * Shared superseded rule for LIVE tool-call parts (mirrors
 * `isSupersededByLaterValidCall` for persisted tool calls): only the last
 * valid dashboard call in the message renders the card; earlier ones stay
 * plain trace rows so a fixed re-render doesn't duplicate the board.
 */
export function isLastValidDashboardCall(
  parts: ReadonlyArray<DashboardToolPartLike | null | undefined>,
  toolCallId: string
): boolean {
  let last: string | null = null;
  for (const part of parts) {
    if (!part || part.type !== 'tool-call') continue;
    if (typeof part.toolName !== 'string' || !DASHBOARD_RENDER_TOOL_NAMES.has(part.toolName)) {
      continue;
    }
    if (!hasUsableDashboardDsl(part)) continue;
    if (typeof part.toolCallId === 'string') last = part.toolCallId;
  }
  return last !== null && last === toolCallId;
}

/** A render result counts only when it is an object without `error`. */
export function isUsableDashboardResult(result: unknown): result is Record<string, unknown> {
  return (
    result !== null &&
    typeof result === 'object' &&
    !Array.isArray(result) &&
    !('error' in (result as Record<string, unknown>))
  );
}

/** Last valid dashboard call (failed/running calls never render). */
export function selectDashboardCardCall(
  toolCalls: AgentToolCall[] | undefined
): AgentToolCall | undefined {
  const valid = (toolCalls ?? []).filter(
    (call) => DASHBOARD_TOOL_NAMES.has(call.name) && isUsableDashboardResult(call.result)
  );
  return valid.length > 0 ? valid[valid.length - 1] : undefined;
}

/**
 * Shared superseded rule (frontend convert + card + backend record agree):
 * within one assistant message, only the LAST render_dashboard call with a
 * parseable DSL is current; earlier valid ones are superseded (their inline
 * card collapses, no tool-call card renders, no workspace item is
 * recorded). A failed later call does NOT supersede an earlier good board.
 */
export function isSupersededByLaterValidCall(
  toolCalls: AgentToolCall[] | undefined,
  index: number
): boolean {
  const calls = toolCalls ?? [];
  for (let i = index + 1; i < calls.length; i += 1) {
    const later = calls[i];
    // Batch 5: create_dashboard_from_spec renders the same DSL card as the
    // render_dashboard alias, so either name supersedes an earlier board.
    if (
      !later ||
      (later.name !== 'render_dashboard' && later.name !== 'create_dashboard_from_spec')
    )
      continue;
    const raw =
      (later.result as { dsl?: unknown } | undefined)?.dsl ??
      (later.args as { dsl?: unknown } | undefined)?.dsl;
    if (raw !== undefined && DashboardDSLSchema.safeParse(raw).success) return true;
  }
  return false;
}

/**
 * Whether the inline data/dashboard card already covers this call
 * (convert.ts emits one for every parseable result.dsl ?? args.dsl).
 * Covered calls must not ALSO render the tool-call card.
 */
export function isCoveredByInlineDsl(call: AgentToolCall): boolean {
  if (call.name !== 'render_dashboard') return false;
  const raw =
    (call.result as { dsl?: unknown } | undefined)?.dsl ??
    (call.args as { dsl?: unknown } | undefined)?.dsl;
  if (raw === undefined) return false;
  return DashboardDSLSchema.safeParse(raw).success;
}
