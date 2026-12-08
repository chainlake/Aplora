// Chart <-> Metric wiring — Batch 3.
//
// A chart can now be *metric-backed*: instead of carrying only a fixed
// `query_id` snapshot (the legacy 'ai_agent_session' / 'dashboard_manual'
// paths), it stores `metric_refs_json` ({ metricId, groupBy, filters }) and is
// rendered by re-executing the metric via Batch 2's `generateMetricQuery`. The
// generated query is persisted as a `queries` row (source 'metric_query') and
// its id is linked back onto the chart, so every metric-backed chart has a real,
// replayable query asset behind it.
//
// Two endpoints:
//   POST /api/charts            create (metric-backed OR legacy query_id)
//   POST /api/charts/:id/refresh re-run a metric-backed chart's metric query
//
// Design notes:
//   - Both create paths reuse the SAME safe execution pipeline as the Metric
//     layer (no second implementation): governedReadOnlySql -> getDefaultConnection
//     -> queryConnector -> createQueryAsset / finishQueryAsset. User-supplied
//     filter values stay bound as `?` params; dimension references are validated
//     against the metric's model whitelist inside `generateMetricQuery`.
//   - Permission gating reuses `loadVisibleMetric` (the metric's model must be
//     visible to the actor), so a metric-backed chart can only be built/refreshed
//     against a metric the actor is allowed to see.
//   - The result snapshot (rows + columns + sourceSql) is stored inside
//     `config_json`, which is exactly the shape the console's `GwChartCard`
//     already renders — so metric-backed charts need NO separate render path on
//     the frontend. We also stash `sourceMetric` in config_json for display.
//   - Refreshing a legacy `query_id` chart is explicitly refused (409) because
//     that path has no live metric to re-execute.
//   - A successful refresh also syncs every `dashboard_charts.chart_spec_json`
//     that renders this chart asset (see `syncDashboardSnapshots`), so a rebuild
//     is visible from every dashboard the chart was saved to.

import { failure, json } from '../lib/http';
import { requireMfaComplianceForActiveOrg } from '../auth/mfa-enforcement';
import { governSql, readOnlySql, METRIC_QUERY_MAX_BYTES, METRIC_QUERY_TIMEOUT_SECONDS } from '../sql/policy';
import { getConnectionById, getDefaultConnection, queryConnector } from '../connectors/connector';
import { createQueryAsset, finishQueryAsset, isTimeoutErrorMessage } from '../assets';
import { buildQuerySpec, loadVisibleMetric, type FilterInput, type GeneratedMetricQuery, type MetricQueryOpts } from './metrics';
import type { Env, Identity } from '../types';

const CHART_TYPES = new Set(['line', 'bar', 'pie', 'scatter', 'area', 'table']);

interface MetricRefsInput {
  /** Resolved metric list (single-element for the legacy `{metricId}` shape). */
  metricIds: string[];
  groupBy?: string[];
  filters?: FilterInput[];
  timeGrain?: 'day' | 'week' | 'month' | 'quarter' | 'year';
  orderBy?: Array<{ field: string; direction: 'asc' | 'desc' }>;
  limit?: number;
}

interface MetricExecResult {
  queryId: string;
  status: 'success' | 'failed' | 'timeout';
  sourceSql: string;
  columns: Array<{ name: string; type: string }>;
  rows: Record<string, unknown>[];
  error: string | null;
}

function safeJsonParse<T>(value: string | null | undefined, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

/**
 * Accept `{ metricId, groupBy, filters }` (camelCase API convention),
 * `{ metric_id, group_by, filters }` (snake_case, as stored in the column),
 * or `{ metrics: [...], timeGrain?, orderBy?, limit? }` (Batch 1 unified
 * spec: multi-metric + query modifiers). Throws with a 400-friendly message
 * on malformed input; deeper validation (whitelists, ranges) happens in
 * buildMetricSql. Exported for the v1 dashboard variable-apply path, which
 * reads the same stored shape.
 */
export function normalizeMetricRefs(raw: unknown): MetricRefsInput {
  if (typeof raw !== 'object' || raw === null) throw new Error('metricRefs must be an object.');
  const obj = raw as Record<string, unknown>;
  const single = typeof obj.metricId === 'string' ? obj.metricId : typeof obj.metric_id === 'string' ? obj.metric_id : '';
  const multiRaw = obj.metrics ?? obj.metric_ids;
  const metricIds = Array.isArray(multiRaw)
    ? multiRaw.map((m) => String(m))
    : single
      ? [single]
      : [];
  if (metricIds.length === 0 || metricIds.some((m) => !m)) {
    throw new Error('metricRefs.metricId (or metrics[]) is required.');
  }
  const groupByRaw = obj.groupBy ?? obj.group_by;
  const groupBy = Array.isArray(groupByRaw) ? groupByRaw.map((g) => String(g)) : [];
  const filtersRaw = obj.filters;
  const filters = Array.isArray(filtersRaw) ? (filtersRaw as FilterInput[]) : [];
  const out: MetricRefsInput = { metricIds, groupBy, filters };
  const timeGrain = obj.timeGrain ?? obj.time_grain;
  if (timeGrain !== undefined) {
    if (timeGrain !== 'day' && timeGrain !== 'week' && timeGrain !== 'month' && timeGrain !== 'quarter' && timeGrain !== 'year') {
      throw new Error('metricRefs.timeGrain must be one of day, week, month, quarter, year.');
    }
    out.timeGrain = timeGrain;
  }
  if (obj.orderBy !== undefined || obj.order_by !== undefined) {
    const orderRaw = (Array.isArray(obj.orderBy) ? obj.orderBy : obj.order_by) as unknown;
    if (!Array.isArray(orderRaw)) throw new Error('metricRefs.orderBy must be an array.');
    out.orderBy = orderRaw.map((entry) => {
      if (!entry || typeof entry !== 'object') throw new Error('metricRefs.orderBy entries must be objects.');
      const { field, direction } = entry as { field?: unknown; direction?: unknown };
      if (typeof field !== 'string' || !field) throw new Error('metricRefs.orderBy.field must be a non-empty string.');
      if (direction !== 'asc' && direction !== 'desc') throw new Error('metricRefs.orderBy.direction must be "asc" or "desc".');
      return { field, direction };
    });
  }
  const limitRaw = obj.limit;
  if (limitRaw !== undefined) {
    if (typeof limitRaw !== 'number' || !Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > 10000) {
      throw new Error('metricRefs.limit must be an integer between 1 and 10000.');
    }
    out.limit = limitRaw;
  }
  return out;
}

/**
 * Execute a metric query and persist it as a `queries` asset, reusing the exact
 * pipeline from the Metric layer. Returns the persisted `query_id` plus the
 * result snapshot so the caller can link it onto a chart and store it in
 * config_json. Execution failures are captured (not thrown) so the chart is
 * still created/refreshed but reports `status: 'failed'`.
 *
 * This is the shared execution core. `executeMetricQueryForChart` builds the
 * query from metric refs; Batch 4's variable `apply` builds its own
 * (variable-merged) query and calls `runMetricExecution` directly so it can
 * inject a date_range filter on the model's time column.
 */
export async function runMetricExecution(
  env: Env,
  ctx: Identity,
  generated: GeneratedMetricQuery
): Promise<MetricExecResult> {
  // Defer the ClickHouse SETTINGS governance until the connection dialect is
  // known — PostgreSQL et al. reject that clause. Validate the read-only shape
  // up front so an invalid metric SQL fails before any asset is created.
  const baseSql = readOnlySql(generated.sql, 1000, 'chainlake_chart');
  const queryId = await createQueryAsset(env, ctx, {
    sql: baseSql,
    params: generated.params,
    source: 'metric_query'
  });

  // Execute on the MODEL's own data source, never the session default: a
  // metric built on ClickHouse must not run on a PostgreSQL default (or vice
  // versa). getConnectionById applies the same visibility filter as the
  // explorer, so an invisible source surfaces as a denial, not silent
  // wrong-source execution.
  let conn;
  try {
    conn = generated.dataConnectionId
      ? await getConnectionById(env, ctx, generated.dataConnectionId)
      : await getDefaultConnection(env, ctx);
  } catch (error) {
    await finishQueryAsset(env, queryId, null, Date.now(), error);
    return {
      queryId,
      status: 'failed',
      sourceSql: baseSql,
      columns: [],
      rows: [],
      error: error instanceof Error ? error.message : 'No data source configured.'
    };
  }
  // Whitelist-generated metric SQL (dimensions + bound params only), so the
  // wider metric budget applies — see METRIC_QUERY_* in src/sql/policy.ts.
  const governedSql = governSql(baseSql, METRIC_QUERY_TIMEOUT_SECONDS, METRIC_QUERY_MAX_BYTES, conn.db_type);

  const startedAt = Date.now();
  try {
    const result = await queryConnector(env, conn, governedSql, generated.params);
    await finishQueryAsset(
      env,
      queryId,
      { data: (result.data ?? []) as Record<string, unknown>[], meta: result.meta ?? [], rows: result.rows ?? 0 },
      startedAt
    );
    const columns = (result.meta ?? []).map((m) => ({
      name: m.name,
      type: (m as { type?: string }).type ?? 'Unknown'
    }));
    return {
      queryId,
      status: 'success',
      sourceSql: governedSql,
      columns,
      rows: (result.data ?? []) as Record<string, unknown>[],
      error: null
    };
  } catch (error) {
    await finishQueryAsset(env, queryId, null, startedAt, error);
    const message = error instanceof Error ? error.message : 'Metric query failed.';
    return { queryId, status: isTimeoutErrorMessage(message) ? 'timeout' : 'failed', sourceSql: governedSql, columns: [], rows: [], error: message };
  }
}

/** Build + execute a metric query from metric refs (used by create/refresh). */
export async function executeMetricQueryForChart(
  env: Env,
  ctx: Identity,
  refs: MetricRefsInput
): Promise<MetricExecResult> {
  const generated = await buildQuerySpec(
    env,
    ctx,
    {
      kind: 'metric',
      metrics: [...refs.metricIds],
      groupBy: [...(refs.groupBy ?? [])],
      filters: [...(refs.filters ?? [])],
      ...(refs.timeGrain !== undefined ? { timeGrain: refs.timeGrain } : {}),
      ...(refs.orderBy !== undefined ? { orderBy: refs.orderBy.map((o) => ({ ...o })) } : {}),
      ...(refs.limit !== undefined ? { limit: refs.limit } : {})
    },
    {}
  );
  return runMetricExecution(env, ctx, generated);
}

function publicColumns(columns: Array<{ name: string; type: string }>): string[] {
  return columns.map((c) => c.name);
}

// ---------------------------------------------------------------------------
// List (Batch 3b dashboard editor asset picker)
// ---------------------------------------------------------------------------

/**
 * GET /api/charts — the caller's own chart assets (newest first), for the
 * "add existing chart" picker. Owner-scoped like the per-asset GET: charts
 * are personal assets until shared through a dashboard.
 */
export async function handleChartsList(env: Env, ctx: Identity, request: Request): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  const url = new URL(request.url);
  const rawLimit = url.searchParams.get('limit');
  const limit = rawLimit === null ? 50 : Number.parseInt(rawLimit, 10);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    return failure('limit must be an integer between 1 and 200.', 400);
  }
  const rows = await env.DB.prepare(
    `SELECT id, title, chart_type AS chartType, source, created_at AS createdAt, metric_refs_json AS metricRefsJson
       FROM charts WHERE org_id = ? AND created_by = ? ORDER BY created_at DESC LIMIT ?`
  )
    .bind(ctx.orgId, ctx.sub, limit)
    .all<{ id: string; title: string; chartType: string; source: string; createdAt: string; metricRefsJson: string | null }>();
  return json({
    success: true,
    data: (rows.results ?? []).map((row) => ({
      id: row.id,
      title: row.title,
      chartType: row.chartType,
      source: row.source,
      createdAt: row.createdAt,
      hasMetric: row.metricRefsJson != null
    }))
  });
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

export async function handleChartCreate(env: Env, ctx: Identity, request: Request): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }

  const title = typeof body.title === 'string' ? body.title.trim() : '';
  const chartType = typeof body.chartType === 'string' ? body.chartType : '';
  const config = typeof body.config === 'object' && body.config !== null ? (body.config as Record<string, unknown>) : {};
  const metricRefsRaw = body.metricRefs ?? body.metric_refs_json ?? null;
  const queryId = typeof body.queryId === 'string' ? body.queryId.trim() : '';

  if (metricRefsRaw && queryId) {
    return failure('Provide either metricRefs or queryId, not both.', 400);
  }
  if (!metricRefsRaw && !queryId) {
    return failure('Either metricRefs or queryId is required.', 400);
  }
  if (!chartType || !CHART_TYPES.has(chartType)) {
    return failure(`chartType must be one of ${[...CHART_TYPES].join(', ')}.`, 400);
  }

  if (metricRefsRaw) {
    return createMetricBackedChart(env, ctx, { title, chartType, config, metricRefsRaw });
  }
  return createQueryBackedChart(env, ctx, { title, chartType, config, queryId });
}

async function createMetricBackedChart(
  env: Env,
  ctx: Identity,
  opts: { title: string; chartType: string; config: Record<string, unknown>; metricRefsRaw: unknown }
): Promise<Response> {
  let refs: MetricRefsInput;
  try {
    refs = normalizeMetricRefs(opts.metricRefsRaw);
  } catch (error) {
    return failure(error instanceof Error ? error.message : 'Invalid metricRefs.', 400);
  }

  // Gate on every metric's model visibility (mirrors the Metric handlers).
  // Single-metric legacy callers behave exactly as before.
  let firstRow: { name: string; model_id: string } | null = null;
  for (const metricId of refs.metricIds) {
    const loaded = await loadVisibleMetric(env, ctx, metricId);
    if (loaded instanceof Response) return loaded; // 404 / 403
    if (!firstRow) firstRow = loaded.row;
  }
  const metricRow = firstRow as { name: string; model_id: string };
  void metricRow;

  let exec: MetricExecResult;
  try {
    exec = await executeMetricQueryForChart(env, ctx, refs);
  } catch (error) {
    return failure(error instanceof Error ? error.message : 'Failed to build metric query.', 400);
  }

  const refreshedAt = new Date().toISOString();
  // Batch 1 unified spec: every new chart carries its executable QuerySpec +
  // VizSpec alongside the legacy snapshot fields (config_json consumers that
  // only know rows/xAxis/yAxis keep working untouched). Multi-metric charts
  // use indexed aliases; the single-metric alias stays `metric_value`.
  const metricAliases = refs.metricIds.map((_, index) =>
    refs.metricIds.length === 1 ? 'metric_value' : `metric_value_${index}`
  );
  const mergedConfig: Record<string, unknown> = {
    ...opts.config,
    chartType: opts.chartType,
    title: opts.title || metricRow.name,
    queryId: exec.queryId,
    sourceSql: exec.sourceSql,
    columns: exec.columns,
    rows: exec.rows,
    refreshedAt,
    version: 2,
    query: {
      kind: 'metric',
      modelId: metricRow.model_id,
      metrics: [...refs.metricIds],
      groupBy: refs.groupBy ?? [],
      filters: refs.filters ?? [],
      orderBy: refs.orderBy ?? [],
      ...(refs.timeGrain !== undefined ? { timeGrain: refs.timeGrain } : {}),
      ...(refs.limit !== undefined ? { limit: refs.limit } : {})
    },
    viz: {
      type: opts.chartType,
      mapping: { x: refs.groupBy?.[0], y: metricAliases },
      options: {}
    },
    sourceMetric: {
      metricId: refs.metricIds[0],
      metricName: metricRow.name,
      groupBy: refs.groupBy ?? [],
      filters: refs.filters ?? []
    }
  };

  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const metricRefsJson = JSON.stringify({
    // `metricId` is the legacy singular slot: old readers (Batch 4 variable
    // apply) and old stored rows keep working; `metrics` is authoritative.
    ...(refs.metricIds.length === 1 ? { metricId: refs.metricIds[0] } : {}),
    metrics: [...refs.metricIds],
    groupBy: refs.groupBy ?? [],
    filters: refs.filters ?? [],
    ...(refs.timeGrain !== undefined ? { timeGrain: refs.timeGrain } : {}),
    ...(refs.orderBy !== undefined ? { orderBy: refs.orderBy } : {}),
    ...(refs.limit !== undefined ? { limit: refs.limit } : {})
  });
  await env.DB.prepare(
    `INSERT INTO charts (id, org_id, query_id, chart_type, config_json, title, source, created_by, created_at, metric_refs_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(id, ctx.orgId, exec.queryId, opts.chartType, JSON.stringify(mergedConfig), mergedConfig.title, 'metric', ctx.sub, now, metricRefsJson)
    .run();

  const data = {
    id,
    queryId: exec.queryId,
    status: exec.status,
    columns: publicColumns(exec.columns),
    rows: exec.rows,
    sourceSql: exec.sourceSql,
    config: mergedConfig,
    error: exec.error
  };
  return json({ success: exec.status === 'success', data }, exec.status === 'success' ? 201 : 200);
}

async function createQueryBackedChart(
  env: Env,
  ctx: Identity,
  opts: { title: string; chartType: string; config: Record<string, unknown>; queryId: string }
): Promise<Response> {
  const query = await env.DB.prepare(
    `SELECT id, sql_text AS sqlText, status, result_schema_json AS resultSchemaJson,
            result_sample_json AS resultSampleJson, finished_at AS finishedAt
       FROM queries WHERE id = ? AND org_id = ? LIMIT 1`
  )
    .bind(opts.queryId, ctx.orgId)
    .first<{ id: string; sqlText: string; status: string; resultSchemaJson: string | null; resultSampleJson: string | null; finishedAt: string | null }>();
  if (!query) return failure('Query not found.', 404);

  const columns = safeJsonParse<Array<{ name: string; type: string }>>(query.resultSchemaJson, []);
  const rows = safeJsonParse<Record<string, unknown>[]>(query.resultSampleJson, []);
  const mergedConfig: Record<string, unknown> = {
    ...opts.config,
    chartType: opts.chartType,
    title: opts.title || (opts.config.title as string) || 'Chart',
    queryId: opts.queryId,
    sourceSql: query.sqlText,
    columns,
    rows,
    refreshedAt: query.finishedAt ?? null,
    version: 2,
    query: {
      kind: 'sql',
      sql: query.sqlText,
      ...(columns.length ? { columns: columns.map((c) => ({ name: c.name, type: c.type })) } : {})
    },
    viz: {
      type: opts.chartType,
      mapping: {
        ...(typeof opts.config.xAxis === 'string' ? { x: opts.config.xAxis } : {}),
        ...('yAxis' in opts.config && opts.config.yAxis !== undefined ? { y: opts.config.yAxis as string | string[] } : {})
      },
      options: {}
    }
  };

  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO charts (id, org_id, query_id, chart_type, config_json, title, source, created_by, created_at, metric_refs_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(id, ctx.orgId, opts.queryId, opts.chartType, JSON.stringify(mergedConfig), mergedConfig.title, 'dashboard_manual', ctx.sub, now, null)
    .run();

  const data = {
    id,
    queryId: opts.queryId,
    status: query.status,
    columns: publicColumns(columns),
    rows,
    sourceSql: query.sqlText,
    config: mergedConfig
  };
  return json({ success: true, data }, 201);
}

// ---------------------------------------------------------------------------
// Refresh (metric-backed only)
// ---------------------------------------------------------------------------

/**
 * Propagate a freshly rebuilt chart result to every dashboard that renders this
 * chart asset.
 *
 * `charts.config_json` is the shared asset, but each dashboard keeps its own
 * frozen `dashboard_charts.chart_spec_json` snapshot (that snapshot is what
 * `refreshDashboardChart` replays and what the dashboard page renders). Without
 * this sync a rebuild-from-metric would update the asset while every dashboard
 * kept showing stale rows — i.e. no visible refresh at all.
 *
 * The written fields are exactly the ones `refreshDashboardChart` and the
 * variable-apply path write (`columns` / `rows` / `sourceSql` / `refreshedAt`),
 * so both refresh routes leave one consistent snapshot shape behind; everything
 * else in the spec (title, axes, colorScheme, layout hints) is preserved.
 *
 * A failed execution is deliberately NOT propagated: overwriting a dashboard
 * snapshot with empty rows would wipe cached data that is still valid to look at
 * (same rule as `handleDashboardVariableApply`).
 */
async function syncDashboardSnapshots(
  env: Env,
  chartId: string,
  exec: MetricExecResult,
  refreshedAt: string
): Promise<void> {
  if (exec.status !== 'success') return;

  const instances = await env.DB.prepare(
    'SELECT id, dashboard_id AS dashboardId, chart_spec_json AS specJson FROM dashboard_charts WHERE chart_id = ?'
  )
    .bind(chartId)
    .all<{ id: string; dashboardId: string; specJson: string }>();
  if (!instances.results.length) return;

  const statements = instances.results.map((row) => {
    const spec = safeJsonParse<Record<string, unknown>>(row.specJson, {});
    const refreshedSpec = {
      ...spec,
      columns: exec.columns,
      rows: exec.rows,
      sourceSql: exec.sourceSql,
      refreshedAt
    };
    return env.DB.prepare('UPDATE dashboard_charts SET chart_spec_json = ? WHERE id = ?').bind(JSON.stringify(refreshedSpec), row.id);
  });
  // Touch each affected dashboard once (a chart can appear twice on the same
  // dashboard), mirroring refreshDashboardChart's updated_at bump.
  for (const dashboardId of new Set(instances.results.map((row) => row.dashboardId))) {
    statements.push(env.DB.prepare('UPDATE dashboards SET updated_at = ? WHERE id = ?').bind(refreshedAt, dashboardId));
  }
  // One atomic batch — no per-row awaits.
  await env.DB.batch(statements);
}

export async function handleChartRefresh(env: Env, ctx: Identity, id: string, request: Request): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  const chart = await env.DB.prepare(
    `SELECT id, org_id, query_id AS queryId, chart_type AS chartType, config_json AS configJson,
            title, source, created_by AS createdBy, metric_refs_json AS metricRefsJson
       FROM charts WHERE id = ? AND org_id = ? AND created_by = ?`
  )
    .bind(id, ctx.orgId, ctx.sub)
    .first<{
      id: string; org_id: string; queryId: string | null; chartType: string;
      configJson: string; title: string; source: string; createdBy: string; metricRefsJson: string | null;
    }>();
  if (!chart) return failure('Chart not found.', 404);

  // Legacy path: no metric to re-execute. Tell the caller explicitly rather than
  // silently re-running a stale snapshot.
  if (!chart.metricRefsJson) {
    return failure('This chart is backed by a fixed query (query_id) and does not support refresh. Re-run the source query to update its data.', 409);
  }

  let refs: MetricRefsInput;
  try {
    refs = normalizeMetricRefs(JSON.parse(chart.metricRefsJson));
  } catch (error) {
    return failure(error instanceof Error ? error.message : 'Chart metric_refs_json is corrupted.', 500);
  }

  for (const metricId of refs.metricIds) {
    const seen = await loadVisibleMetric(env, ctx, metricId);
    if (seen instanceof Response) return failure('Metric not found.', 404);
  }

  const exec = await executeMetricQueryForChart(env, ctx, refs);

  const refreshedAt = new Date().toISOString();
  const prevConfig = safeJsonParse<Record<string, unknown>>(chart.configJson, {});
  const mergedConfig: Record<string, unknown> = {
    ...prevConfig,
    chartType: chart.chartType,
    title: chart.title,
    queryId: exec.queryId,
    sourceSql: exec.sourceSql,
    columns: exec.columns,
    rows: exec.rows,
    refreshedAt
  };

  await env.DB.prepare('UPDATE charts SET query_id = ?, config_json = ? WHERE id = ?')
    .bind(exec.queryId, JSON.stringify(mergedConfig), id)
    .run();

  await syncDashboardSnapshots(env, id, exec, refreshedAt);

  const data = {
    id,
    queryId: exec.queryId,
    status: exec.status,
    columns: publicColumns(exec.columns),
    rows: exec.rows,
    sourceSql: exec.sourceSql,
    config: mergedConfig,
    error: exec.error
  };
  return json({ success: exec.status === 'success', data }, 200);
}
