import { AppSpecSchema } from '../app/spec.ts';
import type { AgentToolCall } from './types.ts';

/**
 * Pure selection logic for the unified App artifact card (Batch App-4).
 * One message shows at most one app card (terminal card at the bottom).
 * Pure + dependency-free so the node suite can cover it; the component
 * only renders.
 */

/** Tool names whose completed calls render the app card (live tool parts
 * + history seeds). Legacy dashboard names are NOT included: frozen tools
 * never produce new visual output. */
export const APP_RENDER_TOOL_NAMES = new Set(['render_app', 'patch_app']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Candidate spec from a live tool-call part: the completed result wins,
 * the input args are the fallback (older turns / still-running calls).
 */
export function appSpecFromToolCall(input: { result?: unknown; args?: unknown }): unknown {
  if (isRecord(input.result) && input.result.spec !== undefined) return input.result.spec;
  if (isRecord(input.args) && input.args.spec !== undefined) return input.args.spec;
  return undefined;
}

/** Whether this live tool-call part carries a renderable app. */
export function hasUsableAppSpec(input: { result?: unknown; args?: unknown }): boolean {
  return AppSpecSchema.safeParse(appSpecFromToolCall(input)).success;
}

export interface AppToolPartLike {
  type?: unknown;
  name?: unknown;
  data?: unknown;
  toolName?: unknown;
  toolCallId?: unknown;
  result?: unknown;
  args?: unknown;
}

/**
 * The app a message renders at its BOTTOM (one terminal card per assistant
 * reply). Reads the live runtime parts — NOT the persisted AgentMessage
 * round — because the persisted transcript only refreshes when a turn
 * settles. Later valid renders win; superseded seed copies are skipped.
 */
export function selectTerminalAppSpec(
  parts: ReadonlyArray<AppToolPartLike | null | undefined>
): unknown {
  return selectTerminalAppSource(parts)?.spec ?? undefined;
}

/** Terminal app + the persisted id backing it (for versions/publish). */
export function selectTerminalAppSource(
  parts: ReadonlyArray<AppToolPartLike | null | undefined>
): { spec: unknown; appId: string | null } | null {
  let out: { spec: unknown; appId: string | null } | null = null;
  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'data') {
      if (part.name !== 'app') continue;
      if (isRecord(part.data) && part.data.superseded === true) continue;
      if (AppSpecSchema.safeParse(part.data).success) {
        out = {
          spec: part.data,
          appId: isRecord(part.data) && typeof part.data.appId === 'string' ? part.data.appId : null
        };
      }
      continue;
    }
    if (part.type !== 'tool-call') continue;
    if (typeof part.toolName !== 'string' || !APP_RENDER_TOOL_NAMES.has(part.toolName)) {
      continue;
    }
    // Running calls have args but no result — their input spec is not a result.
    if (part.result === undefined) continue;
    const raw = appSpecFromToolCall(part);
    if (AppSpecSchema.safeParse(raw).success) {
      out = {
        spec: raw,
        appId:
          isRecord(part.result) && typeof part.result.appId === 'string' ? part.result.appId : null
      };
    }
  }
  return out;
}

/**
 * Shared superseded rule for LIVE tool-call parts: only the last valid app
 * call in the message renders the card; earlier ones stay plain trace rows
 * so a fixed re-render doesn't duplicate the app.
 */
export function isLastValidAppCall(
  parts: ReadonlyArray<AppToolPartLike | null | undefined>,
  toolCallId: string
): boolean {
  let last: string | null = null;
  for (const part of parts) {
    if (!part || part.type !== 'tool-call') continue;
    if (typeof part.toolName !== 'string' || !APP_RENDER_TOOL_NAMES.has(part.toolName)) {
      continue;
    }
    if (!hasUsableAppSpec(part)) continue;
    if (typeof part.toolCallId === 'string') last = part.toolCallId;
  }
  return last !== null && last === toolCallId;
}

/** A render result counts only when it is ok:true with a usable spec. */
export function isUsableAppResult(result: unknown): result is Record<string, unknown> {
  if (!isRecord(result) || result.ok !== true || 'error' in result) return false;
  return AppSpecSchema.safeParse(result.spec).success;
}

/**
 * Shared superseded rule (frontend convert + card + backend record agree):
 * within one assistant message, only the LAST render_app/patch_app call
 * with a usable result renders the card. A failed later call does NOT
 * supersede an earlier good app.
 */
export function isSupersededByLaterValidAppCall(
  toolCalls: AgentToolCall[] | undefined,
  index: number
): boolean {
  const calls = toolCalls ?? [];
  for (let i = index + 1; i < calls.length; i += 1) {
    const later = calls[i];
    if (!later || !APP_RENDER_TOOL_NAMES.has(later.name)) continue;
    if (!isUsableAppResult(later.result)) continue;
    return true;
  }
  return false;
}

/**
 * Whether the inline app card already covers this call
 * (convert.ts emits one for every parseable result.spec ?? args.spec).
 * Covered calls must not ALSO render the tool-call card.
 */
export function isCoveredByInlineApp(call: AgentToolCall): boolean {
  if (!APP_RENDER_TOOL_NAMES.has(call.name)) return false;
  const raw =
    (isRecord(call.result) ? (call.result.spec as unknown) : undefined) ??
    (isRecord(call.args) ? (call.args.spec as unknown) : undefined);
  return raw !== undefined && AppSpecSchema.safeParse(raw).success;
}
