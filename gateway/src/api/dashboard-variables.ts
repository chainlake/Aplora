// Dashboard Filter / Variable DSL — Batch 4.
//
// A dashboard can declare *variables* (filters) that the viewer can change and
// "apply" to re-run the dashboard's metric-backed charts with the variable
// value merged into their metric query. Each variable is one of:
//   - date_range       → filters the chart's metric model `time_column` between
//                        two timestamps ({from, to}).
//   - dimension_filter → filters a declared model dimension to the chosen value
//                        (op '=').
//   - text             → same as dimension_filter but free-text driven; requires
//                        `config.dimension` to be a declared model dimension.
//
// A variable is *bound* to a chart instance via
// `dashboard_charts.bound_variables_json` (a JSON array of variable names). Only
// bound, metric-backed charts are re-executed on apply; legacy `query_id`
// charts (no live metric) and charts whose model does not support the variable
// are reported in `skipped` so the frontend can surface an "unsupported" hint.
//
// Re-execution reuses the SAME safe metric pipeline as the Chart/Meter layers:
// `generateMetricQuery` (dimension whitelist + `?` params) → `runMetricExecution`
// (governedReadOnlySql → getDefaultConnection → queryConnector → query asset).
// No second SQL-execution implementation is introduced here.

import { failure, json } from '../lib/http';
import { generateMetricQuery, loadVisibleMetric, type FilterInput, type MetricDimensionDef } from './metrics';
import { normalizeMetricRefs, runMetricExecution } from './charts';
import { loadVisibleDashboard, canMutateDashboard, loadDashboardRow } from './dashboard';
import { isDataSourceAccessDeniedError } from '../connectors/connector';
import type { Env, Identity } from '../types';

const VARIABLE_TYPES = new Set(['date_range', 'dimension_filter', 'text']);

type VariableConfig = {
  model_id?: string;
  dimension?: string;
  default?: unknown;
  options?: string[];
};

function safeParseJson<T>(value: string | null | undefined, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function safeParseNameArray(value: string | null | undefined): string[] {
  const parsed = safeParseJson<unknown>(value, null);
  if (Array.isArray(parsed)) return parsed.filter((v) => typeof v === 'string');
  return [];
}

// A `date_range` variable's bound value comes from a <input type="date"> picker,
// i.e. an ISO date string such as "2026-06-15" (optionally with a time part).
// Validate it before it reaches `toDateTime64(?, 3)` so a malformed value is
// rejected with a clear message at the apply boundary instead of failing inside
// ClickHouse and surfacing as a generic execution error.
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

function assertDateString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !ISO_DATE_RE.test(value.trim())) {
    throw new Error(`date_range ${field} must be an ISO date string (e.g. "2026-06-15"), got: ${JSON.stringify(value)}.`);
  }
  const ts = Date.parse(value);
  if (Number.isNaN(ts)) {
    throw new Error(`date_range ${field} is not a valid date: "${value}".`);
  }
  return value;
}

// ---------------------------------------------------------------------------
// Variable CRUD
// ---------------------------------------------------------------------------

interface CreateVariableBody {
  name?: string;
  type?: string;
  config?: unknown;
}

export async function handleDashboardVariableCreate(
  env: Env,
  ctx: Identity,
  dashboardId: string,
  request: Request
): Promise<Response> {
  const rp = await loadVisibleDashboard(env, ctx, dashboardId);
  if (rp instanceof Response) return rp;
  if (!(await canMutateDashboard(env, ctx, rp))) {
    return failure('Only the resource owner, a project admin, or an org admin can manage dashboard variables.', 403);
  }

  let body: CreateVariableBody;
  try {
    body = (await request.json()) as CreateVariableBody;
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }

  const name = body.name?.trim();
  const type = body.type;
  if (!name) return failure('name is required.', 400);
  if (!type || !VARIABLE_TYPES.has(type)) {
    return failure(`type must be one of ${[...VARIABLE_TYPES].join(', ')}.`, 400);
  }
  if (typeof body.config !== 'object' || body.config === null || Array.isArray(body.config)) {
    return failure('config must be an object.', 400);
  }

  const orgId = ctx.organizationId ?? ctx.orgId;
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  try {
    await env.DB.prepare(
      'INSERT INTO dashboard_variables (id, dashboard_id, name, type, config_json, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
      .bind(id, dashboardId, name, type, JSON.stringify(body.config), now)
      .run();
  } catch (error) {
    if (error instanceof Error && /unique/i.test(error.message)) {
      return failure('A variable with this name already exists on this dashboard.', 409);
    }
    throw error;
  }

  return json({ success: true, data: { id, name, type, config: body.config } }, 201);
}

export async function listDashboardVariables(
  env: Env,
  ctx: Identity,
  dashboardId: string
): Promise<Response> {
  const rp = await loadVisibleDashboard(env, ctx, dashboardId);
  if (rp instanceof Response) return rp;
  const rows = await env.DB.prepare(
    'SELECT id, name, type, config_json AS configJson FROM dashboard_variables WHERE dashboard_id = ? ORDER BY name'
  )
    .bind(dashboardId)
    .all<{ id: string; name: string; type: string; configJson: string }>();
  return json({
    success: true,
    data: rows.results.map((r) => ({ id: r.id, name: r.name, type: r.type, config: safeParseJson<VariableConfig>(r.configJson, {}) }))
  });
}

interface UpdateVariableBody {
  name?: string;
  type?: string;
  config?: unknown;
}

export async function handleDashboardVariableUpdate(
  env: Env,
  ctx: Identity,
  dashboardId: string,
  name: string,
  request: Request
): Promise<Response> {
  const rp = await loadVisibleDashboard(env, ctx, dashboardId);
  if (rp instanceof Response) return rp;
  if (!(await canMutateDashboard(env, ctx, rp))) {
    return failure('Only the resource owner, a project admin, or an org admin can manage dashboard variables.', 403);
  }

  const existing = await env.DB.prepare(
    'SELECT id, name, type, config_json AS configJson FROM dashboard_variables WHERE dashboard_id = ? AND name = ?'
  )
    .bind(dashboardId, name)
    .first<{ id: string; name: string; type: string; configJson: string }>();
  if (!existing) return failure('Variable not found.', 404);

  let body: UpdateVariableBody;
  try {
    body = (await request.json()) as UpdateVariableBody;
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }

  const orgId = ctx.organizationId ?? ctx.orgId;
  const now = new Date().toISOString();
  const sets: string[] = [];
  const params: (string)[] = [];

  const nextName = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : null;
  if (nextName && nextName !== existing.name) {
    sets.push('name = ?');
    params.push(nextName);
  }
  if (typeof body.type === 'string' && body.type && VARIABLE_TYPES.has(body.type)) {
    sets.push('type = ?');
    params.push(body.type);
  }
  if (typeof body.config === 'object' && body.config !== null && !Array.isArray(body.config)) {
    sets.push('config_json = ?');
    params.push(JSON.stringify(body.config));
  }
  if (sets.length === 0) return failure('No updatable fields provided.', 400);

  try {
    await env.DB.prepare(`UPDATE dashboard_variables SET ${sets.join(', ')} WHERE dashboard_id = ? AND name = ?`)
      .bind(...params, dashboardId, name)
      .run();
  } catch (error) {
    if (error instanceof Error && /unique/i.test(error.message)) {
      return failure('A variable with this name already exists on this dashboard.', 409);
    }
    throw error;
  }

  const updated = await env.DB.prepare(
    'SELECT id, name, type, config_json AS configJson FROM dashboard_variables WHERE dashboard_id = ? AND name = ?'
  )
    .bind(dashboardId, nextName ?? name)
    .first<{ id: string; name: string; type: string; configJson: string }>();
  return json({ success: true, data: { id: updated!.id, name: updated!.name, type: updated!.type, config: safeParseJson<VariableConfig>(updated!.configJson, {}) } });
}

export async function handleDashboardVariableDelete(
  env: Env,
  ctx: Identity,
  dashboardId: string,
  name: string
): Promise<Response> {
  const rp = await loadVisibleDashboard(env, ctx, dashboardId);
  if (rp instanceof Response) return rp;
  if (!(await canMutateDashboard(env, ctx, rp))) {
    return failure('Only the resource owner, a project admin, or an org admin can manage dashboard variables.', 403);
  }

  await env.DB.prepare('DELETE FROM dashboard_variables WHERE dashboard_id = ? AND name = ?').bind(dashboardId, name).run();
  // Clean the removed variable out of any bound chart's array so a deleted
  // variable never dangles in a binding list.
  const bound = await env.DB.prepare(
    'SELECT id, bound_variables_json AS b FROM dashboard_charts WHERE dashboard_id = ? AND bound_variables_json IS NOT NULL'
  )
    .bind(dashboardId)
    .all<{ id: string; b: string | null }>();
  for (const row of bound.results) {
    const names = safeParseNameArray(row.b);
    const next = names.filter((n) => n !== name);
    if (next.length !== names.length) {
      await env.DB.prepare('UPDATE dashboard_charts SET bound_variables_json = ? WHERE id = ?')
        .bind(next.length ? JSON.stringify(next) : null, row.id)
        .run();
    }
  }
  return json({ success: true });
}

// ---------------------------------------------------------------------------
// Chart bindings
// ---------------------------------------------------------------------------

interface UpdateChartBindingsBody {
  boundVariables?: unknown;
}

export async function handleChartBindingsUpdate(
  env: Env,
  ctx: Identity,
  dashboardId: string,
  chartId: string,
  request: Request
): Promise<Response> {
  const rp = await loadVisibleDashboard(env, ctx, dashboardId);
  if (rp instanceof Response) return rp;
  if (!(await canMutateDashboard(env, ctx, rp))) {
    return failure('Only the resource owner, a project admin, or an org admin can edit chart bindings.', 403);
  }

  const chart = await env.DB.prepare('SELECT id FROM dashboard_charts WHERE id = ? AND dashboard_id = ?')
    .bind(chartId, dashboardId)
    .first<{ id: string }>();
  if (!chart) return failure('Chart not found on this dashboard.', 404);

  let body: UpdateChartBindingsBody;
  try {
    body = (await request.json()) as UpdateChartBindingsBody;
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }
  if (!Array.isArray(body.boundVariables) || body.boundVariables.some((v) => typeof v !== 'string')) {
    return failure('boundVariables must be an array of strings.', 400);
  }

  await env.DB.prepare('UPDATE dashboard_charts SET bound_variables_json = ? WHERE id = ?')
    .bind(JSON.stringify(body.boundVariables), chartId)
    .run();
  return json({ success: true, data: { chartId, boundVariables: body.boundVariables as string[] } });
}

// ---------------------------------------------------------------------------
// Apply a variable: re-execute subscribed metric-backed charts
// ---------------------------------------------------------------------------

interface ApplyVariableBody {
  value?: unknown;
}

export async function handleDashboardVariableApply(
  env: Env,
  ctx: Identity,
  dashboardId: string,
  name: string,
  request: Request
): Promise<Response> {
  const rp = await loadVisibleDashboard(env, ctx, dashboardId);
  if (rp instanceof Response) return rp;
  // Applying re-executes metric queries (data access), so the actor must be
  // allowed to mutate the dashboard (same rule as chart refresh).
  if (!(await canMutateDashboard(env, ctx, rp))) {
    return failure('Only the resource owner, a project admin, or an org admin can apply dashboard variables.', 403);
  }

  const orgId = ctx.organizationId ?? ctx.orgId;
  const variable = await env.DB.prepare(
    'SELECT id, type, config_json FROM dashboard_variables WHERE dashboard_id = ? AND name = ?'
  )
    .bind(dashboardId, name)
    .first<{ id: string; type: string; config_json: string }>();
  if (!variable) return failure('Variable not found.', 404);

  let body: ApplyVariableBody;
  try {
    body = (await request.json()) as ApplyVariableBody;
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }
  if (body.value === undefined) return failure('value is required.', 400);

  const config = safeParseJson<VariableConfig>(variable.config_json, {});
  await loadDashboardRow(env, orgId, dashboardId);

  // All chart instances on this dashboard, with their rendered spec + the metric
  // refs of the shared chart asset (null for legacy query_id charts).
  const chartRows = await env.DB.prepare(
    `SELECT dc.id AS chartInstanceId, dc.bound_variables_json AS boundVariables,
            dc.chart_spec_json AS specJson, c.metric_refs_json AS metricRefsJson
       FROM dashboard_charts dc
       LEFT JOIN charts c ON c.id = dc.chart_id
      WHERE dc.dashboard_id = ?`
  )
    .bind(dashboardId)
    .all<{ chartInstanceId: string; boundVariables: string | null; specJson: string; metricRefsJson: string | null }>();

  const refreshed: Array<{ chartId: string; rows: Record<string, unknown>[]; columns: Array<{ name: string; type: string }>; refreshedAt: string; sourceSql: string }> = [];
  const skipped: Array<{ chartId: string; reason: string }> = [];

  for (const row of chartRows.results) {
    const boundNames = safeParseNameArray(row.boundVariables);
    if (!boundNames.includes(name)) continue; // not subscribed — leave untouched

    if (!row.metricRefsJson) {
      // Legacy query_id chart: no live metric to re-execute.
      skipped.push({ chartId: row.chartInstanceId, reason: 'legacy_query_id' });
      continue;
    }

    let refs: { metricId: string; groupBy?: string[]; filters?: FilterInput[]; timeGrain?: 'day' | 'week' | 'month' | 'quarter' | 'year'; orderBy?: Array<{ field: string; direction: 'asc' | 'desc' }>; limit?: number };
    try {
      const parsed = normalizeMetricRefs(JSON.parse(row.metricRefsJson));
      if (parsed.metricIds.length !== 1 || !parsed.metricIds[0]) {
        // Multi-metric charts (Batch 1+) are filtered through the v2 filter
        // path, which understands multi-metric QuerySpecs; the legacy
        // single-metric apply cannot re-execute them.
        skipped.push({ chartId: row.chartInstanceId, reason: 'multi_metric_not_supported' });
        continue;
      }
      refs = {
        metricId: parsed.metricIds[0],
        groupBy: parsed.groupBy,
        filters: parsed.filters,
        ...(parsed.timeGrain !== undefined ? { timeGrain: parsed.timeGrain } : {}),
        ...(parsed.orderBy !== undefined ? { orderBy: parsed.orderBy } : {}),
        ...(parsed.limit !== undefined ? { limit: parsed.limit } : {})
      };
    } catch {
      skipped.push({ chartId: row.chartInstanceId, reason: 'corrupt_metric_refs' });
      continue;
    }

    const loaded = await loadVisibleMetric(env, ctx, refs.metricId);
    if (loaded instanceof Response) {
      skipped.push({ chartId: row.chartInstanceId, reason: 'metric_not_visible' });
      continue;
    }

    // Build the merged filter list for this variable's value.
    const mergedFilters: FilterInput[] = [...(refs.filters ?? [])];
    const extraDimensions: MetricDimensionDef[] = [];
    let applyError: string | null = null;

    try {
      if (variable.type === 'date_range') {
        const range = body.value as { from?: unknown; to?: unknown };
        if (!range || typeof range.from !== 'string' || typeof range.to !== 'string') {
          throw new Error('date_range value must be { from, to } (ISO strings).');
        }
        // Validate the dates up front so a malformed value yields a clear
        // "invalid_value" skip rather than a confusing ClickHouse execution
        // error from toDateTime64(?, 3). This is the gate that keeps a bad date
        // string from producing a 500 mid-apply.
        const from = assertDateString(range.from, 'from');
        const to = assertDateString(range.to, 'to');
        const model = await env.DB.prepare('SELECT time_column AS timeColumn FROM semantic_models WHERE id = ? AND org_id = ?')
          .bind(loaded.row.model_id, orgId)
          .first<{ timeColumn: string | null }>();
        const timeColumn = model?.timeColumn;
        if (!timeColumn) throw new Error('model has no time_column');
        extraDimensions.push({ name: timeColumn, column: timeColumn });
        // The time column is a native DateTime/DateTime64 type; wrap the bound
        // value in toDateTime64(?, 3) so the comparison is type-correct and
        // actually takes effect (see §0 root-cause in the task prompt).
        mergedFilters.push({ dimension: timeColumn, op: '>=', value: from, castAs: 'datetime64_3' });
        mergedFilters.push({ dimension: timeColumn, op: '<=', value: to, castAs: 'datetime64_3' });
      } else {
        // dimension_filter and text both filter a declared model dimension.
        const dimension = config.dimension;
        if (!dimension) throw new Error('dimension_filter/text variable requires config.dimension');
        // The dimension must be declared on THIS chart's model; if not, skip the
        // chart rather than fabricate a filter (keeps the SQL whitelist intact).
        const modelDims = await env.DB.prepare('SELECT dimensions_json AS d FROM semantic_models WHERE id = ? AND org_id = ?')
          .bind(loaded.row.model_id, orgId)
          .first<{ d: string }>();
        const declared = safeParseJson<Array<{ name: string }>>(modelDims?.d ?? '[]', []);
        if (!declared.some((d) => d.name === dimension)) {
          throw new Error('dimension_not_supported');
        }
        mergedFilters.push({ dimension, op: '=', value: body.value });
      }
    } catch (error) {
      applyError = error instanceof Error ? error.message : 'invalid_variable_value';
    }

    if (applyError) {
      // 'dimension_not_supported' is the expected "this chart can't use this
      // variable" case; map it to a stable reason for the frontend.
      const reason = applyError === 'dimension_not_supported' ? 'dimension_not_supported' : 'invalid_value';
      skipped.push({ chartId: row.chartInstanceId, reason });
      continue;
    }

    let generated;
    try {
      generated = await generateMetricQuery(env, ctx, refs.metricId, refs.groupBy ?? [], mergedFilters, extraDimensions, {
        ...(refs.timeGrain !== undefined ? { timeGrain: refs.timeGrain } : {}),
        ...(refs.orderBy !== undefined ? { orderBy: refs.orderBy } : {}),
        ...(refs.limit !== undefined ? { limit: refs.limit } : {})
      });
    } catch (error) {
      skipped.push({ chartId: row.chartInstanceId, reason: 'dimension_not_supported' });
      continue;
    }

    const exec = await runMetricExecution(env, ctx, generated);
    if (exec.status === 'failed') {
      // A metric-backed chart whose re-execution failed must NOT be written
      // back with empty rows (which would wipe its cached snapshot) nor
      // reported as refreshed. Route it to `skipped` with a stable reason;
      // a "no visible data source" denial gets its own reason so the frontend
      // can distinguish it from the other skip cases.
      const reason = isDataSourceAccessDeniedError(exec.error) ? 'data_source_not_visible' : 'execution_failed';
      skipped.push({ chartId: row.chartInstanceId, reason });
      continue;
    }

    const existingSpec = safeParseJson<Record<string, unknown>>(row.specJson, {});
    const refreshedAt = new Date().toISOString();
    const refreshedSpec = {
      ...existingSpec,
      columns: exec.columns,
      rows: exec.rows,
      sourceSql: exec.sourceSql,
      refreshedAt
    };
    await env.DB.prepare('UPDATE dashboard_charts SET chart_spec_json = ? WHERE id = ?')
      .bind(JSON.stringify(refreshedSpec), row.chartInstanceId)
      .run();

    refreshed.push({
      chartId: row.chartInstanceId,
      rows: exec.rows,
      columns: exec.columns,
      refreshedAt,
      sourceSql: exec.sourceSql
    });
  }

  return json({ success: true, data: { refreshed, skipped } }, 200);
}
