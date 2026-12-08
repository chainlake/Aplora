/**
 * Batch 2 — dimension-bound filters for v2 dashboards.
 *
 * Two endpoints (wired in index.ts):
 * - POST /api/dashboards/:id/v2/filter — apply filter values to a v2 board.
 *   Resolves, per chart card, which spec filters bind (auto-bind by model
 *   dimension, with per-card ignore/force overrides), merges them as
 *   *structured* FilterInput into each card's QuerySpec, and executes via
 *   the existing metric path (`buildQuerySpec` + `runMetricExecution`), so
 *   permission checks, `?`-binding, and audit are identical to any other
 *   metric execution. Nothing is persisted — v2 renders live. Read-only
 *   callers need only `canView` (unlike the v1 variable-apply endpoint,
 *   which writes snapshots and therefore requires mutate rights).
 * - GET /api/models/:modelId/dimensions/:name/values — permission-gated,
 *   row-capped DISTINCT values for filter dropdowns.
 */

import { failure, json } from '../lib/http';
import { requireMfaComplianceForActiveOrg } from '../auth/mfa-enforcement';
import {
  assertSafeIdentifier,
  buildQuerySpec,
  loadVisibleMetric,
  type FilterInput,
  type MetricDimensionDef
} from './metrics';
import { runMetricExecution } from './charts';
import { loadVisibleDashboard, loadDashboardRow } from './dashboard';
import { loadVisibleModel, parseDimensionsJson } from './semantic-models';
import { buildJoinedFields, loadSlayerBundle, SlayerUpstreamError } from './slayer';
import { getConnectionById, getDefaultConnection, queryConnector } from '../connectors/connector';
import { createQueryAsset, finishQueryAsset, isTimeoutErrorMessage } from '../assets';
import {
  readOnlySql,
  governSql,
  isPlainTableRef,
  boundedRows,
  METRIC_QUERY_MAX_BYTES,
  METRIC_QUERY_TIMEOUT_SECONDS
} from '../sql/policy';
import {
  DashboardSpecV2Schema,
  type DashboardCard,
  type DashboardFilter,
  type MetricQuerySpec,
  type QuerySpec
} from '../agents/dashboard-spec.ts';
import type { Env, Identity } from '../types';

type ChartCard = Extract<DashboardCard, { kind: 'chart' }>;

interface ModelInfo {
  modelId: string;
  timeColumn: string | null;
  dimensions: MetricDimensionDef[];
  /** Dotted paths reachable through active relationships. */
  joinedDimensions: Set<string>;
  /** `${relatedModelId}:${displayNameOrSlayerName}` -> dotted path. */
  joinedByModelDimension: Map<string, string>;
  /** Human-readable dotted path (`Customers.Region`) -> SLayer path. */
  joinedByLabel: Map<string, string>;
  reachableModelIds: Set<string>;
}

async function loadModelInfo(
  env: Env,
  ctx: Identity,
  modelId: string
): Promise<ModelInfo | Response> {
  const loaded = await loadVisibleModel(env, ctx, modelId);
  if (loaded instanceof Response) return loaded;
  // Joined fields are optional for filtering: a model without a datasource or
  // with a broken relationship still supports its own dimensions.
  let joined: ReturnType<typeof buildJoinedFields> = [];
  try {
    const bundle = await loadSlayerBundle(env, ctx, modelId);
    joined = buildJoinedFields(bundle).filter((field) => field.kind === 'dimension');
  } catch (error) {
    if (!(error instanceof SlayerUpstreamError)) throw error;
  }
  const joinedByModelDimension = new Map<string, string>();
  const joinedByLabel = new Map<string, string>();
  const ambiguousLabels = new Set<string>();
  for (const field of joined) {
    joinedByModelDimension.set(`${field.modelId}:${field.name}`, field.path);
    joinedByModelDimension.set(`${field.modelId}:${field.slayerName}`, field.path);
    const existing = joinedByLabel.get(field.label);
    if (existing && existing !== field.path) ambiguousLabels.add(field.label);
    else joinedByLabel.set(field.label, field.path);
  }
  for (const label of ambiguousLabels) joinedByLabel.delete(label);
  return {
    modelId,
    timeColumn: loaded.row.time_column,
    dimensions: parseDimensionsJson(loaded.row.dimensions_json),
    joinedDimensions: new Set(joined.map((field) => field.path)),
    joinedByModelDimension,
    joinedByLabel,
    reachableModelIds: new Set(joined.map((field) => field.modelId))
  };
}

/** Model behind a card's inline metric query (spec.modelId wins; else the metric's model). */
async function resolveCardModel(
  env: Env,
  ctx: Identity,
  query: MetricQuerySpec
): Promise<{ modelId: string } | { error: Response }> {
  if (query.modelId) return { modelId: query.modelId };
  const loaded = await loadVisibleMetric(env, ctx, query.metrics[0]);
  if (loaded instanceof Response) return { error: loaded };
  return { modelId: loaded.row.model_id };
}

/**
 * Resolve a dashboard filter target to a card-model field. Own dimensions win;
 * otherwise a dotted path is accepted when reachable; a bare dimension plus a
 * related modelId resolves through the joined-field index.
 */
export function resolveDashboardFilterDimension(
  model: {
    dimensions: Set<string>;
    joinedDimensions: Set<string>;
    joinedByModelDimension: Map<string, string>;
    joinedByLabel?: Map<string, string>;
  },
  target: { modelId?: string; dimension: string }
): { dimension: string; inModel: boolean } {
  let dimension = target.dimension;
  if (!model.dimensions.has(dimension) && !model.joinedDimensions.has(dimension)) {
    if (target.modelId) {
      const joinedPath = model.joinedByModelDimension.get(
        `${target.modelId}:${dimension}`
      );
      if (joinedPath) dimension = joinedPath;
    }
    if (!model.dimensions.has(dimension) && !model.joinedDimensions.has(dimension)) {
      const joinedPath = model.joinedByLabel?.get(dimension);
      if (joinedPath) dimension = joinedPath;
    }
  }
  return {
    dimension,
    inModel: model.dimensions.has(dimension) || model.joinedDimensions.has(dimension)
  };
}

function isDateRangeValue(value: unknown): value is { from: string; to: string } {
  if (!value || typeof value !== 'object') return false;
  const { from, to } = value as { from?: unknown; to?: unknown };
  return typeof from === 'string' && typeof to === 'string' && from.length > 0 && to.length > 0;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function assertIsoDate(value: string, what: string): void {
  if (!ISO_DATE.test(value) || Number.isNaN(Date.parse(value))) {
    throw new Error(`${what} must be a YYYY-MM-DD date.`);
  }
}

function assertScalarOrStringArray(value: unknown, multi: boolean, name: string): void {
  if (multi) {
    if (!Array.isArray(value) || value.length === 0) throw new Error(`Filter "${name}" needs a non-empty array value.`);
    if (value.length > 100) throw new Error(`Filter "${name}" accepts at most 100 values.`);
    for (const v of value) {
      if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') {
        throw new Error(`Filter "${name}" accepts only scalar values.`);
      }
    }
    return;
  }
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
    throw new Error(`Filter "${name}" needs a scalar value.`);
  }
}

export async function handleV2FilterApply(
  env: Env,
  ctx: Identity,
  dashboardId: string,
  request: Request
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  const rp = await loadVisibleDashboard(env, ctx, dashboardId);
  if (rp instanceof Response) return rp;

  let body: { values?: Record<string, unknown> };
  try {
    body = (await request.json()) as { values?: Record<string, unknown> };
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }
  const values = body.values;
  if (!values || typeof values !== 'object' || Array.isArray(values)) {
    return failure('values must be an object keyed by filter id.', 400);
  }

  const orgId = ctx.organizationId ?? ctx.orgId;
  const dashboard = await loadDashboardRow(env, orgId, dashboardId);
  if (!dashboard) return failure('Dashboard not found.', 404);
  const dslRow = await env.DB.prepare('SELECT dsl_json AS dslJson FROM dashboards WHERE id = ? AND org_id = ?')
    .bind(dashboardId, orgId)
    .first<{ dslJson: string | null }>();
  let parsed: unknown = null;
  try {
    parsed = dslRow?.dslJson ? JSON.parse(dslRow.dslJson) : null;
  } catch {
    parsed = null;
  }
  const specResult = DashboardSpecV2Schema.safeParse(parsed);
  if (!specResult.success) {
    return failure('This dashboard is not a v2 dashboard; use the legacy variable apply endpoint.', 400);
  }
  const spec = specResult.data;

  const byId = new Map(spec.filters.map((f) => [f.id, f]));
  for (const key of Object.keys(values)) {
    if (!byId.has(key)) return failure(`Unknown filter "${key}".`, 400);
  }
  // Validate every supplied value against its filter definition up front so a
  // bad value fails the whole request instead of half-applying.
  for (const [key, value] of Object.entries(values)) {
    const filter = byId.get(key)!;
    try {
      validateFilterValue(filter, value);
    } catch (error) {
      return failure(error instanceof Error ? error.message : `Invalid value for filter "${key}".`, 400);
    }
  }

  const refreshed: Array<{
    cardId: string;
    columns: Array<{ name: string; type: string }>;
    rows: Record<string, unknown>[];
    sourceSql: string;
  }> = [];
  const skipped: Array<{ cardId: string; reason: string }> = [];

  for (const card of spec.cards) {
    if (card.kind !== 'chart') continue;
    const outcome = await applyToCard(env, ctx, card, spec.filters, values);
    if (outcome.ok) refreshed.push(outcome.refreshed);
    else skipped.push({ cardId: card.id, reason: outcome.reason });
  }

  return json({ success: true, data: { refreshed, skipped } });
}

function validateFilterValue(filter: DashboardFilter, value: unknown): void {
  if (value === undefined || value === null || value === '') return; // unset — ignored
  if (filter.type === 'date_range') {
    if (!isDateRangeValue(value)) throw new Error(`Filter "${filter.name}" needs {from,to} dates.`);
    assertIsoDate(value.from, `Filter "${filter.name}" from`);
    assertIsoDate(value.to, `Filter "${filter.name}" to`);
    return;
  }
  if (filter.type === 'text') {
    if (typeof value !== 'string') throw new Error(`Filter "${filter.name}" needs a string value.`);
    return;
  }
  assertScalarOrStringArray(value, filter.multi === true, filter.name);
}

function isUnset(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return true;
  if (typeof value === 'object' && !Array.isArray(value)) {
    const { from, to } = value as { from?: unknown; to?: unknown };
    return !(typeof from === 'string' && from) && !(typeof to === 'string' && to);
  }
  return false;
}

async function applyToCard(
  env: Env,
  ctx: Identity,
  card: ChartCard,
  filters: DashboardFilter[],
  values: Record<string, unknown>
): Promise<
  | { ok: true; refreshed: { cardId: string; columns: Array<{ name: string; type: string }>; rows: Record<string, unknown>[]; sourceSql: string } }
  | { ok: false; reason: string }
> {
  const inline = card.inline;
  if (!inline?.query) return { ok: false, reason: 'no_query' };
  if (inline.query.kind !== 'metric') return { ok: false, reason: 'sql_not_supported' };
  const query = inline.query as MetricQuerySpec;

  const resolved = await resolveCardModel(env, ctx, query);
  if ('error' in resolved) return { ok: false, reason: 'metric_not_visible' };
  // Every metric must be visible to the actor, not just the resolving one.
  for (const metricId of query.metrics) {
    const seen = await loadVisibleMetric(env, ctx, metricId);
    if (seen instanceof Response) return { ok: false, reason: 'metric_not_visible' };
  }
  const model = await loadModelInfo(env, ctx, resolved.modelId);
  if (model instanceof Response) return { ok: false, reason: 'model_not_visible' };

  const overrides = (card as { filterOverrides?: { ignore?: string[]; force?: string[] } }).filterOverrides;
  const ignored = new Set(overrides?.ignore ?? []);
  const forced = new Set(overrides?.force ?? []);

  const dims = new Set(model.dimensions.map((d) => d.name));
  const merged: FilterInput[] = [];
  const extraDimensions: MetricDimensionDef[] = [];
  let affected = false;

  for (const filter of filters) {
    if (ignored.has(filter.id)) continue;
    const value = values[filter.id];
    if (isUnset(value)) continue;
    if (filter.type === 'date_range') {
      const autoApplies = model.timeColumn != null;
      if (!forced.has(filter.id) && !autoApplies) continue;
      if (model.timeColumn == null) return { ok: false, reason: 'no_time_column' };
      const timeCol = model.timeColumn;
      assertSafeIdentifier(timeCol, 'model time_column');
      extraDimensions.push({ name: timeCol, column: timeCol });
      const { from, to } = value as { from: string; to: string };
      merged.push({ dimension: timeCol, op: '>=', value: from, castAs: 'datetime64_3' });
      merged.push({ dimension: timeCol, op: '<=', value: to, castAs: 'datetime64_3' });
      affected = true;
      continue;
    }

    // A filter may target a related model's dimension. The stored target can
    // be a dotted path already, or a bare dimension + related modelId; resolve
    // the latter to the reachable dotted path.
    const resolvedDimension = resolveDashboardFilterDimension(
      {
        dimensions: dims,
        joinedDimensions: model.joinedDimensions,
        joinedByModelDimension: model.joinedByModelDimension,
        joinedByLabel: model.joinedByLabel
      },
      filter.target
    );
    const dim = resolvedDimension.dimension;
    const inModel = resolvedDimension.inModel;
    const modelMatches =
      !filter.target.modelId ||
      filter.target.modelId === resolved.modelId ||
      model.reachableModelIds.has(filter.target.modelId);
    if (!forced.has(filter.id) && !(modelMatches && inModel)) continue;
    if (!inModel) return { ok: false, reason: 'dimension_not_supported' };
    if (filter.type === 'text' || !filter.multi) {
      merged.push({ dimension: dim, op: '=', value: value as string });
    } else {
      merged.push({ dimension: dim, op: 'in', value: value as unknown[] });
    }
    affected = true;
  }

  if (!affected) return { ok: false, reason: 'not_affected' };

  let generated;
  try {
    generated = await buildQuerySpec(
      env,
      ctx,
      {
        kind: 'metric',
        modelId: resolved.modelId,
        metrics: [...query.metrics],
        groupBy: [...(query.groupBy ?? [])],
        timeGrain: query.timeGrain,
        filters: [...(query.filters ?? []), ...merged],
        orderBy: [...(query.orderBy ?? [])],
        ...(query.limit !== undefined ? { limit: query.limit } : {})
      },
      { extraDimensions }
    );
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? `build_failed: ${error.message}` : 'build_failed' };
  }

  const exec = await runMetricExecution(env, ctx, generated);
  if (exec.status !== 'success') {
    return { ok: false, reason: 'execution_failed' };
  }
  return {
    ok: true,
    refreshed: { cardId: card.id, columns: exec.columns, rows: exec.rows, sourceSql: exec.sourceSql }
  };
}

// ---------------------------------------------------------------------------
// Distinct dimension values for filter dropdowns
// ---------------------------------------------------------------------------

const VALUES_LIMIT_DEFAULT = 100;
const VALUES_LIMIT_MAX = 500;

export async function handleDimensionValues(
  env: Env,
  ctx: Identity,
  modelId: string,
  dimensionName: string,
  url: URL,
  request: Request
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  const loaded = await loadVisibleModel(env, ctx, modelId);
  if (loaded instanceof Response) return loaded;
  const dims = parseDimensionsJson(loaded.row.dimensions_json);
  const dim = dims.find((d) => d.name === dimensionName);
  if (!dim) return failure(`Dimension "${dimensionName}" is not declared on this model.`, 400);
  assertSafeIdentifier(dim.column, `dimension column "${dimensionName}"`);

  const limit = boundedRows(url.searchParams.get('limit'), VALUES_LIMIT_DEFAULT, VALUES_LIMIT_MAX);
  const q = url.searchParams.get('q') ?? '';

  let conn;
  try {
    conn = loaded.row.data_connection_id
      ? await getConnectionById(env, ctx, loaded.row.data_connection_id)
      : await getDefaultConnection(env, ctx);
  } catch (error) {
    return failure(error instanceof Error ? error.message : 'No data source configured.', 403);
  }

  const params: unknown[] = [];
  let where = `${dim.column} IS NOT NULL`;
  if (q) {
    // Substring match without LIKE wildcards in user input: position() takes
    // the needle literally, so %, _ and backslashes cannot widen the match.
    where += ` AND position(${dim.column}, ?) > 0`;
    params.push(q);
  }
  const baseTable = loaded.row.base_table;
  const fromSource = isPlainTableRef(baseTable) ? baseTable.trim() : `(${baseTable})`;
  const rawSql = `SELECT DISTINCT ${dim.column} AS value FROM ${fromSource} AS chainlake_model WHERE ${where} ORDER BY 1 LIMIT ${limit}`;
  const sql = governSql(readOnlySql(rawSql, limit, 'chainlake_model_values'), METRIC_QUERY_TIMEOUT_SECONDS, METRIC_QUERY_MAX_BYTES, conn.db_type);

  const queryId = await createQueryAsset(env, ctx, {
    sql,
    params,
    source: 'metric_query'
  });
  const startedAt = Date.now();
  try {
    const result = await queryConnector(env, conn, sql, params);
    await finishQueryAsset(
      env,
      queryId,
      { data: result.data ?? [], meta: result.meta ?? [], rows: result.rows ?? 0 },
      startedAt
    );
    const values = ((result.data ?? []) as Array<Record<string, unknown>>)
      .map((row) => row.value)
      .filter((v): v is string | number => typeof v === 'string' || typeof v === 'number');
    return json({ success: true, data: { queryId, values } });
  } catch (error) {
    await finishQueryAsset(env, queryId, null, startedAt, error);
    return failure(error instanceof Error ? error.message : 'Failed to load dimension values.', 500);
  }
}
