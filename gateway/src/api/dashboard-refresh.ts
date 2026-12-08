// Scheduled dashboard refresh (Phase 4a).
//
// Two execution shapes share one runner:
//   - frozen-SQL schedules (no `slayer_*` columns): re-run the stored
//     `sourceSql` through the EXISTING refresh cores (`refreshDashboardChart`
//     / `refreshAllDashboardCharts`) — identical behavior to the manual
//     "Refresh" buttons, just triggered by time instead of a click.
//   - semantic schedules (`slayer_model_id` + measures set): recompile the
//     query from the semantic definition on every run (SLayer dry_run →
//     governed execute) so definition edits (renamed measures, new filters)
//     take effect without touching the spec. The refreshed spec written back
//     keeps the frozen shape ({...spec, columns, rows, refreshedAt}).
//
// Either way a failed run keeps the old snapshot: the spec row is only
// rewritten on success. Failures accrue `failure_count`, are logged to
// `dashboard_refresh_runs`, and notify the schedule creator (best-effort).
//
// Trigger: `POST /api/internal/dashboards/refresh-due` (INTERNAL_PURGE_TOKEN,
// same trust class as the files purge + documents sweep) from a K8s CronJob.
// Claim is a conditional UPDATE per schedule (enabled + due), so overlapping
// triggers cannot double-execute the same row.

import { failure, json } from '../lib/http';
import { requireMfaComplianceForActiveOrg } from '../auth/mfa-enforcement';
import { notifyBestEffort } from '../notifications/write';
import { readOnlySql } from '../sql/policy';
import { getConnectionById, listVisibleDataConnections, queryConnector } from '../connectors/connector';
import {
  canMutateDashboard,
  loadVisibleDashboard,
  persistRefreshedSpec,
  refreshAllDashboardCharts,
  refreshDashboardChart,
  type StoredDashboardChart
} from './dashboard';
import {
  compileSlayerQuery,
  ensureSlayerDatasource,
  validateSlayerModel
} from './slayer';
import {
  slayerDatasourceName,
  slayerRealOrgId,
  toSlayerModel,
  type SlayerModelJson
} from '../agents/slayer-convert';
import { loadVisibleModel, parseDimensionsJson } from './semantic-models';
import type { Env, Identity } from '../types';
import type { ResourcePermission } from '../permissions/types';

const MIN_INTERVAL_SECONDS = 300;
const MAX_INTERVAL_SECONDS = 2592000;
const MAX_DUE_PER_TICK = 50;

interface RefreshScheduleRow {
  id: string;
  org_id: string;
  dashboard_id: string;
  chart_id: string | null;
  interval_seconds: number;
  enabled: number;
  slayer_model_id: string | null;
  slayer_measures_json: string | null;
  slayer_dimensions_json: string | null;
  slayer_filters_json: string | null;
  next_run_at: string;
  last_run_at: string | null;
  last_status: string | null;
  failure_count: number;
  created_by: string;
  created_at: string;
  updated_at: string;
}

const SCHEDULE_SELECT = `SELECT id, org_id, dashboard_id, chart_id, interval_seconds, enabled,
  slayer_model_id, slayer_measures_json, slayer_dimensions_json, slayer_filters_json,
  next_run_at, last_run_at, last_status, failure_count, created_by, created_at, updated_at
  FROM dashboard_refresh_schedules`;

function toClient(row: RefreshScheduleRow) {
  const parse = (value: string | null): string[] => {
    if (!value) return [];
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
    } catch {
      return [];
    }
  };
  return {
    id: row.id,
    dashboardId: row.dashboard_id,
    chartId: row.chart_id,
    intervalSeconds: row.interval_seconds,
    enabled: row.enabled === 1,
    slayer:
      row.slayer_model_id != null
        ? {
            modelId: row.slayer_model_id,
            measures: parse(row.slayer_measures_json),
            dimensions: parse(row.slayer_dimensions_json),
            filters: parse(row.slayer_filters_json)
          }
        : null,
    nextRunAt: row.next_run_at,
    lastRunAt: row.last_run_at,
    lastStatus: row.last_status,
    failureCount: row.failure_count,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

/**
 * Runner authority: the schedule creator's identity, not a system superuser.
 * The creator held mutate rights when the schedule was created; if they lose
 * access later (unshared dashboard, left org), the normal gates below deny
 * the run fail-closed and the creator gets notified. Never widen this to a
 * synthetic admin — it would bypass per-dashboard sharing.
 */
function scheduleCtx(schedule: RefreshScheduleRow): Identity {
  return {
    sub: schedule.created_by,
    orgId: schedule.org_id,
    organizationId: schedule.org_id,
    organizationRole: 'org:member',
    platformRole: 'user',
    exp: Math.floor(Date.now() / 1000) + 300
  } as unknown as Identity;
}

async function gateDashboard(
  env: Env,
  ctx: Identity,
  dashboardId: string
): Promise<{ rp: ResourcePermission; orgId: string } | Response> {
  const rp = await loadVisibleDashboard(env, ctx, dashboardId);
  if (rp instanceof Response) return rp;
  if (!(await canMutateDashboard(env, ctx, rp))) {
    return failure('Only the resource owner or an org admin can manage refresh schedules.', 403);
  }
  return { rp, orgId: ctx.organizationId ?? ctx.orgId };
}

interface ScheduleInput {
  chartId?: unknown;
  intervalSeconds?: unknown;
  enabled?: unknown;
  slayer?: unknown;
}

function parseScheduleInput(body: ScheduleInput, chartRequired: false): {
  chartId: string | null;
  intervalSeconds: number;
  enabled: boolean;
  slayer: { modelId: string; measures: string[]; dimensions: string[]; filters: string[] } | null;
} | Response {
  const chartId = typeof body.chartId === 'string' && body.chartId.trim() ? body.chartId.trim() : null;
  const intervalSeconds = Math.floor(typeof body.intervalSeconds === 'number' ? body.intervalSeconds : NaN);
  if (!Number.isFinite(intervalSeconds) || intervalSeconds < MIN_INTERVAL_SECONDS || intervalSeconds > MAX_INTERVAL_SECONDS) {
    return failure(`intervalSeconds must be between ${MIN_INTERVAL_SECONDS} and ${MAX_INTERVAL_SECONDS}.`, 400);
  }
  const enabled = body.enabled === undefined ? true : body.enabled === true;
  let slayer: { modelId: string; measures: string[]; dimensions: string[]; filters: string[] } | null = null;
  if (body.slayer !== undefined && body.slayer !== null) {
    if (typeof body.slayer !== 'object' || Array.isArray(body.slayer)) return failure('slayer must be an object.', 400);
    const s = body.slayer as Record<string, unknown>;
    if (typeof s.modelId !== 'string' || !s.modelId.trim()) return failure('slayer.modelId is required.', 400);
    const measures = Array.isArray(s.measures) ? s.measures.filter((m): m is string => typeof m === 'string') : [];
    if (measures.length === 0) return failure('slayer.measures[] is required.', 400);
    const dimensions = Array.isArray(s.dimensions) ? s.dimensions.filter((d): d is string => typeof d === 'string') : [];
    const filters = Array.isArray(s.filters) ? s.filters.filter((f): f is string => typeof f === 'string') : [];
    slayer = { modelId: s.modelId.trim(), measures, dimensions, filters };
  }
  void chartRequired;
  return { chartId, intervalSeconds, enabled, slayer };
}

/** POST /api/dashboards/:id/refresh-schedules */
export async function handleCreateRefreshSchedule(
  env: Env,
  ctx: Identity,
  dashboardId: string,
  request: Request
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;
  const gated = await gateDashboard(env, ctx, dashboardId);
  if (gated instanceof Response) return gated;
  let body: ScheduleInput;
  try {
    body = (await request.json()) as ScheduleInput;
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }
  const parsed = parseScheduleInput(body, false);
  if (parsed instanceof Response) return parsed;
  if (parsed.chartId) {
    const chart = await env.DB.prepare('SELECT id FROM dashboard_charts WHERE id = ? AND dashboard_id = ? LIMIT 1')
      .bind(parsed.chartId, dashboardId)
      .first<{ id: string }>();
    if (!chart) return failure('Chart not found on this dashboard.', 404);
  }
  if (parsed.slayer) {
    const loaded = await loadVisibleModel(env, ctx, parsed.slayer.modelId);
    if (loaded instanceof Response) return failure('Semantic model not found.', 404);
  }
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO dashboard_refresh_schedules (id, org_id, dashboard_id, chart_id, interval_seconds, enabled,
      slayer_model_id, slayer_measures_json, slayer_dimensions_json, slayer_filters_json,
      next_run_at, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      id,
      gated.orgId,
      dashboardId,
      parsed.chartId,
      parsed.intervalSeconds,
      parsed.enabled ? 1 : 0,
      parsed.slayer?.modelId ?? null,
      parsed.slayer ? JSON.stringify(parsed.slayer.measures) : null,
      parsed.slayer ? JSON.stringify(parsed.slayer.dimensions) : null,
      parsed.slayer ? JSON.stringify(parsed.slayer.filters) : null,
      new Date(Date.now() + parsed.intervalSeconds * 1000).toISOString(),
      ctx.sub,
      now,
      now
    )
    .run();
  const row = await env.DB.prepare(`${SCHEDULE_SELECT} WHERE id = ? LIMIT 1`).bind(id).first<RefreshScheduleRow>();
  return json({ success: true, data: row ? toClient(row) : { id } }, 201);
}

/** GET /api/dashboards/:id/refresh-schedules */
export async function handleListRefreshSchedules(
  env: Env,
  ctx: Identity,
  dashboardId: string,
  request: Request
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;
  const rp = await loadVisibleDashboard(env, ctx, dashboardId);
  if (rp instanceof Response) return rp;
  const orgId = ctx.organizationId ?? ctx.orgId;
  const rows = await env.DB.prepare(`${SCHEDULE_SELECT} WHERE dashboard_id = ? AND org_id = ? ORDER BY created_at`)
    .bind(dashboardId, orgId)
    .all<RefreshScheduleRow>();
  return json({ success: true, data: rows.results.map(toClient) });
}

async function loadScheduleForMutate(
  env: Env,
  ctx: Identity,
  scheduleId: string
): Promise<{ row: RefreshScheduleRow; orgId: string } | Response> {
  const row = await env.DB.prepare(`${SCHEDULE_SELECT} WHERE id = ? LIMIT 1`).bind(scheduleId).first<RefreshScheduleRow>();
  if (!row) return failure('Refresh schedule not found.', 404);
  const orgId = ctx.organizationId ?? ctx.orgId;
  if (row.org_id !== orgId) return failure('Refresh schedule not found.', 404);
  const gated = await gateDashboard(env, ctx, row.dashboard_id);
  if (gated instanceof Response) return gated;
  return { row, orgId };
}

/** PATCH /api/refresh-schedules/:id */
export async function handleUpdateRefreshSchedule(
  env: Env,
  ctx: Identity,
  scheduleId: string,
  request: Request
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;
  const loaded = await loadScheduleForMutate(env, ctx, scheduleId);
  if (loaded instanceof Response) return loaded;
  let body: ScheduleInput & { clearSlayer?: unknown };
  try {
    body = (await request.json()) as ScheduleInput & { clearSlayer?: unknown };
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }
  const sets: string[] = [];
  const params: unknown[] = [];
  if (body.intervalSeconds !== undefined) {
    const v = Math.floor(typeof body.intervalSeconds === 'number' ? body.intervalSeconds : NaN);
    if (!Number.isFinite(v) || v < MIN_INTERVAL_SECONDS || v > MAX_INTERVAL_SECONDS) {
      return failure(`intervalSeconds must be between ${MIN_INTERVAL_SECONDS} and ${MAX_INTERVAL_SECONDS}.`, 400);
    }
    sets.push('interval_seconds = ?');
    params.push(v);
    sets.push('next_run_at = ?');
    params.push(new Date(Date.now() + v * 1000).toISOString());
  }
  if (body.enabled !== undefined) {
    sets.push('enabled = ?');
    params.push(body.enabled === true ? 1 : 0);
  }
  if (body.clearSlayer === true) {
    sets.push('slayer_model_id = NULL', 'slayer_measures_json = NULL', 'slayer_dimensions_json = NULL', 'slayer_filters_json = NULL');
  } else if (body.slayer !== undefined && body.slayer !== null) {
    if (typeof body.slayer !== 'object' || Array.isArray(body.slayer)) return failure('slayer must be an object.', 400);
    const s = body.slayer as Record<string, unknown>;
    if (typeof s.modelId !== 'string' || !s.modelId.trim()) return failure('slayer.modelId is required.', 400);
    const loaded2 = await loadVisibleModel(env, ctx, s.modelId.trim());
    if (loaded2 instanceof Response) return failure('Semantic model not found.', 404);
    const measures = Array.isArray(s.measures) ? s.measures.filter((m): m is string => typeof m === 'string') : [];
    if (measures.length === 0) return failure('slayer.measures[] is required.', 400);
    sets.push('slayer_model_id = ?', 'slayer_measures_json = ?', 'slayer_dimensions_json = ?', 'slayer_filters_json = ?');
    params.push(
      s.modelId.trim(),
      JSON.stringify(measures),
      JSON.stringify(Array.isArray(s.dimensions) ? s.dimensions.filter((d): d is string => typeof d === 'string') : []),
      JSON.stringify(Array.isArray(s.filters) ? s.filters.filter((f): f is string => typeof f === 'string') : [])
    );
  }
  if (sets.length === 0) return failure('Nothing to update.', 400);
  sets.push('updated_at = ?');
  params.push(new Date().toISOString(), scheduleId);
  await env.DB.prepare(`UPDATE dashboard_refresh_schedules SET ${sets.join(', ')} WHERE id = ?`).bind(...(params as never[])).run();
  const row = await env.DB.prepare(`${SCHEDULE_SELECT} WHERE id = ? LIMIT 1`).bind(scheduleId).first<RefreshScheduleRow>();
  return json({ success: true, data: row ? toClient(row) : { id: scheduleId } });
}

/** DELETE /api/refresh-schedules/:id */
export async function handleDeleteRefreshSchedule(
  env: Env,
  ctx: Identity,
  scheduleId: string,
  request: Request
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;
  const loaded = await loadScheduleForMutate(env, ctx, scheduleId);
  if (loaded instanceof Response) return loaded;
  await env.DB.prepare('DELETE FROM dashboard_refresh_schedules WHERE id = ?').bind(scheduleId).run();
  return json({ success: true, data: { id: scheduleId } });
}

interface RunOutcome {
  refreshed: number;
  skipped: number;
  error: string | null;
}

/**
 * Execute one semantic schedule: ensure + validate + compile (dry_run) the
 * stored definition, run it through the governed connector path on the
 * model's own connection, and shape the result exactly like a manual
 * refresh (so the spec row keeps its frozen shape downstream).
 */
async function executeSemanticSchedule(
  env: Env,
  runCtx: Identity,
  orgId: string,
  dashboardId: string,
  chart: StoredDashboardChart,
  schedule: RefreshScheduleRow
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!schedule.slayer_model_id) return { ok: false, error: 'Schedule has no semantic definition.' };
  const measures: string[] = JSON.parse(schedule.slayer_measures_json ?? '[]') as string[];
  const dimensions: string[] = JSON.parse(schedule.slayer_dimensions_json ?? '[]') as string[];
  const filters: string[] = JSON.parse(schedule.slayer_filters_json ?? '[]') as string[];
  const loaded = await loadVisibleModel(env, runCtx, schedule.slayer_model_id);
  if (loaded instanceof Response) return { ok: false, error: 'Semantic model not found.' };
  let execConn;
  try {
    execConn = await getConnectionById(env, runCtx, loaded.row.data_connection_id);
  } catch {
    return { ok: false, error: 'No data source configured.' };
  }
  const realOrgId = slayerRealOrgId(runCtx.organizationId, runCtx.orgId);
  const conns = await listVisibleDataConnections(env, runCtx);
  const picked = conns.visible.find((c) => c.id === loaded.row.data_connection_id) ?? null;
  if (!picked) return { ok: false, error: 'No data source configured.' };
  try {
    await ensureSlayerDatasource(env, realOrgId, picked.name, picked.db_type);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'SLayer datasource check failed.' };
  }
  const metrics = await env.DB.prepare(
    `SELECT name, aggregation, expression, formula FROM metrics WHERE model_id = ? AND org_id = ? ORDER BY updated_at DESC`
  )
    .bind(loaded.row.id, orgId)
    .all<{ name: string; aggregation: string; expression: string | null; formula: string | null }>();
  const doc: SlayerModelJson = toSlayerModel(
    {
      name: loaded.row.name,
      baseTable: loaded.row.base_table,
      primaryKey: loaded.row.primary_key,
      timeColumn: loaded.row.time_column,
      dimensions: parseDimensionsJson(loaded.row.dimensions_json)
    },
    metrics.results,
    { orgId: realOrgId, datasourceName: slayerDatasourceName(realOrgId, picked.name) }
  );
  const validation = await validateSlayerModel(env, doc.data_source, doc);
  if (!validation.ok) return { ok: false, error: validation.issues.join('; ') || 'SLayer validation failed.' };
  const compiled = await compileSlayerQuery(env, {
    model: {
      name: loaded.row.name,
      baseTable: loaded.row.base_table,
      primaryKey: loaded.row.primary_key,
      timeColumn: loaded.row.time_column,
      dimensions: parseDimensionsJson(loaded.row.dimensions_json)
    },
    metrics: metrics.results,
    measures,
    dimensions,
    filters,
    limit: 500,
    datasourceName: doc.data_source,
    realOrgId
  });
  let baseSql: string;
  try {
    baseSql = readOnlySql(compiled.sql, 500, 'chainlake_chart_refresh');
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Compiled SQL failed the read-only check.' };
  }
  try {
    const result = await queryConnector(env, execConn, baseSql, []);
    const refreshedSpec = {
      ...(JSON.parse(chart.spec) as Record<string, unknown>),
      columns: result.meta ?? [],
      rows: result.data ?? [],
      refreshedAt: new Date().toISOString()
    };
    await persistRefreshedSpec(env, orgId, dashboardId, chart, refreshedSpec);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Scheduled query failed.' };
  }
}

async function runOneSchedule(env: Env, schedule: RefreshScheduleRow): Promise<RunOutcome> {
  const sysCtx = scheduleCtx(schedule);
  const runId = crypto.randomUUID();
  const startedAt = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO dashboard_refresh_runs (id, schedule_id, started_at, status) VALUES (?, ?, ?, 'running')`
  )
    .bind(runId, schedule.id, startedAt)
    .run();
  let refreshed = 0;
  let skipped = 0;
  let error: string | null = null;
  try {
    if (schedule.chart_id) {
      const chart = await env.DB.prepare(
        'SELECT id, title, chart_spec_json AS spec FROM dashboard_charts WHERE id = ? AND dashboard_id = ? LIMIT 1'
      )
        .bind(schedule.chart_id, schedule.dashboard_id)
        .first<StoredDashboardChart>();
      if (!chart) {
        skipped = 1;
      } else if (schedule.slayer_model_id) {
        const out = await executeSemanticSchedule(env, sysCtx, schedule.org_id, schedule.dashboard_id, chart, schedule);
        if (out.ok) refreshed = 1;
        else {
          skipped = 1;
          error = out.error;
        }
      } else {
        const res = await refreshDashboardChart(env, sysCtx, schedule.dashboard_id, schedule.chart_id);
        const payload = (await res.json().catch(() => null)) as { success?: boolean; data?: { spec?: unknown }; error?: { message?: string } } | null;
        if (res.ok && payload?.success) refreshed = 1;
        else {
          skipped = 1;
          error = payload?.error?.message ?? `Refresh failed (HTTP ${res.status}).`;
        }
      }
    } else {
      const res = await refreshAllDashboardCharts(env, sysCtx, schedule.dashboard_id);
      const payload = (await res.json().catch(() => null)) as {
        success?: boolean;
        data?: { refreshed?: unknown[]; skipped?: unknown[] };
        error?: { message?: string };
      } | null;
      if (res.ok && payload?.success) {
        refreshed = payload?.data?.refreshed?.length ?? 0;
        skipped = payload?.data?.skipped?.length ?? 0;
      } else {
        error = payload?.error?.message ?? `Refresh failed (HTTP ${res.status}).`;
      }
    }
  } catch (err) {
    error = err instanceof Error ? err.message : 'Scheduled refresh failed.';
  }
  const finishedAt = new Date().toISOString();
  const status = error ? 'failed' : 'success';
  await env.DB.prepare(
    `UPDATE dashboard_refresh_runs SET finished_at = ?, status = ?, refreshed_count = ?, skipped_count = ?, error = ? WHERE id = ?`
  )
    .bind(finishedAt, status, refreshed, skipped, error?.slice(0, 500) ?? null, runId)
    .run();
  await env.DB.prepare(
    `UPDATE dashboard_refresh_schedules SET last_status = ?, failure_count = ?, updated_at = ? WHERE id = ?`
  )
    .bind(status, status === 'failed' ? schedule.failure_count + 1 : 0, finishedAt, schedule.id)
    .run();
  if (error) {
    await notifyBestEffort(env, {
      type: 'dashboard.refresh.failed',
      title: 'Scheduled refresh failed',
      body: `Dashboard refresh failed (${refreshed} refreshed, ${skipped} skipped): ${error.slice(0, 200)}`,
      orgId: schedule.org_id,
      createdBy: 'system:refresh-scheduler',
      recipientUserIds: [schedule.created_by]
    });
  }
  return { refreshed, skipped, error };
}

/**
 * POST /api/internal/dashboards/refresh-due — CronJob-only (same
 * INTERNAL_PURGE_TOKEN trust class as the files purge + documents sweep).
 * Claims every due schedule (conditional UPDATE so overlapping triggers
 * cannot double-execute) and runs it. Returns per-schedule outcomes.
 */
export async function handleRefreshDue(env: Env, request: Request, url: URL): Promise<Response> {
  const presented =
    request.headers.get('authorization')?.replace(/^Bearer\s+/i, '').trim() ||
    request.headers.get('x-internal-token')?.trim() ||
    '';
  const expected = env.INTERNAL_PURGE_TOKEN || '';
  if (!expected || presented !== expected) return json({ success: false, error: { message: 'Unauthorized.' } }, 401);
  const dryRun = url.searchParams.get('dryRun') === 'true';
  const now = new Date().toISOString();
  const due = await env.DB.prepare(
    `${SCHEDULE_SELECT} WHERE enabled = 1 AND next_run_at <= ? ORDER BY next_run_at LIMIT ${MAX_DUE_PER_TICK}`
  )
    .bind(now)
    .all<RefreshScheduleRow>();
  const results: Array<{ scheduleId: string; dashboardId: string; refreshed: number; skipped: number; error: string | null }> = [];
  for (const schedule of due.results) {
    if (dryRun) {
      results.push({ scheduleId: schedule.id, dashboardId: schedule.dashboard_id, refreshed: 0, skipped: 0, error: null });
      continue;
    }
    // Atomic claim: advance the next run before executing, so a concurrent
    // trigger (manual poke racing the CronJob) skips instead of doubling.
    const claimed = await env.DB.prepare(
      `UPDATE dashboard_refresh_schedules SET last_run_at = ?, next_run_at = ?, updated_at = ?
        WHERE id = ? AND enabled = 1 AND next_run_at <= ?`
    )
      .bind(now, new Date(Date.now() + schedule.interval_seconds * 1000).toISOString(), now, schedule.id, now)
      .run();
    if (Number(claimed.meta?.changes ?? 0) === 0) continue;
    const outcome = await runOneSchedule(env, schedule);
    results.push({ scheduleId: schedule.id, dashboardId: schedule.dashboard_id, ...outcome });
  }
  return json({ success: true, data: { claimed: results.length, results } });
}
