import type { AgentChartSpec } from '@/features/ai-agent/utils/types';
import type {
  CreateDashboardPayload,
  CreateRefreshScheduleInput,
  DashboardChart,
  DashboardChartLayout,
  DashboardDetail,
  DashboardScope,
  DashboardSummary,
  DashboardVariable,
  DashboardVariableConfig,
  RefreshSchedule,
  UpdateDashboardChartPayload,
  UpdateRefreshScheduleInput
} from './types';
import { normalizeDashboardScope } from './types';
import { gatewayFetch } from '@/lib/gateway-client';

type ApiResponse<T> = { success: true; data: T } | { success: false; error?: { message?: string } };

/**
 * Shared Gateway request helper for every dashboard-related endpoint
 * (dashboards here, folders in `folders-service.ts`). Exported so the
 * folder service reuses this exact envelope/error handling instead of
 * keeping a second copy in sync.
 */
export async function request<T>(
  input: RequestInfo | URL,
  init?: RequestInit,
  fallbackMessage = 'Dashboard request failed.'
): Promise<T> {
  const response = await gatewayFetch(String(input), {
    ...init,
    headers: { 'Content-Type': 'application/json', ...init?.headers }
  });
  const payload = (await response.json()) as ApiResponse<T>;
  if (!response.ok || !payload.success) {
    throw new Error(!payload.success ? payload.error?.message || fallbackMessage : fallbackMessage);
  }
  return payload.data;
}

export function listDashboards(options?: {
  folderId?: string | null;
  view?: 'shared_with_me' | 'my_drafts';
}): Promise<DashboardSummary[]> {
  const params = new URLSearchParams();
  if (options?.view === 'shared_with_me') {
    params.set('view', 'shared_with_me');
  } else if (options?.view === 'my_drafts') {
    // Batch 3a §1.3: flat, cross-folder view of the caller's own
    // personal-scope dashboards.
    params.set('view', 'my_drafts');
  } else if (options?.folderId) {
    params.set('folderId', options.folderId);
  }
  return request<DashboardSummary[]>(`/api/dashboards?${params.toString()}`);
}

export function getDashboard(id: string): Promise<DashboardDetail> {
  return request<DashboardDetail>(`/api/dashboards/${encodeURIComponent(id)}`).then((detail) => ({
    ...detail,
    // Read-time upgrade for pre-unification rows that still carry the
    // retired `project` scope.
    ...(typeof detail.scope === 'string' ? { scope: normalizeDashboardScope(detail.scope) } : {})
  }));
}

/**
 * Batch 3b: persist an edited v2 spec (dashboard editor Save). The gateway
 * validates against the canonical schema and bumps updated_at.
 */
export async function saveDashboardSpec(
  dashboardId: string,
  spec: unknown
): Promise<{ updatedAt: string }> {
  const data = await request<{ updatedAt: string }>(
    `/api/dashboards/${encodeURIComponent(dashboardId)}/dsl`,
    { method: 'PATCH', body: JSON.stringify({ spec }) }
  );
  return data;
}

export interface DashboardVersionInfo {
  id: string;
  versionNo: number;
  state: string;
  createdBy: string;
  createdAt: string;
  note: string | null;
  isCurrent: boolean;
  /** Full v2 spec snapshot (history is viewable). */
  spec: unknown;
}

/**
 * Batch 4: publish the current draft as a new published version. Requires
 * canMutate server-side; visibility elevation is NOT part of publish and
 * keeps using the existing scope promotion flow.
 */
export function publishDashboard(
  dashboardId: string,
  note?: string
): Promise<{ versionNo: number; updatedAt: string }> {
  return request<{ versionNo: number; updatedAt: string }>(
    `/api/dashboards/${encodeURIComponent(dashboardId)}/publish`,
    { method: 'POST', body: JSON.stringify(note ? { note } : {}) }
  );
}

/** Batch 4: version history (newest first) for anyone who can view the board. */
export function listDashboardVersions(dashboardId: string): Promise<DashboardVersionInfo[]> {
  return request<DashboardVersionInfo[]>(
    `/api/dashboards/${encodeURIComponent(dashboardId)}/versions`
  );
}

/**
 * Batch 4: roll back to a historical version. The rollback itself is a NEW
 * published version (history is never rewritten) and the draft is reset to
 * the same spec. Same canMutate gate as publish.
 */
export function rollbackDashboard(
  dashboardId: string,
  versionNo: number
): Promise<{ versionNo: number; updatedAt: string }> {
  return request<{ versionNo: number; updatedAt: string }>(
    `/api/dashboards/${encodeURIComponent(dashboardId)}/rollback`,
    { method: 'POST', body: JSON.stringify({ versionNo }) }
  );
}

export function createDashboard(payload: CreateDashboardPayload): Promise<DashboardSummary> {
  return request<DashboardSummary>('/api/dashboards', {
    method: 'POST',
    body: JSON.stringify({ ...payload })
  });
}

export function addChartToDashboard(id: string, chart: AgentChartSpec): Promise<{ id: string }> {
  return request<{ id: string }>(`/api/dashboards/${encodeURIComponent(id)}/charts`, {
    method: 'POST',
    body: JSON.stringify({ chart })
  });
}

/**
 * Save a whole Agent canvas as one dashboard. The gateway only accepts a
 * single chart per create/add call, so the first chart creates the dashboard
 * and the rest are appended sequentially. Every chart keeps its own
 * sourceSql/queryId/chartId, so each card stays independently refreshable —
 * the result is a live dashboard, not a flattened snapshot.
 */
export async function createDashboardWithCharts(payload: {
  title: string;
  isPublic: boolean;
  charts: AgentChartSpec[];
  folderId?: string;
  scope?: import('./types').DashboardScope;
}): Promise<{ id: string; savedCount: number }> {
  const [first, ...rest] = payload.charts;
  if (!first) throw new Error('No charts to save.');
  const saved = await createDashboard({
    title: payload.title,
    isPublic: payload.isPublic,
    chart: first,
    folderId: payload.folderId,
    scope: payload.scope
  });
  let savedCount = 1;
  for (const chart of rest) {
    await addChartToDashboard(saved.id, chart);
    savedCount += 1;
  }
  return { id: saved.id, savedCount };
}

export function refreshDashboardChart(
  dashboardId: string,
  chartId: string
): Promise<DashboardChart> {
  return request<DashboardChart>(
    `/api/dashboards/${encodeURIComponent(dashboardId)}/charts/${encodeURIComponent(chartId)}/refresh`,
    { method: 'POST' }
  );
}

export interface RefreshAllResult {
  refreshed: DashboardChart[];
  skipped: Array<{ id: string; reason: string }>;
  updatedAt: string;
}

/**
 * Re-run every refreshable chart on the dashboard in one call. Charts without
 * a source query (or whose re-execution fails) come back in `skipped` instead
 * of failing the whole call — patch `refreshed` into the detail cache and
 * leave the rest untouched.
 */
export function refreshAllDashboardCharts(dashboardId: string): Promise<RefreshAllResult> {
  return request<RefreshAllResult>(`/api/dashboards/${encodeURIComponent(dashboardId)}/refresh`, {
    method: 'POST'
  });
}

export function updateDashboardChart(
  dashboardId: string,
  chartId: string,
  payload: UpdateDashboardChartPayload
): Promise<DashboardChart> {
  return request<DashboardChart>(
    `/api/dashboards/${encodeURIComponent(dashboardId)}/charts/${encodeURIComponent(chartId)}`,
    { method: 'PATCH', body: JSON.stringify({ ...payload }) }
  );
}

export function updateDashboardLayout(
  dashboardId: string,
  layouts: Array<{ id: string; layout: DashboardChartLayout }>
): Promise<{ updatedAt: string }> {
  return request<{ updatedAt: string }>(
    `/api/dashboards/${encodeURIComponent(dashboardId)}/layout`,
    {
      method: 'PATCH',
      body: JSON.stringify({ layouts })
    }
  );
}

/**
 * Change a dashboard's scope directly (Batch 4). Only an Org Admin may set
 * org scope; others receive a 403 and should use the promotion-request flow
 * instead.
 */
export function setDashboardScope(
  dashboardId: string,
  scope: DashboardScope
): Promise<DashboardSummary> {
  return request<DashboardSummary>(`/api/dashboards/${encodeURIComponent(dashboardId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ scope })
  });
}

// ---------------------------------------------------------------------------
// Batch 4 — Dashboard Filter / Variable DSL
// ---------------------------------------------------------------------------

export function listDashboardVariables(dashboardId: string): Promise<DashboardVariable[]> {
  return request<DashboardVariable[]>(
    `/api/dashboards/${encodeURIComponent(dashboardId)}/variables`
  );
}

export function createDashboardVariable(
  dashboardId: string,
  payload: { name: string; type: DashboardVariable['type']; config: DashboardVariableConfig }
): Promise<DashboardVariable> {
  return request<DashboardVariable>(
    `/api/dashboards/${encodeURIComponent(dashboardId)}/variables`,
    {
      method: 'POST',
      body: JSON.stringify(payload)
    }
  );
}

export function updateDashboardVariable(
  dashboardId: string,
  name: string,
  payload: { name?: string; type?: DashboardVariable['type']; config?: DashboardVariableConfig }
): Promise<DashboardVariable> {
  return request<DashboardVariable>(
    `/api/dashboards/${encodeURIComponent(dashboardId)}/variables/${encodeURIComponent(name)}`,
    { method: 'PATCH', body: JSON.stringify(payload) }
  );
}

export function deleteDashboardVariable(
  dashboardId: string,
  name: string
): Promise<{ success: true }> {
  return request<{ success: true }>(
    `/api/dashboards/${encodeURIComponent(dashboardId)}/variables/${encodeURIComponent(name)}`,
    { method: 'DELETE' }
  );
}

export function updateChartBindings(
  dashboardId: string,
  chartId: string,
  boundVariables: string[]
): Promise<{ chartId: string; boundVariables: string[] }> {
  return request<{ chartId: string; boundVariables: string[] }>(
    `/api/dashboards/${encodeURIComponent(dashboardId)}/chart-bindings/${encodeURIComponent(chartId)}`,
    { method: 'PATCH', body: JSON.stringify({ boundVariables }) }
  );
}

export type ApplyVariableRefreshed = {
  chartId: string;
  rows: Record<string, unknown>[];
  columns: Array<{ name: string; type: string }>;
  refreshedAt: string;
  sourceSql: string;
};

export type ApplyVariableSkipped = {
  chartId: string;
  reason:
    | 'legacy_query_id'
    | 'metric_not_visible'
    | 'dimension_not_supported'
    | 'corrupt_metric_refs'
    | 'invalid_value';
};

export type ApplyVariableResult = {
  refreshed: ApplyVariableRefreshed[];
  skipped: ApplyVariableSkipped[];
};

/**
 * Apply a variable's current value: re-executes every metric-backed chart bound
 * to this variable (and reports the legacy / unsupported charts that were
 * intentionally left untouched). The caller is expected to patch the dashboard
 * detail cache locally from `refreshed` so only the affected charts re-render.
 */
export function applyDashboardVariable(
  dashboardId: string,
  name: string,
  value: unknown
): Promise<ApplyVariableResult> {
  return request<ApplyVariableResult>(
    `/api/dashboards/${encodeURIComponent(dashboardId)}/variables/${encodeURIComponent(name)}/apply`,
    { method: 'POST', body: JSON.stringify({ value }) }
  );
}

/** `GET /api/dashboards/:id/refresh-schedules` — list refresh schedules. */
export function listRefreshSchedules(dashboardId: string): Promise<RefreshSchedule[]> {
  return request<RefreshSchedule[]>(
    `/api/dashboards/${encodeURIComponent(dashboardId)}/refresh-schedules`
  );
}

/** `POST /api/dashboards/:id/refresh-schedules` — create a schedule. */
export function createRefreshSchedule(
  dashboardId: string,
  input: CreateRefreshScheduleInput
): Promise<RefreshSchedule> {
  return request<RefreshSchedule>(
    `/api/dashboards/${encodeURIComponent(dashboardId)}/refresh-schedules`,
    { method: 'POST', body: JSON.stringify(input) }
  );
}

/** `PATCH /api/dashboards/:id/refresh-schedules/:scheduleId` — update a schedule. */
export function updateRefreshSchedule(
  dashboardId: string,
  scheduleId: string,
  input: UpdateRefreshScheduleInput
): Promise<RefreshSchedule> {
  return request<RefreshSchedule>(
    `/api/dashboards/${encodeURIComponent(dashboardId)}/refresh-schedules/${encodeURIComponent(scheduleId)}`,
    { method: 'PATCH', body: JSON.stringify(input) }
  );
}

/** `DELETE /api/dashboards/:id/refresh-schedules/:scheduleId` — delete a schedule. */
export function deleteRefreshSchedule(
  dashboardId: string,
  scheduleId: string
): Promise<{ id: string }> {
  return request<{ id: string }>(
    `/api/dashboards/${encodeURIComponent(dashboardId)}/refresh-schedules/${encodeURIComponent(scheduleId)}`,
    { method: 'DELETE' }
  );
}
