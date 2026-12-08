import type { AgentChartSpec } from '@/features/ai-agent/utils/types';

/**
 * Resource visibility scope. Matches the backend permission model
 * (`personal < org < platform`, no `project` scope — a project is a grouping
 * label, not a visibility tier). The legacy `'project'` value is normalized
 * to `'org'` on read for dashboards persisted before the model unified.
 */
export type DashboardScope = 'personal' | 'org' | 'platform';

/** Map legacy/unknown scope strings onto the unified scope union. */
export function normalizeDashboardScope(value: unknown): DashboardScope {
  if (value === 'personal' || value === 'org' || value === 'platform') return value;
  // Legacy `project`-scoped rows predate the unified model; they were visible
  // org-wide by project membership, which maps to `org`.
  return 'org';
}

export type DashboardFolderScope = 'personal' | 'org';

export type DashboardSummary = {
  id: string;
  title: string;
  isPublic: boolean;
  /** Resource-permission scope (Batch 4). Omit to use the backend default. */
  scope?: DashboardScope;
  /** Users this dashboard is shared with point-to-point (Batch 4). */
  sharedWithUsers?: string[];
  /**
   * Batch 1 (folders): id of the folder this dashboard is filed under, or
   * `null` when the dashboard is in the "Unfiled" bucket. Frontend treats
   * this as a *display* field only — `canView` on `resource_permissions`
   * is the only authority on whether the dashboard is visible to the
   * current user.
   */
  folderId?: string | null;
  chartCount: number;
  createdAt: string;
  updatedAt: string;
};

export type DashboardFolder = {
  id: string;
  name: string;
  scope: DashboardFolderScope;
  parentFolderId: string | null;
  ownerUserId: string;
  /**
   * Number of dashboards the requesting user can see that are filed
   * directly under this folder (NOT recursive). The sidebar shows this
   * as the badge count. The backend's `dashboardCount` is already
   * canView-filtered; do not re-filter on the client.
   */
  dashboardCount: number;
  /**
   * Recursive count of all descendant folders (every level under this folder,
   * NOT including itself). Returned by the backend (Batch 3a) — used by the
   * delete-confirmation dialog to warn how many sub-folders a delete cascades
   * through. Prefer this over `dashboardCount` for irreversible deletes.
   */
  totalDescendantFolders: number;
  /**
   * Recursive count of affected dashboards: this folder's `dashboardCount` plus
   * the `dashboardCount` of every descendant at every level. Returned by the
   * backend (Batch 3a) — the number of dashboards a delete un-files (their
   * `folder_id` becomes NULL, they land in Unfiled; they are NOT deleted).
   */
  totalAffectedDashboards: number;
  createdAt: string;
  updatedAt: string;
};

export type DashboardDetail = DashboardSummary & {
  /** Batch 4 (Dashboard Filter / Variable DSL): filter variables declared on
   * this dashboard, surfaced so the filter bar can render controls. */
  variables?: DashboardVariable[];
  /** Analysis-report Markdown written by the agent `compose_dashboard` tool
   * (or the console canvas-save flow). Null when the dashboard was built
   * chart-by-chart without a report. */
  report?: { markdown: string; updatedAt: string } | null;
  /** P1 workspace: persisted inline DSL (present when the dashboard was
   * created from an agent DSL). Validated with DashboardDSLSchema before
   * rendering. */
  dsl?: unknown;
  /** Batch 4: whether the caller may mutate (edit/publish/roll back) this
   * board. Editors read the draft spec; viewers read the published snapshot.
   * Absent on pre-Batch-4 gateway responses — treat as unknown, not as false. */
  canMutate?: boolean;
  /** Batch 4: version number of the published snapshot viewers see (null
   * when the board was never published, e.g. legacy v1-chart boards). */
  publishedVersionNo?: number | null;
  charts: Array<{
    id: string;
    title: string;
    assetId?: string | null;
    sourceSessionId?: string | null;
    spec: AgentChartSpec;
    layout: DashboardChartLayout | null;
    /** Batch 4: names of variables bound to this chart (drives apply + the
     * "unsupported" hint for charts that cannot consume a variable). */
    boundVariables?: string[];
  }>;
};

export type DashboardVariableType = 'date_range' | 'dimension_filter' | 'text';

export type DashboardVariableConfig = {
  /** Model the variable targets (metadata; the chart's own metric model is what
   * actually gets filtered on apply). */
  modelId?: string;
  /** Declared model dimension the filter operates on (dimension_filter / text). */
  dimension?: string;
  default?: unknown;
  options?: string[];
};

export type DashboardVariable = {
  id: string;
  name: string;
  type: DashboardVariableType;
  config: DashboardVariableConfig;
};

export type DashboardChart = DashboardDetail['charts'][number];

export type DashboardChartLayout = {
  x: number;
  y: number;
  w: number;
  h: number;
  minW?: number;
  minH?: number;
};

export type UpdateDashboardChartPayload = {
  title: string;
  spec: AgentChartSpec;
};

export type CreateDashboardPayload = {
  title: string;
  isPublic: boolean;
  chart: AgentChartSpec;
  /** Explicit scope override (Batch 4). Omit to use the backend default. */
  scope?: DashboardScope;
  /**
   * Batch 1 (folders): file the newly created dashboard into this folder.
   * Server validates same-project + personal-folder ownership rules; the
   * UI relies on a 4xx response + `failure.message` to surface the error.
   */
  folderId?: string;
};

export interface CreateRefreshScheduleInput {
  chartId?: string;
  intervalSeconds: number;
  enabled?: boolean;
}

export interface UpdateRefreshScheduleInput {
  intervalSeconds?: number;
  enabled?: boolean;
}

/** Body for `POST /api/dashboard-folders` (workspace flattening: no project segment). */
export type CreateFolderPayload = {
  name: string;
  /**
   * Optional. Folders are org-level: `'org'` (or the legacy `'project'`,
   * stored identically) creates a shared folder. Omitting `scope`
   * defaults to `'org'`. `'personal'` is rejected (400).
   */
  scope?: DashboardFolderScope;
  parentFolderId?: string;
};

/** Body for `PATCH /api/dashboard-folders/:id`. */
export type UpdateFolderPayload = {
  name?: string;
  parentFolderId?: string | null;
};

/** Body for `PATCH /api/dashboards/:id/move`. */
export type MoveDashboardPayload = {
  folderId: string | null;
};

/** Body for `PATCH /api/dashboards/:id` (rename only). */
export type RenameDashboardPayload = {
  title: string;
};

/** Scheduled refresh (Phase 4 gateway `dashboard_refresh_schedules`). */
export interface RefreshSchedule {
  id: string;
  dashboardId: string;
  chartId: string | null;
  intervalSeconds: number;
  enabled: boolean;
  slayer: {
    modelId: string;
    measures: string[];
    dimensions: string[];
    filters: string[];
  } | null;
  nextRunAt: string;
  lastRunAt: string | null;
  lastStatus: 'success' | 'failed' | 'skipped' | null;
  failureCount: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateRefreshScheduleInput {
  chartId?: string;
  intervalSeconds: number;
  enabled?: boolean;
}

export interface UpdateRefreshScheduleInput {
  intervalSeconds?: number;
  enabled?: boolean;
}
