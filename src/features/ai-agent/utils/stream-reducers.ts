import type { AgentToolCall } from './types';

/**
 * Pure helpers for folding `tool-call` / `tool-complete` / stream-error SSE
 * deltas into a message's `toolCalls` array. Shared by the Gateway runtime
 * (`aui/use-gateway-runtime.tsx`), which feeds both the full-page view and
 * the docked panel from one code path.
 */

export function createToolCallId(name: string, index: number): string {
  return `tool-${name}-${Date.now()}-${index}`;
}

export function createPendingToolCall(
  name: string,
  args?: Record<string, unknown>,
  index = 0,
  step?: number,
  /** Stable server id (gateway tool_calls_json row); adopted when the
   * runtime ships it so live tiles, history reloads and workspace refs
   * address the same call. Falls back to a local id otherwise. */
  stableId?: string
): AgentToolCall {
  return {
    id: typeof stableId === 'string' && stableId ? stableId : createToolCallId(name, index),
    name,
    args,
    status: 'pending' as const,
    step
  };
}

// Find the most recent pending tool call with the matching name + step. Used
// by `completeLatestToolCall` to recover `args` that the SSE tool-complete
// event does not carry (only the result is delivered). Mirrors the loop in
// `completeLatestToolCall` so the candidate is the same one the function
// would update.
export function findPendingToolCall(
  toolCalls: AgentToolCall[],
  toolName: string,
  step: number | undefined
): AgentToolCall | undefined {
  for (let index = toolCalls.length - 1; index >= 0; index -= 1) {
    const tool = toolCalls[index];
    if (tool.name !== toolName || tool.status !== 'pending') continue;
    if (step !== undefined && tool.step !== undefined && tool.step !== step) continue;
    return tool;
  }
  return undefined;
}

// Pull the structured top-level fields the Trace panel (and now the Ask-AI
// panel) render for the five semantic-layer writer tools. Mirrors the parser
// in chainlake-gateway/src/api/agent.ts so the live SSE path matches the
// persisted-from-history path.
export function extractSemanticLayerFields(
  toolName: string,
  result: unknown,
  args?: Record<string, unknown>
): {
  modelId: string | null;
  metricId: string | null;
  relationshipId: string | null;
  dashboardId: string | null;
  refreshedCount: number | null;
  skippedCount: number | null;
} {
  const empty = {
    modelId: null,
    metricId: null,
    relationshipId: null,
    dashboardId: null,
    refreshedCount: null,
    skippedCount: null
  };
  const obj =
    result && typeof result === 'object' && !Array.isArray(result)
      ? (result as Record<string, unknown>)
      : null;
  if (toolName === 'define_model') {
    const model =
      obj?.model && typeof obj.model === 'object' ? (obj.model as Record<string, unknown>) : null;
    return { ...empty, modelId: typeof model?.id === 'string' ? model.id : null };
  }
  if (toolName === 'define_metric') {
    const metric =
      obj?.metric && typeof obj.metric === 'object'
        ? (obj.metric as Record<string, unknown>)
        : null;
    return { ...empty, metricId: typeof metric?.id === 'string' ? metric.id : null };
  }
  if (toolName === 'define_relationship') {
    const relationship =
      obj?.relationship && typeof obj.relationship === 'object'
        ? (obj.relationship as Record<string, unknown>)
        : null;
    return {
      ...empty,
      relationshipId: typeof relationship?.id === 'string' ? relationship.id : null
    };
  }
  if (toolName === 'render_query_metric') {
    return { ...empty };
  }
  if (toolName === 'update_dashboard_filter') {
    const dashboardId = typeof args?.dashboardId === 'string' ? args.dashboardId : null;
    const refreshed = typeof obj?.refreshedCount === 'number' ? obj.refreshedCount : null;
    const skipped = Array.isArray(obj?.skipped) ? (obj!.skipped as unknown[]).length : null;
    return { ...empty, dashboardId, refreshedCount: refreshed, skippedCount: skipped };
  }
  if (toolName === 'compose_dashboard') {
    // Unlike update_dashboard_filter, the dashboard id lives in the RESULT
    // (the dashboard is created by this call, not named in its args).
    const dashboardId = typeof obj?.dashboardId === 'string' ? obj.dashboardId : null;
    return { ...empty, dashboardId };
  }
  return empty;
}

export function completeLatestToolCall(
  toolCalls: AgentToolCall[] | undefined,
  toolName: string,
  step: number | undefined,
  patch: Partial<Pick<AgentToolCall, 'summary' | 'result' | 'queryId' | 'chartId'>>
): AgentToolCall[] {
  const existing = toolCalls ?? [];
  // Pre-compute the structured fields from the SSE payload. For
  // update_dashboard_filter we also need the args (dashboardId lives there),
  // so we fall back to whichever tool is the candidate (the most recent
  // pending one matching toolName + step) when the patch doesn't carry it.
  const candidate = findPendingToolCall(existing, toolName, step);
  const args =
    patch.result && typeof patch.result === 'object' && !Array.isArray(patch.result)
      ? candidate?.args
      : candidate?.args;
  const live = extractSemanticLayerFields(toolName, patch.result, args);
  for (let index = existing.length - 1; index >= 0; index -= 1) {
    const tool = existing[index];
    if (tool.name !== toolName || tool.status !== 'pending') continue;
    if (step !== undefined && tool.step !== undefined && tool.step !== step) continue;

    const next = existing.slice();
    next[index] = {
      ...tool,
      status: 'complete' as const,
      summary: patch.summary ?? tool.summary ?? null,
      result: patch.result ?? tool.result,
      queryId: patch.queryId ?? tool.queryId ?? null,
      chartId: patch.chartId ?? tool.chartId ?? null,
      modelId: live.modelId ?? tool.modelId ?? null,
      metricId: live.metricId ?? tool.metricId ?? null,
      dashboardId: live.dashboardId ?? tool.dashboardId ?? null,
      refreshedCount: live.refreshedCount ?? tool.refreshedCount ?? null,
      skippedCount: live.skippedCount ?? tool.skippedCount ?? null,
      error: null
    };
    return next;
  }

  return [
    ...existing,
    {
      id: createToolCallId(toolName, existing.length),
      name: toolName,
      status: 'complete' as const,
      summary: patch.summary ?? null,
      result: patch.result,
      queryId: patch.queryId ?? null,
      chartId: patch.chartId ?? null,
      modelId: live.modelId ?? null,
      metricId: live.metricId ?? null,
      dashboardId: live.dashboardId ?? null,
      refreshedCount: live.refreshedCount ?? null,
      skippedCount: live.skippedCount ?? null,
      error: null,
      step
    }
  ];
}

/**
 * Complete by stable server id when the delta carries one (`toolCallId`
 * from the gateway, identical to the persisted tool_calls_json row id).
 * Falls back to the legacy most-recent-pending match when absent or
 * unmatched (older gateways, synthetic test deltas).
 */
export function completeToolCallById(
  toolCalls: AgentToolCall[] | undefined,
  toolCallId: string | undefined,
  toolName: string,
  step: number | undefined,
  patch: Partial<Pick<AgentToolCall, 'summary' | 'result' | 'queryId' | 'chartId'>>
): AgentToolCall[] {
  if (typeof toolCallId === 'string' && toolCallId) {
    const existing = toolCalls ?? [];
    const index = existing.findIndex(
      (tool) => tool.id === toolCallId && tool.name === toolName && tool.status === 'pending'
    );
    if (index >= 0) {
      const tool = existing[index]!;
      const live = extractSemanticLayerFields(toolName, patch.result, tool.args);
      const next = existing.slice();
      next[index] = {
        ...tool,
        status: 'complete' as const,
        summary: patch.summary ?? tool.summary ?? null,
        result: patch.result ?? tool.result,
        queryId: patch.queryId ?? tool.queryId ?? null,
        chartId: patch.chartId ?? tool.chartId ?? null,
        modelId: live.modelId ?? tool.modelId ?? null,
        metricId: live.metricId ?? tool.metricId ?? null,
        dashboardId: live.dashboardId ?? tool.dashboardId ?? null,
        refreshedCount: live.refreshedCount ?? tool.refreshedCount ?? null,
        skippedCount: live.skippedCount ?? tool.skippedCount ?? null,
        error: null
      };
      return next;
    }
  }
  return completeLatestToolCall(toolCalls, toolName, step, patch);
}

export function markPendingToolCallsFailed(
  toolCalls: AgentToolCall[] | undefined,
  error: string
): AgentToolCall[] {
  const existing = toolCalls ?? [];
  let didUpdate = false;

  const next: AgentToolCall[] = existing.map((tool) => {
    if (tool.status !== 'pending') return tool;
    didUpdate = true;
    return {
      ...tool,
      status: 'failed' as const,
      error,
      summary: tool.summary ?? null
    };
  });

  if (didUpdate) return next;

  return existing;
}
