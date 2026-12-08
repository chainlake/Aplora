import type { ComponentType } from 'react';

import type { AgentAttachment } from './attachments';

export type AgentToolCallStatus = 'pending' | 'running' | 'complete' | 'failed';

export type AgentToolCall = {
  id: string;
  name: string;
  args?: Record<string, unknown>;
  result?: unknown;
  summary?: string | null;
  error?: string | null;
  status: AgentToolCallStatus;
  durationMs?: number | null;
  queryId?: string | null;
  chartId?: string | null;
  createdAt?: string;
  step?: number;
  // Batch 5 — semantic-layer writer tools. Each new tool carries a typed
  // summary of the produced artifact so the Trace panel can render a stable
  // key-fields block + a jump link. They are all optional; older stored
  // tool_calls rows simply lack them and the panel falls back to its prior
  // generic rendering.
  modelId?: string | null;
  metricId?: string | null;
  relationshipId?: string | null;
  dashboardId?: string | null;
  /**
   * Counts for `update_dashboard_filter`. Always present when the call was
   * an apply path; null on pure create-without-apply calls.
   */
  refreshedCount?: number | null;
  skippedCount?: number | null;
};

export type AgentCommentary = {
  /** 1-based tool step this text belongs to (same space as thinking steps). */
  step: number;
  text: string;
};

export type AgentThinking = {
  step: number;
  text: string;
  status: 'streaming' | 'done' | 'interrupted';
  /** Client-stamped wall-clock timing for official Reasoning duration. Absent on persisted history. */
  startedAt?: number;
  completedAt?: number;
  /**
   * One-line abstractive summary of this thinking round (Claude-style trace
   * title). Filled by the gateway when the model provides one (e.g. on
   * thinking-done); absent today, in which case the thread renders a
   * frontend first-sentence heuristic instead. Persisted verbatim.
   */
  summary?: string | null;
};

export type AgentMessage = {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
  createdAtFull?: string;
  tools?: string[]; // legacy fallback for older stored data
  toolCalls?: AgentToolCall[];
  thinking?: AgentThinking[];
  /** Public commentary between tool steps (persisted since 0056). */
  commentary?: AgentCommentary[];
  /** Persisted turn duration (0057); absent on rows written before it. */
  durationMs?: number | null;
  chartSpecs?: AgentChartSpec[];
  pending?: boolean;
  cancelled?: boolean;
  interrupted?: boolean;
  error?: boolean;
  attachments?: AgentAttachment[];
  /**
   * Client-measured stream timing for the official useMessageTiming hook.
   * Attached when a run settles (success / error / interrupted — not on
   * user cancel). Live-only: history rows from the gateway carry no timing.
   */
  streamTiming?: {
    startedAt: number;
    firstTokenAt?: number;
    completedAt: number;
    outputTokens?: number | null;
    chunks: number;
  };
};

export type AgentChartSpec = {
  id?: string;
  queryId?: string;
  /**
   * Id of the shared `charts` asset this spec was rendered from (set by the
   * gateway for `render_chart` / `render_query_metric`). Carried verbatim all
   * the way into `createDashboard` / `addChartToDashboard` so Batch A can
   * persist `dashboard_charts.chart_id` and keep the chart linked to its metric.
   * Optional + nullable because static snapshots may omit it.
   */
  chartId?: string | null;
  chartType: string;
  title?: string;
  columns?: Array<{ name: string; type: string }>;
  rows?: Record<string, unknown>[];
  xAxis: string;
  yAxis: string | string[];
  colorScheme?: string;
  sourceSql?: string;
  /**
   * Metric provenance for charts built from the query builder (Batch 3a).
   * Carried verbatim through save flows so the chart can be rebuilt from
   * its metric definition; mirrors the gateway's `metricRefs` shape
   * (single `metricId` or multi `metricIds`, plus query modifiers).
   */
  sourceMetric?: {
    metricId?: string;
    metricIds?: string[];
    metricName?: string;
    groupBy?: string[];
    filters?: Array<{ dimension: string; op: string; value?: unknown }>;
    timeGrain?: string;
    orderBy?: Array<{ field: string; direction: string }>;
    limit?: number;
  };
  refreshedAt?: string;
  /**
   * Id of the data connection the chart was built on (`__uploads__` for
   * charts over the caller's uploaded tables). Carried verbatim into
   * dashboards so refresh can route uploads charts to DuckDB instead of a
   * live source. Absent on snapshots saved before the marker existed.
   */
  dataConnectionId?: string | null;
  /** Origin reported by the agent tool (`{ id: '__uploads__' }` for uploads). */
  source?: { id: string; name?: string; dbType?: string } | null;
};

export type AgentThread = {
  id: string;
  title: string;
  updatedAt: string;
  messages: AgentMessage[];
  loaded?: boolean;
};

export type AgentModelOption = {
  value: string;
  label: string;
  Icon: ComponentType<{ className?: string }>;
  /** Provider display name (group header; also the row meta fallback). */
  meta?: string;
  /** `provider-icons.svg` symbol id; absent when no brand icon exists. */
  logoSlug?: string;
  /** Model tier for provider-group badges; absent on older gateways. */
  tier?: 'platform' | 'org' | 'personal';
  /** P0 picker metadata passthrough (see AgentModel). */
  free?: boolean;
  /** Computed client-side: released within 6 months, newest per family. */
  latest?: boolean;
  cost?: { input: number; output: number };
  modalities?: { input: string[]; output: string[] };
  reasoning?: boolean;
  reasoningEffortOptions?: string[];
  contextLimit?: number;
  lastUpdated?: string;
};
