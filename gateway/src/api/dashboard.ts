// Dashboard API — permission-model integration (Batch 4 + Batch 1 folders).
//
// Previously every route was hard-coded `AND user_id = ?` (owner-only) with a
// single coarse `is_public` boolean as the org-wide escape hatch. This rewrite
// plugs Dashboard into the generic resource-permission model
// (docs/chainlake-permission-model.md §5.1):
//   - GET (list): "entire org candidate rows + batch resource_permissions +
//     application-layer canView filter" — the Batch 2/3 pattern.
//   - POST (create): default scope is `personal` (a product change from the
//     old owner-only default). An `isPublic: true` request is an *intent to
//     be org-wide*: Org Admins create at org scope directly; everyone else
//     creates at personal scope and automatically fires a promotion request
//     (Batch 2/3 pattern).
//   - single GET / PATCH / DELETE: read via canView; writes require owner /
//     Org Admin.
//   - chart refresh: enforces the derived-resource constraint (§5.2) — viewing
//     the snapshot is allowed without data-source permission, but refreshing
//     re-executes the source SQL and so requires canView on the resolved
//     data source.
//
// Batch 1 (folders) added:
//   - listDashboards accepts `?folderId=` and `?view=shared_with_me` query
//     params. The folderId filter is applied *after* the canView check (not
//     before) so that "being in a folder" can never widen a user's view
//     beyond what resource_permissions allows. The "shared with me" view is
//     a flat list computed from canView + ownership/sharing; it ignores
//     folder_id and never returns folders.
//   - createDashboard accepts an optional `folderId` in the body. The folder
//     must be in the same org (and for personal folders, owned by the
//     caller). Folders are org-scoped.
//   - PATCH /api/dashboards/:id/move relocates an existing dashboard into a
//     folder (or to root when folderId is null). Authorization reuses
//     `canMutateDashboard`; folder validation reuses the helper in
//     dashboard-folders.ts.

import { getDefaultConnection, queryConnector, type Connection } from '../connectors/connector';
import { failure, json } from '../lib/http';
import { readOnlySql } from '../sql/policy';
import { loadUploadsCatalog, runUploadsQuery } from './uploads-query';
import {
  handleCreateRefreshSchedule,
  handleDeleteRefreshSchedule,
  handleListRefreshSchedules,
  handleUpdateRefreshSchedule
} from './dashboard-refresh';
import { requireMfaComplianceForActiveOrg } from '../auth/mfa-enforcement';
import type { Env, Identity } from '../types';
import {
  canMutateResource,
  canView,
  createPromotionRequest,
  getResourcePermission,
  updateScope,
  updateSharedWith,
  upsertResourcePermission,
  userCanCreateOrgLevelResource
} from '../permissions';
import type { ResourcePermission, Scope } from '../permissions/types';
import { recordPermissionAudit } from '../permissions/audit-log';
import { resolveFolderForDashboard } from './dashboard-folders';
import { DashboardDSLSchema } from '../agents/dashboard-dsl';
import { dslToSpecV2 } from '../agents/dashboard-convert';
import { DashboardSpecV2Schema } from '../agents/dashboard-spec';
import {
  handleDashboardVariableCreate,
  listDashboardVariables,
  handleDashboardVariableUpdate,
  handleDashboardVariableDelete,
  handleChartBindingsUpdate,
  handleDashboardVariableApply
} from './dashboard-variables';
import { handleV2FilterApply } from './dashboard-filters';

function parseChartSpec(value: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function parseLayout(value: unknown): Record<string, number> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const layout = value as Record<string, unknown>;
  const { x, y, w, h, minW, minH } = layout;
  if (
    typeof x !== 'number' ||
    typeof y !== 'number' ||
    typeof w !== 'number' ||
    typeof h !== 'number' ||
    ![x, y, w, h].every(Number.isFinite)
  ) {
    return null;
  }
  if (x < 0 || y < 0 || w < 1 || w > 12 || h < 1) return null;
  return {
    x: Math.floor(x),
    y: Math.floor(y),
    w: Math.floor(w),
    h: Math.floor(h),
    ...(typeof minW === 'number' ? { minW: Math.floor(minW) } : {}),
    ...(typeof minH === 'number' ? { minH: Math.floor(minH) } : {})
  };
}

function parseStoredLayout(value: string | null): Record<string, number> | null {
  if (!value) return null;
  try {
    return parseLayout(JSON.parse(value));
  } catch {
    return null;
  }
}

interface DashboardRow {
  id: string;
  org_id: string;
  user_id: string;
  title: string;
  is_public: number;
  // Batch 1 (folders): null = unfiled. Never trusted on its own for
  // visibility — `canView` on `resource_permissions` is the only authority.
  folder_id: string | null;
  created_at: string;
  updated_at: string;
  // Batch 4: version snapshot the viewers (canView without canMutate)
  // read. Null for legacy v1-chart boards (no dsl_json) and rows that
  // predate the backfill — the read path falls back to the draft then.
  published_version_id: string | null;
}

interface DashboardResponse {
  id: string;
  title: string;
  isPublic: boolean;
  scope: Scope;
  sharedWithUsers: string[];
  chartCount: number;
  folderId: string | null;
  createdAt: string;
  updatedAt: string;
}

function toSummary(row: DashboardRow, rp: ResourcePermission | null, chartCount: number): DashboardResponse {
  return {
    id: row.id,
    title: row.title,
    isPublic: row.is_public === 1,
    scope: rp?.scope ?? 'personal',
    sharedWithUsers: rp?.sharedWithUsers ?? [],
    chartCount,
    folderId: row.folder_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function safeParseJsonArray(value: string): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((v) => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * Resolve the `data_connections.id` the dashboard's chart refresh would execute
 * against: the org's latest visible connection (workspace flattening -- the
 * project layer is gone). Returns null when none exists. Used by the refresh
 * endpoint to enforce that the actor has canView on the underlying data
 * source before re-running the source SQL.
 */
async function resolveDefaultConnectionId(env: Env, orgId: string): Promise<string | null> {
  const orgRow = await env.DB.prepare(
    'SELECT id FROM data_connections WHERE org_id = ? ORDER BY created_at DESC LIMIT 1'
  )
    .bind(orgId)
    .first<{ id: string }>();
  return orgRow?.id ?? null;
}

/**
 * Pre-compute the actor's ViewContext for canView. Kept as its own function
 * (even though it's now a trivial synchronous object literal, since Batch 5
 * removed project memberships as a canView input) so call sites don't need
 * to change if canView's inputs ever grow again.
 */
async function buildViewContext(_env: Env, ctx: Identity) {
  // Real org, never the synthetic personal namespace (`user:<sub>`) some
  // browser identities carry in `ctx.orgId`. Using the raw value breaks
  // every org-scoped canView check behind this helper (reported as refresh
  // denied on a visible dashboard); every other handler resolves the same
  // way — see semantic-models.ts on why the bare field is a footgun.
  const orgId = ctx.organizationId ?? ctx.orgId;
  return {
    identity: { sub: ctx.sub, orgId, organizationRole: ctx.organizationRole, platformRole: ctx.platformRole }
  };
}

async function canViewDashboard(env: Env, ctx: Identity, rp: ResourcePermission): Promise<boolean> {
  return canView(await buildViewContext(env, ctx), rp);
}

/**
 * Authorization gate for dashboard writes. Now a thin wrapper around the
 * shared canMutateResource (docs/chainlake-permission-model.md §3.4 / §4) --
 * kept as its own exported name since call sites throughout this file
 * already reference `canMutateDashboard` and there's no reason to touch all
 * of them just to rename.
 */
export async function canMutateDashboard(env: Env, ctx: Identity, rp: ResourcePermission): Promise<boolean> {
  return canMutateResource(ctx, rp);
}

export async function handleDashboard(
  env: Env,
  ctx: Identity,
  request: Request,
  url: URL
): Promise<Response> {
  // Server-side MFA enforcement -- gated once here at the top of the
  // dispatcher, covering every dashboard sub-operation below (list,
  // create, delete, chart add/refresh/update, layout, scope, move,
  // etc.) rather than needing a separate call in each one. See
  // auth/mfa-enforcement.ts's header comment for the full "why" and
  // current coverage list.
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  const parts = url.pathname.split('/').filter(Boolean);
  const id = parts[2];

  if (request.method === 'GET' && !id) return listDashboards(env, ctx, url);
  if (request.method === 'POST' && !id) return createDashboard(env, ctx, request);
  // DSL save: POST /api/dashboards/dsl (no dashboard with id 'dsl' can
  // exist — ids are UUIDs — so this branch never collides with id routes).
  if (request.method === 'POST' && id === 'dsl' && !parts[3]) {
    return createDashboardFromDsl(env, ctx, request);
  }
  if (request.method === 'DELETE' && id && !parts[3]) return deleteDashboard(env, ctx, id);

  // Batch SLayer/Phase 4: refresh schedules live under their dashboard.
  // Reads need view; writes need mutate (gated inside the handlers).
  if (id && parts[3] === 'refresh-schedules' && !parts[4]) {
    if (request.method === 'GET') return handleListRefreshSchedules(env, ctx, id, request);
    if (request.method === 'POST') return handleCreateRefreshSchedule(env, ctx, id, request);
  }
  if (id && parts[3] === 'refresh-schedules' && parts[4] && !parts[5]) {
    if (request.method === 'PATCH') return handleUpdateRefreshSchedule(env, ctx, parts[4], request);
    if (request.method === 'DELETE') return handleDeleteRefreshSchedule(env, ctx, parts[4], request);
  }

  if (
    request.method === 'POST' &&
    id &&
    parts[3] === 'charts' &&
    parts[4] &&
    parts[5] === 'refresh'
  ) {
    return refreshDashboardChart(env, ctx, id, parts[4]);
  }

  // Batch C (one-shot dashboard refresh): re-run every refreshable chart on
  // the dashboard in a single call. The console's "Refresh all" button and
  // any future scheduled runner use this instead of N single-chart requests.
  if (request.method === 'POST' && id && parts[3] === 'refresh' && !parts[4]) {
    return refreshAllDashboardCharts(env, ctx, id);
  }

  if (request.method === 'POST' && id && parts[3] === 'charts' && !parts[4]) {
    return addChartToDashboard(env, ctx, id, request);
  }

  // Batch 3b: persist an edited v2 spec (the dashboard editor's Save).
  // Same mutate gate as the other dashboard writes; the spec is validated
  // against the canonical schema before anything is stored.
  if (request.method === 'PATCH' && id && parts[3] === 'dsl' && !parts[4]) {
    return updateDashboardDsl(env, ctx, id, request);
  }

  // Batch 4: version publish / history / rollback. Publish and rollback
  // require canMutate (per the Batch 4 decision: snapshot creation follows
  // the edit gate); visibility elevation keeps using the existing scope
  // promotion flow untouched. History is visible to anyone who canView.
  if (request.method === 'POST' && id && parts[3] === 'publish' && !parts[4]) {
    return publishDashboardVersion(env, ctx, id, request);
  }
  if (request.method === 'GET' && id && parts[3] === 'versions' && !parts[4]) {
    return listDashboardVersions(env, ctx, id);
  }
  if (request.method === 'POST' && id && parts[3] === 'rollback' && !parts[4]) {
    return rollbackDashboardVersion(env, ctx, id, request);
  }

  if (request.method === 'PATCH' && id && parts[3] === 'layout' && !parts[4]) {
    return updateDashboardLayout(env, ctx, id, request);
  }

  if (request.method === 'PATCH' && id && parts[3] === 'charts' && parts[4] && !parts[5]) {
    return updateDashboardChart(env, ctx, id, parts[4], request);
  }

  if (request.method === 'GET' && id && !parts[3]) return getDashboardDetail(env, ctx, id);
  if (request.method === 'PATCH' && id && !parts[3]) return patchDashboardScope(env, ctx, id, request);
  // Batch 1 (folders): relocate an existing dashboard into / out of a folder.
  if (request.method === 'PATCH' && id && parts[3] === 'move' && !parts[4]) {
    return moveDashboard(env, ctx, id, request);
  }

  // Batch 4 (Dashboard Filter / Variable DSL).
  if (parts[3] === 'variables') {
    const varName = parts[4];
    const sub = parts[5];
    if (request.method === 'POST' && !varName) return handleDashboardVariableCreate(env, ctx, id, request);
    if (request.method === 'GET' && !varName) return listDashboardVariables(env, ctx, id);
    if (request.method === 'PATCH' && varName && !sub) return handleDashboardVariableUpdate(env, ctx, id, varName, request);
    if (request.method === 'DELETE' && varName && !sub) return handleDashboardVariableDelete(env, ctx, id, varName);
    if (request.method === 'POST' && varName && sub === 'apply') {
      return handleDashboardVariableApply(env, ctx, id, varName, request);
    }
    return failure('Unsupported variable operation.', 405);
  }

  // Batch 4: update the variable bindings for a single chart instance.
  if (parts[3] === 'chart-bindings' && parts[4] && !parts[5]) {
    if (request.method === 'PATCH') return handleChartBindingsUpdate(env, ctx, id, parts[4], request);
    return failure('Unsupported chart-bindings operation.', 405);
  }

  // Batch 2 (unified spec): apply dimension-bound filter values to a v2
  // dashboard. Read-only w.r.t. stored state (v2 renders live), so unlike
  // the v1 variable-apply path this needs only canView.
  if (parts[3] === 'v2' && parts[4] === 'filter' && !parts[5]) {
    if (request.method === 'POST') return handleV2FilterApply(env, ctx, id, request);
    return failure('Unsupported v2 filter operation.', 405);
  }

  return failure('Unsupported dashboard operation.', 405);
}

interface ListDashboardsOptions {
  /**
   * When true, only dashboards the actor can *mutate* (owner /
   * org admin — see canMutateDashboard) are returned. Used by the agent
   * `list_dashboards` tool: its downstream (`update_dashboard_filter`) writes
   * dashboard variables, which requires canMutate, so surfacing a dashboard the
   * actor can only *view* would only lead to a 403 on the next step. The
   * user-facing Dashboard page always calls this without the flag, so its
   * canView-only ("shared with me") list is unaffected.
   */
  mutableOnly?: boolean;
}

export async function listDashboards(env: Env, ctx: Identity, url: URL, opts: ListDashboardsOptions = {}): Promise<Response> {
  const orgId = ctx.organizationId ?? ctx.orgId;
  // All rows below are org-scoped.
  // Batch 1 (folders): `?folderId=` narrows the list to dashboards filed
  // under a specific folder. Empty string / the literal `"unfiled"` means
  // `folder_id IS NULL`. `?view=shared_with_me` switches the list to the
  // virtual "Shared with me" view (computed from canView + sharing, ignores
  // folder_id by design). `?view=my_drafts` switches to the "My Drafts" view
  // (Batch 3a §1.3): dashboards the caller owns whose resource_permissions
  // scope is `personal`. Like shared_with_me it is a flat, cross-folder view
  // that ignores folder_id.
  const folderIdParam = url.searchParams.get('folderId');
  const viewParam = url.searchParams.get('view');
  const sharedWithMe = viewParam === 'shared_with_me';
  const isMyDrafts = viewParam === 'my_drafts';
  const folderFilter: 'any' | { kind: 'specific'; folderId: string } | { kind: 'unfiled' } = (() => {
    // When a virtual view is requested, `view` wins over `folderId` (same
    // precedence as shared_with_me). `folderId`, if also present, is ignored.
    if (sharedWithMe || isMyDrafts) return 'any';
    if (folderIdParam === null) return 'any';
    if (folderIdParam === '' || folderIdParam === 'unfiled') return { kind: 'unfiled' };
    return { kind: 'specific', folderId: folderIdParam };
  })();

  // Entire org candidate rows, then filter by canView at the application layer
  // (same pattern as data-connections / saved-queries). No SQL-side JSON LIKE.
  const rows = await env.DB.prepare(
    `SELECT id, org_id AS org_id, user_id AS user_id,
            title, is_public AS is_public, folder_id AS folder_id,
            created_at AS created_at, updated_at AS updated_at
       FROM dashboards
      WHERE org_id = ?
      ORDER BY updated_at DESC`
  )
    .bind(orgId)
    .all<DashboardRow>();

  const view = await buildViewContext(env, ctx);

  // Batch-load permission rows.
  const rpById = new Map<string, ResourcePermission>();
  const ids = rows.results.map((r) => r.id);
  if (ids.length > 0) {
    const placeholders = ids.map(() => '?').join(',');
    const rpRows = await env.DB.prepare(
      `SELECT id, resource_type AS resourceType, resource_id AS resourceId, org_id AS orgId,
              owner_user_id AS ownerUserId,
              scope, shared_with_users AS sharedWithUsers,
              promoted_by AS promotedBy, promoted_at AS promotedAt,
              created_at AS createdAt, updated_at AS updatedAt
         FROM resource_permissions
        WHERE resource_type = 'dashboard' AND resource_id IN (${placeholders})`
    )
      .bind(...ids)
      .all<{
        id: string;
        resourceType: 'dashboard';
        resourceId: string;
        orgId: string;
        ownerUserId: string;
        scope: Scope;
        sharedWithUsers: string;
        promotedBy: string | null;
        promotedAt: string | null;
        createdAt: string;
        updatedAt: string;
      }>();
    for (const rp of rpRows.results) {
      rpById.set(rp.resourceId, {
        id: rp.id,
        resourceType: rp.resourceType,
        resourceId: rp.resourceId,
        orgId: rp.orgId,
        ownerUserId: rp.ownerUserId,
        scope: rp.scope,
        sharedWithUsers: safeParseJsonArray(rp.sharedWithUsers),
        promotedBy: rp.promotedBy,
        promotedAt: rp.promotedAt,
        createdAt: rp.createdAt,
        updatedAt: rp.updatedAt
      });
    }
  }

  // Chart counts for the summary (one query for all candidate dashboards).
  const chartCountById = new Map<string, number>();
  if (ids.length > 0) {
    const placeholders = ids.map(() => '?').join(',');
    const counts = await env.DB.prepare(
      `SELECT dashboard_id AS dashboardId, COUNT(*) AS count
         FROM dashboard_charts
        WHERE dashboard_id IN (${placeholders})
        GROUP BY dashboard_id`
    )
      .bind(...ids)
      .all<{ dashboardId: string; count: number }>();
    for (const c of counts.results) chartCountById.set(c.dashboardId, c.count);
  }

  // CRITICAL ORDERING (spec §2.5): canView is the only authority on whether
  // a dashboard is visible. The folderId filter MUST be applied AFTER
  // canView, never before. Applying it before would let "happens to be in
  // folder X" widen a user's view, which is the exact bypass we're
  // guarding against.
  const visible = rows.results.filter((row) => {
    const rp = rpById.get(row.id);
    // Fall back to owner-only if the permission row is somehow missing.
    if (!rp) {
      // Owner-only fallback does NOT consider folder membership — folders
      // are not a permission unit, so a row with no permission record is
      // only visible to its `user_id` (not to anyone who shares the
      // folder).
      if (row.user_id !== ctx.sub) return false;
    } else if (!canView(view, rp)) {
      return false;
    }
    if (sharedWithMe) {
      // "Shared with me" = visible per canView AND the actor is not the
      // owner AND the dashboard is shared (org scope, or in a shared
      // project, or point-to-point via sharedWithUsers). This is a
      // virtual view, never a folder row.
      if (row.user_id === ctx.sub) return false;
      if (!rp) return false; // no permission row, can't be "shared"
      // Only `org` scope (visible to the whole org) plus point-to-point
      // `sharedWithUsers` count as "shared" here.
      const shared = rp.scope === 'org' || rp.sharedWithUsers.includes(ctx.sub);
      if (!shared) return false;
      // Note: folder_id is intentionally NOT considered here. The
      // "Shared with me" view is a flat list — the original owner's
      // folder structure must not leak to the recipient.
    } else if (isMyDrafts) {
      // "My Drafts" (Batch 3a §1.3) = dashboards the actor owns AND whose
      // resource_permissions scope is `personal`. The folder a dashboard is
      // filed under is irrelevant — a personal-scope dashboard is, by
      // definition, visible only to its owner regardless of its folder, so
      // this is a flat cross-folder view. `folder_id` is intentionally NOT
      // considered here, mirroring shared_with_me.
      if (row.user_id !== ctx.sub) return false;
      if (!rp) return false; // no permission row, can't be "personal" scope
      if (rp.scope !== 'personal') return false;
    } else if (folderFilter !== 'any') {
      if (folderFilter.kind === 'unfiled') {
        if (row.folder_id !== null) return false;
      } else {
        if (row.folder_id !== folderFilter.folderId) return false;
      }
    }
    return true;
  });

  // Agent narrowing: the canView-visible set may still include dashboards the
  // actor can only *view* (shared with me, org scope they're not admin of,
  // etc.). For the agent tool we only want dashboards the actor can edit,
  // because update_dashboard_filter writes variables and is gated by
  // canMutateDashboard. Reuse that exact gate rather than re-implementing it.
  let result = visible;
  if (opts?.mutableOnly) {
    const canMutate = await Promise.all(
      visible.map(async (row) => {
        const rp = rpById.get(row.id);
        if (!rp) {
          // No permission row → treat as not-mutable, consistent with
          // loadVisibleDashboard / deleteDashboard (both 404 when rp is
          // missing, regardless of ownership). In practice this should not
          // happen for any dashboard created after the resource_permissions
          // backfill migration; this is a defensive default, not an expected
          // path.
          return false;
        }
        return canMutateDashboard(env, ctx, rp);
      })
    );
    result = visible.filter((_, i) => canMutate[i]);
  }

  return json({
    success: true,
    data: result.map((row) => toSummary(row, rpById.get(row.id) ?? null, chartCountById.get(row.id) ?? 0))
  });
}

interface CreateDashboardBody {
  title?: string;
  isPublic?: boolean;
  /**
   * The chart spec to persist as the dashboard's first chart. When the chart
   * originated from a shared `charts` asset (a `render_chart` / `render_query_metric`
   * result), it carries `chartId` — the id of that asset row. Persisting it into
   * `dashboard_charts.chart_id` is what lets dashboard variables (filter links)
   * re-execute the chart against its underlying metric. Legacy / non-asset specs
   * may omit `chartId`; in that case the chart is stored as a snapshot and is
   * skipped as `legacy_query_id` by the variable apply path (acceptable downgrade,
   * not a bug). Declared here only so the field is reachable; runtime logic in
   * `createDashboard` / `addChartToDashboard` defaults it to `null` when absent.
   */
  chart?: { chartId?: string | null; [key: string]: unknown };
  /**
   * Bulk path (console canvas-save, agent `compose_dashboard`): N chart specs
   * persisted in one call. When present and non-empty it wins over `chart`.
   * Capped at DASHBOARD_MAX_CHARTS.
   */
  charts?: Array<{ chartId?: string | null; [key: string]: unknown }>;
  /**
   * Optional analysis-report Markdown stored in `dashboard_reports` and
   * returned by getDashboardDetail as `report`. Capped at
   * DASHBOARD_REPORT_MAX_LENGTH characters.
   */
  reportMarkdown?: string;
  scope?: string;
  /**
   * Batch 1 (folders): optional. Files the new dashboard into the given
   * (org-scoped) folder; personal folders require the caller to be the
   * folder owner. Validated via `resolveFolderForDashboard`.
   */
  folderId?: string | null;
}

/** Cap for a single dashboard-compose call (create body `charts` / agent tool `chartIds`). */
export const DASHBOARD_MAX_CHARTS = 12;
/** Cap for the `dashboard_reports.markdown` body. */
export const DASHBOARD_REPORT_MAX_LENGTH = 60000;

export interface DashboardChartInput {
  title?: unknown;
  chartId?: string | null;
  [key: string]: unknown;
}

export interface PersistDashboardInput {
  title: string;
  folderId: string | null;
  wantsOrg: boolean;
  charts: DashboardChartInput[];
  reportMarkdown?: string;
}

export type PersistDashboardResult =
  | {
      ok: true;
      dashboardId: string;
      chartInstanceIds: string[];
      scope: Scope;
      isPublic: number;
      now: string;
      promotionWarning?: string;
    }
  | { ok: false; response: Response };

/**
 * Shared insert path for single-chart create, bulk create (`charts` body),
 * and the agent `compose_dashboard` tool. Validates project/folder/chart
 * count, inserts `dashboards` + N `dashboard_charts` rows (+ the
 * `dashboard_reports` row when a report is supplied), writes the
 * resource-permission row, and fires the org promotion request for
 * non-admins — the same Batch 2/3 pattern as the original single-chart
 * create. Validation failures come back as `{ ok: false, response }`
 * (mirroring `resolveFolderForDashboard`'s contract) so HTTP callers can
 * return the response directly and tool callers can rethrow its message.
 */
export async function persistDashboardWithCharts(
  env: Env,
  ctx: Identity,
  input: PersistDashboardInput
): Promise<PersistDashboardResult> {
  const orgId = ctx.organizationId ?? ctx.orgId;
  const title = input.title.trim();
  if (!title) return { ok: false, response: failure('title must not be empty.', 400) };
  if (!Array.isArray(input.charts) || input.charts.length === 0) {
    return { ok: false, response: failure('At least one chart is required.', 400) };
  }
  if (input.charts.length > DASHBOARD_MAX_CHARTS) {
    return {
      ok: false,
      response: failure(`At most ${DASHBOARD_MAX_CHARTS} charts can be saved in one call.`, 400)
    };
  }

  // Batch 1 (folders): validate the requested folder before any INSERT so we
  // never create a dashboard that points at a non-existent /
  // someone-else's-personal folder. Folders are org-scoped.
  const requestedFolderId = input.folderId?.trim() ? input.folderId.trim() : null;
  if (requestedFolderId) {
    const resolved = await resolveFolderForDashboard(env, ctx, requestedFolderId);
    if ('response' in resolved) return { ok: false, response: resolved.response };
  }

  const report = typeof input.reportMarkdown === 'string' ? input.reportMarkdown.trim() : '';
  if (report.length > DASHBOARD_REPORT_MAX_LENGTH) {
    return {
      ok: false,
      response: failure(
        `reportMarkdown must be ${DASHBOARD_REPORT_MAX_LENGTH} characters or fewer.`,
        400
      )
    };
  }

  const wantsOrg = input.wantsOrg;
  const isOrgAdmin = await userCanCreateOrgLevelResource(env, ctx);

  // Default scope is personal regardless of project context -- Batch 5
  // retired `project` scope entirely (docs §3.1/§7); a project is now just
  // an organizational folder, not a visibility tier, so filing a dashboard
  // into a project folder no longer implies sharing it with anyone.
  let scope: Scope = 'personal';
  if (wantsOrg && isOrgAdmin) {
    scope = 'org';
  }

  const dashboardId = crypto.randomUUID();
  const now = new Date().toISOString();
  const isPublic = scope === 'org' ? 1 : 0;
  const chartInstanceIds = input.charts.map(() => crypto.randomUUID());

  await env.DB.batch([
    env.DB
      .prepare(
        'INSERT INTO dashboards (id, org_id, user_id, title, is_public, folder_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .bind(dashboardId, orgId, ctx.sub, title, isPublic, requestedFolderId, now, now),
    ...input.charts.map((chart, index) =>
      env.DB
        .prepare(
          // Persist `chart_id` (the shared `charts` asset id, if the spec carries
          // one) so dashboard variables can re-execute metric-backed charts instead
          // of treating them as legacy `query_id` snapshots. Missing `chartId` is a
          // normal case (historical / non-asset specs) and falls back to NULL.
          'INSERT INTO dashboard_charts (id, dashboard_id, chart_id, title, chart_spec_json, position, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
        )
        .bind(
          chartInstanceIds[index],
          dashboardId,
          typeof chart.chartId === 'string' ? chart.chartId : null,
          typeof chart.title === 'string' && chart.title.trim() ? chart.title.trim() : title,
          JSON.stringify(chart),
          index,
          now
        )
    ),
    ...(report
      ? [
          env.DB
            .prepare(
              'INSERT INTO dashboard_reports (dashboard_id, markdown, updated_at) VALUES (?, ?, ?)'
            )
            .bind(dashboardId, report, now)
        ]
      : [])
  ]);

  await upsertResourcePermission(env, {
    resourceType: 'dashboard',
    resourceId: dashboardId,
    orgId,
    ownerUserId: ctx.sub,
    scope,
    promotedBy: scope === 'org' ? ctx.sub : null,
    promotedAt: scope === 'org' ? now : null
  });

  // A non-org-admin who asked for org-wide sharing gets a promotion request so
  // the intent is not silently dropped (Batch 2/3 pattern).
  let promotionWarning: string | undefined;
  if (wantsOrg && !isOrgAdmin) {
    try {
      await createPromotionRequest(env, {
        resourceType: 'dashboard',
        resourceId: dashboardId,
        orgId,
        requestedBy: ctx.sub,
        requestedScope: 'org',
        reason: 'Dashboard requested org-wide visibility.'
      });
    } catch (promoError) {
      // The dashboard was created at personal scope; a failed promotion request
      // should not fail the whole create. Surface a warning in the response.
      console.error('dashboard promotion request failed', {
        dashboardId,
        error: promoError instanceof Error ? promoError.message : String(promoError)
      });
      promotionWarning = promoError instanceof Error ? promoError.message : 'Promotion request failed.';
    }
  }

  return { ok: true, dashboardId, chartInstanceIds, scope, isPublic, now, promotionWarning };
}

/** Fetch the stored analysis report for a dashboard, if any. */
export async function getDashboardReport(
  env: Env,
  dashboardId: string
): Promise<{ markdown: string; updatedAt: string } | null> {
  const row = await env.DB.prepare(
    'SELECT markdown, updated_at AS updatedAt FROM dashboard_reports WHERE dashboard_id = ?'
  )
    .bind(dashboardId)
    .first<{ markdown: string; updatedAt: string }>();
  return row ?? null;
}

/**
 * POST /api/dashboards/dsl — persist an Agent-generated Dashboard DSL
 * (from the `render_dashboard` tool) as a personal dashboard row.
 * Unlike createDashboard (which requires chart assets in
 * `dashboard_charts`), DSL dashboards carry their board in `dsl_json`.
 * Batch 1 unified spec: the v1 DSL is accepted as input, converted
 * deterministically to DashboardSpecV2, and stored as v2. { ok: true, id }.
 */
async function createDashboardFromDsl(
  env: Env,
  ctx: Identity,
  request: Request
): Promise<Response> {
  let body: { dsl?: unknown };
  try {
    body = (await request.json()) as { dsl?: unknown };
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }
  const parsed = DashboardDSLSchema.safeParse(body.dsl);
  if (!parsed.success) {
    return failure(`Invalid dashboard DSL: ${parsed.error.message}`, 400);
  }
  // Batch 1 unified spec: new agent dashboards are always stored as v2.
  // The v1 DSL stays an input convenience format — converted here with the
  // deterministic template mapper, then validated before persistence.
  let stored: unknown;
  try {
    stored = dslToSpecV2(parsed.data);
    DashboardSpecV2Schema.parse(stored);
  } catch (error) {
    return failure(
      error instanceof Error ? `DSL conversion failed: ${error.message}` : 'DSL conversion failed.',
      400
    );
  }
  const orgId = ctx.organizationId ?? ctx.orgId;
  const dashboardId = crypto.randomUUID();
  const now = new Date().toISOString();
  // Batch 4: seed the v1 published version so viewers have content from
  // creation; later edits only touch the draft until the next publish.
  const versionId = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(
      'INSERT INTO dashboards (id, org_id, user_id, title, is_public, folder_id, dsl_json, published_version_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(
      dashboardId,
      orgId,
      ctx.sub,
      parsed.data.title,
      0,
      null,
      JSON.stringify(stored),
      versionId,
      now,
      now
    ),
    env.DB.prepare(
      `INSERT INTO dashboard_versions (id, dashboard_id, version_no, spec_json, state, created_by, created_at, note)
       VALUES (?, ?, 1, ?, 'published', ?, ?, 'Initial version')`
    ).bind(versionId, dashboardId, JSON.stringify(stored), ctx.sub, now)
  ]);
  // The permission row is the only visibility authority: without it the
  // board is invisible on every gated read path (detail, versions,
  // publish). Default scope is personal, same as the chart-compose path.
  await upsertResourcePermission(env, {
    resourceType: 'dashboard',
    resourceId: dashboardId,
    orgId,
    ownerUserId: ctx.sub,
    scope: 'personal'
  });
  return json({ ok: true, id: dashboardId });
}

async function createDashboard(env: Env, ctx: Identity, request: Request): Promise<Response> {
  let body: CreateDashboardBody;
  try {
    body = (await request.json()) as CreateDashboardBody;
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }
  const title = body.title?.trim();
  const bulkCharts = Array.isArray(body.charts) ? body.charts : [];
  const singleChart =
    body.chart && typeof body.chart === 'object' && !Array.isArray(body.chart) ? body.chart : null;
  const charts = bulkCharts.length > 0 ? bulkCharts : singleChart ? [singleChart] : [];
  if (!title || charts.length === 0) {
    return failure('title and chart are required.');
  }

  const requestedFolderId = typeof body.folderId === 'string' && body.folderId.trim() ? body.folderId.trim() : null;
  const wantsOrg = body.isPublic === true || body.scope === 'org';

  const result = await persistDashboardWithCharts(env, ctx, {
    title,
    folderId: requestedFolderId,
    wantsOrg,
    charts,
    reportMarkdown: typeof body.reportMarkdown === 'string' ? body.reportMarkdown : undefined
  });
  if (!result.ok) return result.response;

  const { dashboardId, chartInstanceIds, scope, isPublic, now, promotionWarning } = result;
  const data = {
    id: dashboardId,
    chartId: chartInstanceIds[0],
    title,
    isPublic,
    scope,
    chartCount: charts.length,
    folderId: requestedFolderId,
    createdAt: now,
    updatedAt: now,
    ...(promotionWarning ? { promotionWarning } : {})
  };
  return json({ success: true, data }, 201);
}

async function deleteDashboard(env: Env, ctx: Identity, id: string): Promise<Response> {
  const orgId = ctx.organizationId ?? ctx.orgId;
  const rp = await getResourcePermission(env, 'dashboard', id);
  if (!rp || rp.orgId !== orgId) return failure('Dashboard not found.', 404);
  if (!(await canViewDashboard(env, ctx, rp))) return failure('Dashboard not found.', 404);
  if (!(await canMutateDashboard(env, ctx, rp))) {
    return failure('Only the resource owner or an org admin can delete this dashboard.', 403);
  }

  await env.DB.batch([
    env.DB.prepare('DELETE FROM dashboard_charts WHERE dashboard_id = ?').bind(id),
    env.DB.prepare('DELETE FROM dashboard_chart_assets WHERE dashboard_id = ?').bind(id),
    env.DB.prepare('DELETE FROM dashboard_reports WHERE dashboard_id = ?').bind(id),
    env.DB.prepare('DELETE FROM dashboards WHERE id = ? AND org_id = ?').bind(id, orgId),
    env.DB.prepare("DELETE FROM resource_permissions WHERE resource_type = 'dashboard' AND resource_id = ?").bind(id)
  ]);
  return json({ success: true });
}

interface MoveDashboardBody {
  folderId?: string | null;
}

/**
 * PATCH /api/dashboards/:id/move — relocate a dashboard into / out of a
 * folder. Authorization reuses `canMutateDashboard` (the same rule that
 * gates delete / scope-change / chart edits) so "I can edit it" implies "I
 * can move it". Folder validation reuses `resolveFolderForDashboard` so
 * the cross-project + personal-folder-owner rules stay in one place.
 *
 * `folderId: null` (or missing) un-files the dashboard (sets folder_id NULL,
 * which is the "Unfiled" state).
 */
async function moveDashboard(env: Env, ctx: Identity, id: string, request: Request): Promise<Response> {
  const rp = await loadVisibleDashboard(env, ctx, id);
  if (rp instanceof Response) return rp;
  if (!(await canMutateDashboard(env, ctx, rp))) {
    return failure('Only the resource owner or an org admin can move this dashboard.', 403);
  }

  let body: MoveDashboardBody;
  try {
    body = (await request.json()) as MoveDashboardBody;
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }

  // `folderId: null` / missing / empty string all un-file. Treat them the
  // same — the UI will send `null` explicitly when dragging to "Unfiled".
  const nextFolderId = typeof body.folderId === 'string' && body.folderId.trim() ? body.folderId.trim() : null;

  // Folders are org-scoped (workspace flattening): any dashboard in the
  // caller's org can be filed into any folder in the same org.
  const orgId = ctx.organizationId ?? ctx.orgId;
  const currentRow = await loadDashboardRow(env, orgId, id);
  if (!currentRow) return failure('Dashboard not found.', 404);

  if (nextFolderId !== null) {
    const resolved = await resolveFolderForDashboard(env, ctx, nextFolderId);
    if ('response' in resolved) return resolved.response;
  }

  // No-op short-circuit: avoid bumping updated_at when nothing actually
  // changes. Cheap and keeps the dashboard list order stable.
  if (currentRow.folder_id === nextFolderId) {
    return json({ success: true, data: { id, folderId: nextFolderId, updatedAt: currentRow.updated_at } });
  }

  const now = new Date().toISOString();
  // Single UPDATE: bumping updated_at alongside folder_id keeps the
  // "Recently updated" sort in the sidebar responsive to moves.
  await env.DB.prepare('UPDATE dashboards SET folder_id = ?, updated_at = ? WHERE id = ? AND org_id = ?')
    .bind(nextFolderId, now, id, orgId)
    .run();
  return json({ success: true, data: { id, folderId: nextFolderId, updatedAt: now } });
}

/**
 * Load the dashboard's permission row, verifying the actor can see it.
 * Returns a 404 Response when missing / not visible, or the row otherwise.
 */
export async function loadVisibleDashboard(env: Env, ctx: Identity, id: string): Promise<ResourcePermission | Response> {
  const orgId = ctx.organizationId ?? ctx.orgId;
  const rp = await getResourcePermission(env, 'dashboard', id);
  if (!rp || rp.orgId !== orgId) return failure('Dashboard not found.', 404);
  if (!(await canViewDashboard(env, ctx, rp))) return failure('Dashboard not found.', 404);
  return rp;
}

/** Load a dashboard row (after the caller has verified canView). */
export async function loadDashboardRow(env: Env, orgId: string, id: string): Promise<DashboardRow | null> {
  return env.DB.prepare(
    `SELECT id, org_id AS org_id, user_id AS user_id,
            title, is_public AS is_public, folder_id AS folder_id,
            created_at AS created_at, updated_at AS updated_at,
            published_version_id AS published_version_id
       FROM dashboards WHERE id = ? AND org_id = ? LIMIT 1`
  )
    .bind(id, orgId)
    .first<DashboardRow>();
}

/**
 * PATCH /api/dashboards/:id/dsl — persist an edited DashboardSpecV2
 * (the dashboard editor's Save button). Same mutate gate as the other
 * dashboard writes; the body is validated against the canonical schema.
 */
async function updateDashboardDsl(env: Env, ctx: Identity, id: string, request: Request): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;
  const rp = await loadVisibleDashboard(env, ctx, id);
  if (rp instanceof Response) return rp;
  if (!(await canMutateDashboard(env, ctx, rp))) {
    return failure('Only the resource owner or an org admin can edit dashboards.', 403);
  }
  let body: { spec?: unknown };
  try {
    body = (await request.json()) as { spec?: unknown };
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }
  const parsed = DashboardSpecV2Schema.safeParse(body.spec);
  if (!parsed.success) {
    return failure(`Invalid dashboard spec: ${parsed.error.message}`, 400);
  }
  const now = new Date().toISOString();
  const orgId = ctx.organizationId ?? ctx.orgId;
  const updated = await env.DB.prepare(
    'UPDATE dashboards SET dsl_json = ?, dsl_rev = dsl_rev + 1, updated_at = ? WHERE id = ? AND org_id = ?'
  )
    .bind(JSON.stringify(parsed.data), now, id, orgId)
    .run();
  if ((updated.meta.changes ?? 0) === 0) return failure('Dashboard not found.', 404);
  return json({ success: true, data: { updatedAt: now } });
}

// ---------------------------------------------------------------------------
// Versions — Batch 4 draft / publish (gateway canonical)
// ---------------------------------------------------------------------------

interface VersionRow {
  id: string;
  version_no: number;
  spec_json: string;
  state: string;
  created_by: string;
  created_at: string;
  note: string | null;
}

async function nextVersionNo(env: Env, dashboardId: string): Promise<number> {
  const row = await env.DB.prepare(
    'SELECT COALESCE(MAX(version_no), 0) AS maxNo FROM dashboard_versions WHERE dashboard_id = ?'
  )
    .bind(dashboardId)
    .first<{ maxNo: number }>();
  return (row?.maxNo ?? 0) + 1;
}

/** Parse the draft (dashboards.dsl_json); 400 when missing or corrupt. */
async function loadDraftSpec(
  env: Env,
  orgId: string,
  id: string
): Promise<{ ok: true; spec: unknown } | { ok: false; response: Response }> {
  const row = await env.DB.prepare('SELECT dsl_json AS dslJson FROM dashboards WHERE id = ? AND org_id = ?')
    .bind(id, orgId)
    .first<{ dslJson: string | null }>();
  if (!row?.dslJson) {
    return { ok: false, response: failure('Only v2 dashboards (with a spec draft) support versions.', 400) };
  }
  let spec: unknown;
  try {
    spec = JSON.parse(row.dslJson);
  } catch {
    return { ok: false, response: failure('Stored draft spec is corrupt.', 400) };
  }
  const parsed = DashboardSpecV2Schema.safeParse(spec);
  if (!parsed.success) {
    return { ok: false, response: failure(`Stored draft spec is invalid: ${parsed.error.message}`, 400) };
  }
  return { ok: true, spec: parsed.data };
}

/**
 * POST /api/dashboards/:id/publish — snapshot the current draft as a new
 * published version. canMutate gate (edit permission implies publish
 * permission, per the Batch 4 decision); visibility elevation is NOT part
 * of publish and keeps using the existing scope promotion flow.
 */
async function publishDashboardVersion(env: Env, ctx: Identity, id: string, request: Request): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;
  const rp = await loadVisibleDashboard(env, ctx, id);
  if (rp instanceof Response) return rp;
  if (!(await canMutateDashboard(env, ctx, rp))) {
    return failure('Only the resource owner or an org admin can publish dashboards.', 403);
  }
  let body: { note?: unknown };
  try {
    body = (await request.json()) as { note?: unknown };
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }
  const note = typeof body.note === 'string' && body.note.trim() ? body.note.trim().slice(0, 500) : null;
  const orgId = ctx.organizationId ?? ctx.orgId;
  const draft = await loadDraftSpec(env, orgId, id);
  if (!draft.ok) return draft.response;

  const now = new Date().toISOString();
  const versionId = crypto.randomUUID();
  const versionNo = await nextVersionNo(env, id);
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO dashboard_versions (id, dashboard_id, version_no, spec_json, state, created_by, created_at, note)
       VALUES (?, ?, ?, ?, 'published', ?, ?, ?)`
    ).bind(versionId, id, versionNo, JSON.stringify(draft.spec), ctx.sub, now, note),
    env.DB.prepare('UPDATE dashboards SET published_version_id = ?, updated_at = ? WHERE id = ? AND org_id = ?').bind(
      versionId,
      now,
      id,
      orgId
    )
  ]);
  await recordPermissionAudit(env, {
    orgId,
    resourceType: 'dashboard',
    resourceId: id,
    action: 'version_published',
    actorUserId: ctx.sub,
    after: { versionNo, note }
  });
  return json({ success: true, data: { versionNo, updatedAt: now } }, 201);
}

/**
 * GET /api/dashboards/:id/versions — version history for anyone who can
 * view the board. Newest first, with full specs so history is viewable.
 */
async function listDashboardVersions(env: Env, ctx: Identity, id: string): Promise<Response> {
  const rp = await loadVisibleDashboard(env, ctx, id);
  if (rp instanceof Response) return rp;
  const rows = await env.DB.prepare(
    `SELECT id, version_no AS versionNo, spec_json AS specJson, state, created_by AS createdBy,
            created_at AS createdAt, note
       FROM dashboard_versions WHERE dashboard_id = ? ORDER BY version_no DESC`
  )
    .bind(id)
    .all<VersionRow & { versionNo: number; specJson: string; createdBy: string; createdAt: string }>();
  const orgId = ctx.organizationId ?? ctx.orgId;
  const publishedId = (
    await env.DB.prepare('SELECT published_version_id AS v FROM dashboards WHERE id = ? AND org_id = ?')
      .bind(id, orgId)
      .first<{ v: string | null }>()
  )?.v;
  return json({
    success: true,
    data: (rows.results ?? []).map((row) => ({
      id: row.id,
      versionNo: row.versionNo,
      state: row.state,
      createdBy: row.createdBy,
      createdAt: row.createdAt,
      note: row.note,
      isCurrent: row.id === publishedId,
      spec: JSON.parse(row.specJson)
    }))
  });
}

/**
 * POST /api/dashboards/:id/rollback — restore a historical version. The
 * rollback itself is a NEW published version (history is never rewritten)
 * and the draft is reset to the same spec, so editors and viewers agree
 * again immediately. Same canMutate gate as publish.
 */
async function rollbackDashboardVersion(env: Env, ctx: Identity, id: string, request: Request): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;
  const rp = await loadVisibleDashboard(env, ctx, id);
  if (rp instanceof Response) return rp;
  if (!(await canMutateDashboard(env, ctx, rp))) {
    return failure('Only the resource owner or an org admin can roll back dashboards.', 403);
  }
  let body: { versionNo?: unknown };
  try {
    body = (await request.json()) as { versionNo?: unknown };
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }
  if (typeof body.versionNo !== 'number' || !Number.isInteger(body.versionNo) || body.versionNo < 1) {
    return failure('versionNo must be a positive integer.', 400);
  }
  const target = await env.DB.prepare(
    'SELECT id, version_no AS versionNo, spec_json AS specJson FROM dashboard_versions WHERE dashboard_id = ? AND version_no = ?'
  )
    .bind(id, body.versionNo)
    .first<{ id: string; versionNo: number; specJson: string }>();
  if (!target) return failure('Version not found.', 404);
  let spec: unknown;
  try {
    spec = JSON.parse(target.specJson);
  } catch {
    return failure('Stored version spec is corrupt.', 400);
  }
  if (!DashboardSpecV2Schema.safeParse(spec).success) {
    return failure('Stored version spec is invalid.', 400);
  }

  const orgId = ctx.organizationId ?? ctx.orgId;
  const now = new Date().toISOString();
  const versionId = crypto.randomUUID();
  const versionNo = await nextVersionNo(env, id);
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO dashboard_versions (id, dashboard_id, version_no, spec_json, state, created_by, created_at, note)
       VALUES (?, ?, ?, ?, 'published', ?, ?, ?)`
    ).bind(versionId, id, versionNo, JSON.stringify(spec), ctx.sub, now, `Rollback to v${target.versionNo}`),
    env.DB.prepare(
      'UPDATE dashboards SET dsl_json = ?, published_version_id = ?, dsl_rev = dsl_rev + 1, updated_at = ? WHERE id = ? AND org_id = ?'
    ).bind(JSON.stringify(spec), versionId, now, id, orgId)
  ]);
  await recordPermissionAudit(env, {
    orgId,
    resourceType: 'dashboard',
    resourceId: id,
    action: 'version_rolled_back',
    actorUserId: ctx.sub,
    after: { versionNo, fromVersionNo: target.versionNo }
  });
  return json({ success: true, data: { versionNo, updatedAt: now } }, 201);
}

async function getDashboardDetail(env: Env, ctx: Identity, id: string): Promise<Response> {
  const rp = await loadVisibleDashboard(env, ctx, id);
  if (rp instanceof Response) return rp;
  const orgId = ctx.organizationId ?? ctx.orgId;
  const row = await loadDashboardRow(env, orgId, id);
  if (!row) return failure('Dashboard not found.', 404);

  const charts = await env.DB.prepare(
    `SELECT dashboard_charts.id, dashboard_charts.title, dashboard_charts.chart_id AS assetId,
       dashboard_charts.chart_spec_json AS spec, dashboard_charts.layout_json AS layout,
       dashboard_charts.bound_variables_json AS boundVariables,
       queries.session_id AS sourceSessionId
      FROM dashboard_charts
      LEFT JOIN charts ON charts.id = dashboard_charts.chart_id
      LEFT JOIN queries ON queries.id = charts.query_id
      WHERE dashboard_charts.dashboard_id = ? ORDER BY dashboard_charts.position`
  )
    .bind(id)
    .all<{ id: string; title: string; assetId: string | null; spec: string; layout: string | null; boundVariables: string | null; sourceSessionId: string | null }>();

  const chartCount = await env.DB.prepare('SELECT COUNT(*) AS count FROM dashboard_charts WHERE dashboard_id = ?')
    .bind(id)
    .first<{ count: number }>();

  const variables = await env.DB.prepare(
    'SELECT id, name, type, config_json AS configJson FROM dashboard_variables WHERE dashboard_id = ? ORDER BY name'
  )
    .bind(id)
    .all<{ id: string; name: string; type: string; configJson: string }>();

  const report = await getDashboardReport(env, id);

  // P1 workspace: persisted DSL (if any) rides along so the session
  // workspace can render saved boards inline without refetching.
  // Additive and optional — old consoles ignore unknown fields.
  //
  // Batch 4 draft/publish split: editors (canMutate) read the draft
  // (`dsl_json`); viewers read the published snapshot. Boards without any
  // published version (legacy v1-chart boards, pre-backfill rows) fall
  // back to the draft so nothing goes blank.
  const editable = await canMutateDashboard(env, ctx, rp);
  const draftRow = await env.DB.prepare(
    'SELECT dsl_json AS dslJson, published_version_id AS publishedVersionId FROM dashboards WHERE id = ?'
  )
    .bind(id)
    .first<{ dslJson: string | null; publishedVersionId: string | null }>();
  let dsl: unknown = null;
  let publishedVersionNo: number | null = null;
  const parseSpec = (raw: string | null): unknown => {
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  };
  if (editable) {
    dsl = parseSpec(draftRow?.dslJson ?? null);
  } else if (draftRow?.publishedVersionId) {
    const published = await env.DB.prepare(
      'SELECT spec_json AS specJson, version_no AS versionNo FROM dashboard_versions WHERE id = ?'
    )
      .bind(draftRow.publishedVersionId)
      .first<{ specJson: string; versionNo: number }>();
    if (published) {
      dsl = parseSpec(published.specJson);
      publishedVersionNo = published.versionNo;
    } else {
      dsl = parseSpec(draftRow?.dslJson ?? null);
    }
  } else {
    dsl = parseSpec(draftRow?.dslJson ?? null);
  }
  if (publishedVersionNo === null && draftRow?.publishedVersionId) {
    const published = await env.DB.prepare('SELECT version_no AS versionNo FROM dashboard_versions WHERE id = ?')
      .bind(draftRow.publishedVersionId)
      .first<{ versionNo: number }>();
    publishedVersionNo = published?.versionNo ?? null;
  }

  return json({
    success: true,
    data: {
      ...toSummary(row, rp, chartCount?.count ?? 0),
      dsl,
      // Batch 4: lets the console gate the editor/publish affordances and
      // label the version a viewer is looking at. Additive — old consoles
      // ignore unknown fields.
      canMutate: editable,
      publishedVersionNo,
      report: report ? { markdown: report.markdown, updatedAt: report.updatedAt } : null,
      variables: variables.results.map((v) => ({
        id: v.id,
        name: v.name,
        type: v.type,
        config: (() => {
          try {
            const parsed = JSON.parse(v.configJson);
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
          } catch {
            return {};
          }
        })()
      })),
      charts: charts.results.map((chart) => ({
        id: chart.id,
        title: chart.title,
        assetId: chart.assetId,
        sourceSessionId: chart.sourceSessionId,
        spec: JSON.parse(chart.spec),
        layout: parseStoredLayout(chart.layout),
        boundVariables: safeParseJsonArray(chart.boundVariables ?? '')
      }))
    }
  });
}

async function patchDashboardScope(env: Env, ctx: Identity, id: string, request: Request): Promise<Response> {
  const rp = await loadVisibleDashboard(env, ctx, id);
  if (rp instanceof Response) return rp;
  if (!(await canMutateDashboard(env, ctx, rp))) {
    return failure('Only the resource owner or an org admin can change dashboard sharing.', 403);
  }

  let body: { scope?: string; isPublic?: boolean; title?: unknown };
  try {
    body = (await request.json()) as { scope?: string; isPublic?: boolean; title?: unknown };
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }

  // Validate against the raw string BEFORE casting -- `body.scope` is
  // untrusted request input, and a client could still literally send
  // `"project"` even though `Scope` itself no longer includes it (Batch 5
  // retired `project` scope entirely, docs §3.1/§7). Casting first and
  // comparing against the narrowed type after would silently let a stray
  // "project" value slip through as neither rejected nor a valid Scope.
  if (body.scope !== undefined && body.scope !== 'personal' && body.scope !== 'org') {
    return failure('scope must be one of personal, org.', 400);
  }
  const target = body.scope as Scope | undefined;
  // Also accept the legacy isPublic boolean as a scope intent.
  const wantsOrg = body.isPublic === true;
  const effectiveTarget: Scope | undefined = target ?? (wantsOrg ? 'org' : undefined);

  const title = typeof body.title === 'string' ? body.title : undefined;
  if (effectiveTarget === undefined && title === undefined) {
    return failure('scope, isPublic, or title is required.', 400);
  }

  if (effectiveTarget === 'org' && ctx.organizationRole !== 'org:admin') {
    return failure('Only an Org Admin can set a dashboard to org scope directly. Request org-wide sharing instead.', 403);
  }

  if (title !== undefined) {
    const trimmed = title.trim();
    if (trimmed.length === 0) {
      return failure('title must not be empty.', 400);
    }
    if (title.length > 255) {
      return failure('title must be 255 characters or fewer.', 400);
    }
  }

  const orgId = ctx.organizationId ?? ctx.orgId;

  let updated: ResourcePermission | null = null;
  if (effectiveTarget) {
    updated = await updateScope(env, 'dashboard', id, { targetScope: effectiveTarget, actorUserId: ctx.sub });
  }

  if (title !== undefined) {
    await env.DB.prepare('UPDATE dashboards SET title = ?, updated_at = ? WHERE id = ? AND org_id = ?')
      .bind(title.trim(), new Date().toISOString(), id, orgId)
      .run();
  }

  // The scope-change hook kept dashboards.is_public in sync.
  const row = await loadDashboardRow(env, orgId, id);
  const chartCount = await env.DB.prepare('SELECT COUNT(*) AS count FROM dashboard_charts WHERE dashboard_id = ?')
    .bind(id)
    .first<{ count: number }>();
  return json({
    success: true,
    data: toSummary(row ?? (await loadDashboardRow(env, orgId, id))!, updated ?? rp, chartCount?.count ?? 0)
  });
}

async function addChartToDashboard(env: Env, ctx: Identity, id: string, request: Request): Promise<Response> {
  const rp = await loadVisibleDashboard(env, ctx, id);
  if (rp instanceof Response) return rp;
  if (!(await canMutateDashboard(env, ctx, rp))) {
    return failure('Only the resource owner or an org admin can add charts.', 403);
  }

  const body = (await request.json()) as { chart?: { title?: string; chartId?: string | null } };
  if (!body.chart) return failure('chart is required.');

  const orgId = ctx.organizationId ?? ctx.orgId;
  const position = await env.DB
    .prepare('SELECT COUNT(*) AS count FROM dashboard_charts WHERE dashboard_id = ?')
    .bind(id)
    .first<{ count: number }>();
  const dashboardChartId = crypto.randomUUID();
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB
      .prepare(
        // Persist `chart_id` (the shared `charts` asset id, if the spec carries
        // one) so dashboard variables can re-execute metric-backed charts instead
        // of treating them as legacy `query_id` snapshots. Missing `chartId` is a
        // normal case (historical / non-asset specs) and falls back to NULL.
        'INSERT INTO dashboard_charts (id, dashboard_id, chart_id, title, chart_spec_json, position, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .bind(dashboardChartId, id, body.chart.chartId ?? null, body.chart.title || 'Chart result', JSON.stringify(body.chart), position?.count || 0, now),
    env.DB.prepare('UPDATE dashboards SET updated_at = ? WHERE id = ? AND org_id = ?').bind(now, id, orgId)
  ]);
  return json({ success: true, data: { id: dashboardChartId } }, 201);
}

async function updateDashboardLayout(env: Env, ctx: Identity, id: string, request: Request): Promise<Response> {
  const rp = await loadVisibleDashboard(env, ctx, id);
  if (rp instanceof Response) return rp;
  if (!(await canMutateDashboard(env, ctx, rp))) {
    return failure('Only the resource owner or an org admin can change the layout.', 403);
  }

  const body = (await request.json()) as { layouts?: Array<{ id?: string; layout?: unknown }> };
  if (!Array.isArray(body.layouts) || !body.layouts.length) return failure('layouts are required.');

  const updates = body.layouts.map((entry) => ({
    id: entry.id,
    layout: parseLayout(entry.layout)
  }));
  if (updates.some((entry) => !entry.id || !entry.layout)) return failure('Each layout must be valid.');

  const orgId = ctx.organizationId ?? ctx.orgId;
  const now = new Date().toISOString();
  await env.DB.batch([
    ...updates.map((entry) =>
      env.DB
        .prepare('UPDATE dashboard_charts SET layout_json = ? WHERE id = ? AND dashboard_id = ?')
        .bind(JSON.stringify(entry.layout), entry.id, id)
    ),
    env.DB.prepare('UPDATE dashboards SET updated_at = ? WHERE id = ? AND org_id = ?').bind(now, id, orgId)
  ]);
  return json({ success: true, data: { updatedAt: now } });
}

async function updateDashboardChart(env: Env, ctx: Identity, id: string, chartId: string, request: Request): Promise<Response> {
  const rp = await loadVisibleDashboard(env, ctx, id);
  if (rp instanceof Response) return rp;
  if (!(await canMutateDashboard(env, ctx, rp))) {
    return failure('Only the resource owner or an org admin can edit charts.', 403);
  }

  const body = (await request.json()) as { title?: string; spec?: unknown };
  if (!body.title?.trim() || !body.spec || typeof body.spec !== 'object' || Array.isArray(body.spec)) {
    return failure('title and chart specification are required.');
  }

  const orgId = ctx.organizationId ?? ctx.orgId;
  const chart = await env.DB
    .prepare(
      'SELECT dashboard_charts.id FROM dashboard_charts JOIN dashboards ON dashboards.id = dashboard_charts.dashboard_id WHERE dashboard_charts.id = ? AND dashboard_charts.dashboard_id = ? AND dashboards.org_id = ?'
    )
    .bind(chartId, id, orgId)
    .first();
  if (!chart) return failure('Chart not found.', 404);

  const now = new Date().toISOString();
  const spec = { ...(body.spec as Record<string, unknown>), title: body.title.trim() };
  await env.DB.batch([
    env.DB
      .prepare('UPDATE dashboard_charts SET title = ?, chart_spec_json = ? WHERE id = ?')
      .bind(body.title.trim(), JSON.stringify(spec), chartId),
    env.DB.prepare('UPDATE dashboards SET updated_at = ? WHERE id = ? AND org_id = ?').bind(now, id, orgId)
  ]);
  return json({ success: true, data: { id: chartId, title: body.title.trim(), spec } });
}

interface RefreshGate {
  orgId: string;
  dashboard: DashboardRow;
  /** Null when the dashboard's scope has no live data connection (uploads-only projects). */
  conn: Connection | null;
  /**
   * Why live-source charts cannot run (null when they can). Uploads charts
   * never consult this — they run against the caller's own upload tables.
   */
  dataSourceError: 'missing' | 'no-permission' | 'denied' | null;
}

type RefreshGateFailure = { ok: false; response: Response };

/**
 * A chart snapshot belongs to "My Uploads" (DuckDB over the caller's own
 * uploaded tables) when it carries the uploads marker. `render_chart` has
 * written `dataConnectionId: '__uploads__'` (plus `source.id`) since the
 * compose_dashboard release; older snapshots predate the marker and fall
 * through to the live path when a live source exists, or to the uploads
 * attempt when none does (see the refresh handlers).
 */
function isUploadsSpec(spec: Record<string, unknown>): boolean {
  if (spec.dataConnectionId === '__uploads__') return true;
  const source = spec.source;
  if (source && typeof source === 'object' && !Array.isArray(source)) {
    if ((source as Record<string, unknown>).id === '__uploads__') return true;
  }
  return false;
}

/** True when the spec names a concrete live source (any marker that is not uploads). */
function hasLiveMarker(spec: Record<string, unknown>): boolean {
  if (
    typeof spec.dataConnectionId === 'string' &&
    spec.dataConnectionId.trim() &&
    spec.dataConnectionId !== '__uploads__'
  ) {
    return true;
  }
  const source = spec.source;
  if (source && typeof source === 'object' && !Array.isArray(source)) {
    const id = (source as Record<string, unknown>).id;
    if (typeof id === 'string' && id.trim() && id !== '__uploads__') return true;
  }
  return false;
}

/** The caller's upload table names (lowercased), or null when unavailable. */
async function loadUploadTableNames(env: Env, ctx: Identity): Promise<Set<string> | null> {
  try {
    const catalog = await loadUploadsCatalog(env, ctx);
    if (!catalog.tables.length) return null;
    return new Set(
      catalog.tables.map((t) => t.table.toLowerCase()).filter((name) => name.length > 0)
    );
  } catch {
    return null;
  }
}

function sqlReferencesUploadTable(names: Set<string> | null, sql: string): boolean {
  if (!names || names.size === 0) return false;
  const lowered = sql.toLowerCase();
  for (const name of names) {
    const escaped = name.replace(/[^a-z0-9_]/g, (c) => `\\${c}`);
    if (new RegExp(`(?<![a-z0-9_])${escaped}(?![a-z0-9_])`).test(lowered)) return true;
  }
  return false;
}

/**
 * Decide where a chart refreshes. Explicit markers win; marker-less legacy
 * snapshots fall back to matching the SQL against the caller's upload tables
 * (uploads SQL names slug tables no live query would normally use), else the
 * historical live path.
 */
function classifyRefreshTarget(
  spec: Record<string, unknown>,
  uploadTables: Set<string> | null
): 'uploads' | 'live' {
  if (isUploadsSpec(spec)) return 'uploads';
  if (hasLiveMarker(spec)) return 'live';
  if (sqlReferencesUploadTable(uploadTables, spec.sourceSql as string)) return 'uploads';
  return 'live';
}

/**
 * Shared gate for single-chart and bulk refresh: the actor must see the
 * dashboard AND be allowed to mutate it (viewers of a shared dashboard can
 * view the snapshot but must not re-run queries through it). The live data
 * source is resolved but NOT enforced here — enforcement is per chart (live
 * charts need it, uploads charts never do), so an uploads-only dashboard
 * refreshes cleanly in a project with no data connection at all.
 */
async function loadRefreshGate(
  env: Env,
  ctx: Identity,
  dashboardId: string
): Promise<{ ok: true; gate: RefreshGate } | RefreshGateFailure> {
  const rp = await loadVisibleDashboard(env, ctx, dashboardId);
  if (rp instanceof Response) return { ok: false, response: rp };
  // Refreshing re-executes the source SQL, so the actor must be able to see
  // the dashboard AND be allowed to mutate it (a viewer of a shared dashboard
  // can view the snapshot but must not be able to re-run the query through the
  // shared dashboard). Owner / Project Admin / Org Admin only.
  if (!(await canMutateDashboard(env, ctx, rp))) {
    return {
      ok: false,
      response: failure('Only the resource owner or an org admin can refresh charts.', 403)
    };
  }

  const orgId = ctx.organizationId ?? ctx.orgId;
  const dashboard = await loadDashboardRow(env, orgId, dashboardId);
  if (!dashboard) return { ok: false, response: failure('Dashboard not found.', 404) };

  // Derived-resource constraint (§5.2) inputs for LIVE charts: resolve the
  // exact `data_connections.id` that getDefaultConnection would pick (same
  // lookup priority). Recorded as data, not enforced — the callers decide
  // per chart (uploads charts skip this entirely).
  const connectionId = await resolveDefaultConnectionId(env, orgId);
  if (!connectionId) {
    return { ok: true, gate: { orgId, dashboard, conn: null, dataSourceError: 'missing' } };
  }
  const dataSourceRp = await getResourcePermission(env, 'data_source', connectionId);
  if (!dataSourceRp) {
    return { ok: true, gate: { orgId, dashboard, conn: null, dataSourceError: 'no-permission' } };
  }
  if (!(await canViewDashboard(env, ctx, dataSourceRp))) {
    return { ok: true, gate: { orgId, dashboard, conn: null, dataSourceError: 'denied' } };
  }

  const conn = await getDefaultConnection(env, ctx);
  return { ok: true, gate: { orgId, dashboard, conn, dataSourceError: null } };
}

/** The single-chart 403 for a live chart that cannot reach its data source (message preserved). */
function liveDataSourceFailure(kind: 'missing' | 'no-permission' | 'denied'): Response {
  // No data source resolvable → conservative refusal (Saved Query precedent):
  // never silently execute against an unverifiable source.
  if (kind === 'missing') {
    return failure('This chart cannot be refreshed because no data source is configured for its dashboard.', 403);
  }
  if (kind === 'no-permission') {
    return failure('This chart cannot be refreshed because its data source has no permission record.', 403);
  }
  return failure('You do not have access to the data source this chart depends on, so it cannot be refreshed.', 403);
}

export interface StoredDashboardChart {
  id: string;
  title: string;
  spec: string;
}

/** Re-execute one chart's source SQL and build the refreshed spec (no DB writes). */
async function executeChartRefresh(
  env: Env,
  conn: RefreshGate['conn'],
  spec: Record<string, unknown>
): Promise<Record<string, unknown>> {
  if (!conn) throw new Error('unreachable: live refresh requires a connection');
  const result = await queryConnector(env, conn, readOnlySql(spec.sourceSql as string, 500, 'chainlake_chart_refresh'));
  const refreshedAt = new Date().toISOString();
  return {
    ...spec,
    columns: result.meta || [],
    rows: result.data || [],
    refreshedAt
  };
}

/**
 * Re-run an uploads-backed chart against the caller's own upload tables
 * (DuckDB over MinIO — the same path `render_chart` used at creation).
 * Uploads are per-user (org_id + user_id), so a refresher who is not the
 * uploader simply gets the catalog error, which callers turn into a skip.
 * No `data_connections` row or permission check is involved: there is none.
 */
async function executeUploadsRefresh(
  env: Env,
  ctx: Identity,
  spec: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const result = await runUploadsQuery(env, ctx, spec.sourceSql as string, { maxRows: 500 });
  if (!result.ok) {
    const status = result.status === 400 || result.status === 404 || result.status === 410 ? result.status : 502;
    throw Object.assign(new Error(result.message), { status });
  }
  const columns = result.columns.map((name, index) => ({ name, type: result.columnTypes[index] ?? 'String' }));
  const rows = result.rows.map((row) => {
    const record: Record<string, unknown> = {};
    result.columns.forEach((name, index) => {
      record[name] = (row as unknown[])[index] ?? null;
    });
    return record;
  });
  return { ...spec, columns, rows, refreshedAt: new Date().toISOString() };
}

function uploadsFailure(error: unknown): Response {
  const message = error instanceof Error ? error.message : 'File query failed.';
  const status = typeof (error as { status?: unknown } | null)?.status === 'number' ? (error as { status: number }).status : 500;
  return failure(message, [400, 404, 410, 502].includes(status) ? status : 500);
}

export async function refreshDashboardChart(env: Env, ctx: Identity, dashboardId: string, chartId: string): Promise<Response> {
  const gated = await loadRefreshGate(env, ctx, dashboardId);
  if (!gated.ok) return gated.response;

  const chart = await env.DB
    .prepare(
      'SELECT dashboard_charts.id, dashboard_charts.title, dashboard_charts.chart_spec_json AS spec FROM dashboard_charts WHERE dashboard_charts.id = ? AND dashboard_charts.dashboard_id = ?'
    )
    .bind(chartId, dashboardId)
    .first<StoredDashboardChart>();
  if (!chart) return failure('Chart not found.', 404);

  const spec = parseChartSpec(chart.spec);
  if (!spec) return failure('Stored chart specification is invalid.');
  if (typeof spec.sourceSql !== 'string' || !spec.sourceSql.trim()) {
    return failure('This chart was saved before refresh support and has no source query.', 409);
  }

  // Uploads-backed charts refresh against the caller's own upload tables —
  // no data connection needs to (or can) exist for them. Everything else
  // replays against the dashboard's live source, preserving the exact
  // historical 403s when that source is missing or invisible.
  const uploadTables = await loadUploadTableNames(env, ctx);
  if (classifyRefreshTarget(spec, uploadTables) === 'uploads') {
    try {
      const refreshedSpec = await executeUploadsRefresh(env, ctx, spec);
      return await persistRefreshedSpec(env, gated.gate.orgId, dashboardId, chart, refreshedSpec);
    } catch (error) {
      return uploadsFailure(error);
    }
  }
  if (gated.gate.dataSourceError) return liveDataSourceFailure(gated.gate.dataSourceError);

  const refreshedSpec = await executeChartRefresh(env, gated.gate.conn, spec);
  return await persistRefreshedSpec(env, gated.gate.orgId, dashboardId, chart, refreshedSpec);
}

/** Write a refreshed spec back to its dashboard_charts row + bump the dashboard. */
export async function persistRefreshedSpec(
  env: Env,
  orgId: string,
  dashboardId: string,
  chart: StoredDashboardChart,
  refreshedSpec: Record<string, unknown>
): Promise<Response> {
  const refreshedAt = refreshedSpec.refreshedAt as string;
  await env.DB.batch([
    env.DB
      .prepare('UPDATE dashboard_charts SET chart_spec_json = ? WHERE id = ?')
      .bind(JSON.stringify(refreshedSpec), chart.id),
    env.DB.prepare('UPDATE dashboards SET updated_at = ? WHERE id = ? AND org_id = ?').bind(refreshedAt, dashboardId, orgId)
  ]);
  return json({ success: true, data: { id: chart.id, title: chart.title, spec: refreshedSpec } });
}

type BulkRefreshSkippedReason =
  | 'no_source_query'
  | 'invalid_spec'
  | 'refresh_failed'
  | 'no_data_source'
  | 'data_source_not_visible';

/**
 * POST /api/dashboards/:id/refresh — re-run every refreshable chart on the
 * dashboard. Charts without a source query (or with a corrupt spec, or whose
 * re-execution fails) are reported in `skipped` instead of failing the whole
 * call, so a single stale card never blocks the rest. The console's
 * "Refresh all" button and any future scheduled runner share this path.
 */
export async function refreshAllDashboardCharts(env: Env, ctx: Identity, dashboardId: string): Promise<Response> {
  const gated = await loadRefreshGate(env, ctx, dashboardId);
  if (!gated.ok) return gated.response;
  const { orgId, conn, dataSourceError } = gated.gate;

  const charts = await env.DB.prepare(
    'SELECT dashboard_charts.id, dashboard_charts.title, dashboard_charts.chart_spec_json AS spec FROM dashboard_charts WHERE dashboard_charts.dashboard_id = ? ORDER BY dashboard_charts.position'
  )
    .bind(dashboardId)
    .all<StoredDashboardChart>();

  const refreshed: Array<{ id: string; title: string; spec: Record<string, unknown> }> = [];
  const skipped: Array<{ id: string; reason: BulkRefreshSkippedReason }> = [];
  // Loaded once for the legacy-snapshot fallback (see classifyRefreshTarget).
  const uploadTables = await loadUploadTableNames(env, ctx);
  for (const chart of charts.results) {
    const spec = parseChartSpec(chart.spec);
    if (!spec) {
      skipped.push({ id: chart.id, reason: 'invalid_spec' });
      continue;
    }
    if (typeof spec.sourceSql !== 'string' || !spec.sourceSql.trim()) {
      skipped.push({ id: chart.id, reason: 'no_source_query' });
      continue;
    }
    if (classifyRefreshTarget(spec, uploadTables) === 'uploads') {
      try {
        const refreshedSpec = await executeUploadsRefresh(env, ctx, spec);
        refreshed.push({ id: chart.id, title: chart.title, spec: refreshedSpec });
      } catch {
        skipped.push({ id: chart.id, reason: 'refresh_failed' });
      }
      continue;
    }
    if (dataSourceError) {
      skipped.push({
        id: chart.id,
        reason: dataSourceError === 'missing' ? 'no_data_source' : 'data_source_not_visible'
      });
      continue;
    }
    try {
      const refreshedSpec = await executeChartRefresh(env, conn, spec);
      refreshed.push({ id: chart.id, title: chart.title, spec: refreshedSpec });
    } catch {
      skipped.push({ id: chart.id, reason: 'refresh_failed' });
    }
  }

  const now = new Date().toISOString();
  if (refreshed.length > 0) {
    await env.DB.batch([
      ...refreshed.map((item) =>
        env.DB
          .prepare('UPDATE dashboard_charts SET chart_spec_json = ? WHERE id = ?')
          .bind(JSON.stringify(item.spec), item.id)
      ),
      env.DB.prepare('UPDATE dashboards SET updated_at = ? WHERE id = ? AND org_id = ?').bind(now, dashboardId, orgId)
    ]);
  }
  return json({ success: true, data: { refreshed, skipped, updatedAt: now } });
}

/**
 * PATCH /api/permissions/resources/dashboard/:resourceId/shared-with
 * Replaces (or partially patches) the shared_with_users array for a
 * dashboard. Authorization: owner / Org Admin.
 */
export async function handleDashboardSharedWith(
  env: Env,
  ctx: Identity,
  resourceId: string,
  request: Request
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  let body: { sharedWithUsers?: string[] };
  try {
    body = (await request.json()) as { sharedWithUsers?: string[] };
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }

  const orgId = ctx.organizationId ?? ctx.orgId;
  const rp = await getResourcePermission(env, 'dashboard', resourceId);
  if (!rp || rp.orgId !== orgId) return failure('Resource not found.', 404);
  if (!(await canMutateDashboard(env, ctx, rp))) {
    return failure('Only the resource owner or an org admin can change sharing.', 403);
  }

  const updated = await updateSharedWith(env, 'dashboard', resourceId, {
    users: Array.isArray(body.sharedWithUsers) ? body.sharedWithUsers : null,
    actorUserId: ctx.sub
  });
  return json({ success: true, data: updated });
}
