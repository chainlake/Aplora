// Metric API + SQL generation engine — Batch 2 (Metric layer).
//
// A metric is a *derived* resource: it belongs to exactly one `semantic_model`
// (Batch 1) and declares an aggregation over that model's declared dimensions /
// columns. It is the foundation the later Chart / Dashboard / Agent layers
// (Batches 3-5) build on.
//
// CRUD surface (structure aligned with Batch 1's Model layer):
//   POST   /api/metrics               create
//   GET    /api/metrics               list (filtered by model visibility)
//   GET    /api/metrics/:id           detail
//   PATCH  /api/metrics/:id           update
//   DELETE /api/metrics/:id           delete
//   POST   /api/metrics/:id/query     generate + execute, persist to queries
//
// Security model (this is the heart of the batch):
//   - `generateMetricQuery` / `buildMetricSql` produce parameterised SQL. Every
//     user-supplied filter VALUE is bound as a `?` parameter — never concatenated
//     into the SQL string. Dimension / column references are validated against
//     the model's declared `dimensions_json` (a whitelist) before they may appear
//     in SQL, so a caller cannot address an undeclared column. `expression` is
//     restricted to a single safe identifier. This is the guard that prevents
//     reading undeclared fields or injecting SQL.
//   - Execution REUSES the existing safe path (no second implementation):
//     governedReadOnlySql (read-only whitelist + timeout + scan limit, Part A)
//     -> getDefaultConnection -> queryConnector -> createQueryAsset /
//     finishQueryAsset. The generated SQL carries `?` placeholders and the
//     bind values are forwarded to queryConnector as `query_params`, so the
//     gateway never concatenates user input into SQL.
//   - Visibility is derived from the metric's model: you can only see / query a
//     metric whose model you can `canView`, and mutation follows the model's
//     owner / project-admin / org-admin rule. No separate resource_permissions
//     row is created for metrics (their scope is the model's scope).
//
// Delete protection: this module registers a dependent checker with the
// `registerSemanticModelDependentChecker` extension point from Batch 1, so a
// model that is still referenced by a metric cannot be deleted (the model's
// DELETE handler refuses with 409). The hook is wired via
// `ensureMetricModelDependencyRegistered()` called at module load in index.ts.

import { failure, json } from '../lib/http';
import { QuerySpecSchema } from '../agents/dashboard-spec.ts';
import { requireMfaComplianceForActiveOrg } from '../auth/mfa-enforcement';
import { canView } from '../permissions';
import { readOnlySql, governSql, isPlainTableRef, boundedRows, METRIC_QUERY_MAX_BYTES, METRIC_QUERY_TIMEOUT_SECONDS } from '../sql/policy';
import { getConnectionById, getDefaultConnection, queryConnector } from '../connectors/connector';
import { createQueryAsset, finishQueryAsset, isTimeoutErrorMessage } from '../assets';
import {
  canMutateModel,
  loadVisibleModel,
  parseDimensionsJson,
  registerSemanticModelDependentChecker
} from './semantic-models';
import {
  compileSlayerQuery,
  ensureSlayerDatasource,
  loadSlayerBundle,
  SlayerUpstreamError,
  translateSlayerQueryNames,
  type SlayerTimeDimension
} from './slayer';
import {
  sanitizeSlayerSegment,
  slayerDatasourceName,
  slayerDatasourceType,
  slayerRealOrgId,
  type ChainLakeMetricShape
} from '../agents/slayer-convert';
import type { Env, Identity } from '../types';
import type { ResourcePermission } from '../permissions/types';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type Aggregation = 'sum' | 'count' | 'avg' | 'min' | 'max' | 'count_distinct';

export type FilterOp =
  | '=' | '!=' | '>' | '<' | '>=' | '<='
  | 'in' | 'like' | 'not_like' | 'is_null' | 'is_not_null';

export interface FilterInput {
  dimension: string;
  op: FilterOp;
  value?: unknown;
  // When set, the bound value is wrapped in an explicit ClickHouse cast at SQL
  // generation time so the comparison is type-correct regardless of how the
  // connector infers the bind parameter's type. Currently only used by
  // `date_range` dashboard variables that filter a native DateTime/DateTime64
  // column. Extend with more variants only if a real need shows up.
  castAs?: 'datetime64_3';
}

export interface MetricDimensionDef {
  name: string;
  column: string;
  type?: string;
  description?: string;
}

export interface ModelForMetric {
  baseTable: string;
  dimensions: MetricDimensionDef[];
  /**
   * Native timestamp column used for timeGrain bucketing (semantic_models
   * `time_column`). When set and `opts.timeGrain` is requested, the group-by
   * dimension mapped to this column is wrapped in `date_trunc`.
   */
  timeColumn?: string | null;
}

export interface MetricForSql {
  aggregation: Aggregation;
  expression: string | null;
  fixedFilters: FilterInput[];
}

/** Pure SQL output: no connection info (the pure builder never sees it). */
export interface MetricQueryOpts {
  /**
   * Bucket the model's time column (`ModelForMetric.timeColumn`, must appear
   * in groupBy via a declared dimension) with `date_trunc`. Portable across
   * ClickHouse and Postgres.
   */
  timeGrain?: 'day' | 'week' | 'month' | 'quarter' | 'year';
  /** `field` is a group-by dimension name or a metric alias (`metric_value[_N]`). */
  orderBy?: Array<{ field: string; direction: 'asc' | 'desc' }>;
  /** Row cap. Callers may impose a lower cap on top. */
  limit?: number;
}

export const MAX_QUERY_SPEC_LIMIT = 10000;

const TIME_GRAIN_MANIFEST: Record<NonNullable<MetricQueryOpts['timeGrain']>, string> = {
  day: 'day',
  week: 'week',
  month: 'month',
  quarter: 'quarter',
  year: 'year'
};

/** Metric alias for the i-th metric. Single-metric queries keep the legacy
 * `metric_value` alias (tools, charts, and dashboard snapshots depend on it);
 * multi-metric queries use indexed aliases. */
export function metricValueAlias(index: number, total: number): string {
  return total === 1 ? 'metric_value' : `metric_value_${index}`;
}

/** Pure SQL output: no connection info (the pure builder never sees it). */
export interface BuiltMetricSql {
  sql: string;
  params: unknown[];
}

export interface GeneratedMetricQuery extends BuiltMetricSql {
  /**
   * The model the metric was built on — its data connection is where the
   * query must execute (never the session default, which may point at a
   * different source). Null only when the model row carries none.
   */
  dataConnectionId: string | null;
}

// ---------------------------------------------------------------------------
// SQL generation (pure core + env-backed wrapper)
// ---------------------------------------------------------------------------

// A column / expression may be a single identifier: optionally quoted with " or
// `, optionally qualified with up to two dots. Anything else (operators,
// parens, semicolons, spaces) is rejected — this is what keeps `expression` and
// declared dimension columns from carrying injected SQL.
const SAFE_IDENT = /^(`[^`]+`|"[^"]+"|[\w]+)(\.(`[^`]+`|"[^"]+"|[\w]+)){0,2}$/;

// Exported for the dashboard filter endpoints, which resolve dimension
// columns off model rows the same way the builder does.
export function assertSafeIdentifier(value: string, what: string): void {
  if (!SAFE_IDENT.test(value.trim())) {
    throw new Error(`Invalid ${what}: "${value}". Only a single table/column identifier is allowed.`);
  }
}

const COMPARISON_OPS: ReadonlySet<FilterOp> = new Set(['=', '!=', '>', '<', '>=', '<=']);
const AGGREGATIONS_REQUIRING_EXPRESSION: ReadonlySet<Aggregation> = new Set(['sum', 'avg', 'min', 'max', 'count_distinct']);

function assertScalarValue(value: unknown, dimension: string): void {
  if (value === null || value === undefined) throw new Error(`Filter on "${dimension}" requires a value.`);
  if (typeof value === 'object') throw new Error(`Filter value on "${dimension}" must be a scalar, not an array or object.`);
}

/**
 * Render a single filter into a WHERE clause fragment, pushing its bind value(s)
 * onto `params`. The dimension must be a declared dimension of the model; its
 * column is taken from the (already validated) model definition, so only
 * declared columns reach SQL. Every non-null value is a `?` bind parameter.
 */
function renderFilter(filter: FilterInput, model: ModelForMetric, params: unknown[]): string {
  if (typeof filter !== 'object' || filter === null) throw new Error('Each filter must be an object.');
  const dim = model.dimensions.find((d) => d.name === filter.dimension);
  if (!dim) {
    throw new Error(`Dimension "${filter.dimension}" is not declared on this model. Filters may only reference declared dimensions.`);
  }
  assertSafeIdentifier(dim.column, `dimension column "${filter.dimension}"`);
  const col = dim.column;
  const op = filter.op;

  switch (op) {
    case 'is_null':
      return `${col} IS NULL`;
    case 'is_not_null':
      return `${col} IS NOT NULL`;
    case 'in': {
      const vals = filter.value;
      if (!Array.isArray(vals) || vals.length === 0) throw new Error('Filter op "in" requires a non-empty array value.');
      if (vals.length > 100) throw new Error('Filter op "in" supports at most 100 values.');
      const placeholders = vals.map((v) => {
        assertScalarValue(v, filter.dimension);
        params.push(v);
        return '?';
      });
      return `${col} IN (${placeholders.join(', ')})`;
    }
    case 'like':
    case 'not_like': {
      assertScalarValue(filter.value, filter.dimension);
      params.push(filter.value);
      return `${col} ${op === 'like' ? 'LIKE' : 'NOT LIKE'} ?`;
    }
    default:
      if (!COMPARISON_OPS.has(op)) throw new Error(`Unsupported filter op: ${String(op)}.`);
      assertScalarValue(filter.value, filter.dimension);
      params.push(filter.value);
      // When the filter opts into an explicit cast, wrap the bind parameter in
      // a ClickHouse cast so the comparison is type-correct even though the
      // connector infers the bound value's type from the JS value (a date-range
      // string would otherwise be treated as a `String` param and the comparison
      // against a DateTime/DateTime64 column would silently not match).
      if (filter.castAs === 'datetime64_3') {
        return `${col} ${op} toDateTime64(?, 3)`;
      }
      return `${col} ${op} ?`;
  }
}

function validateAndRenderFilters(filters: FilterInput[], model: ModelForMetric, params: unknown[]): string {
  if (!Array.isArray(filters)) throw new Error('filters must be an array.');
  return filters
    .map((f) => renderFilter(f, model, params))
    .filter((clause) => clause.length > 0)
    .join(' AND ');
}

/** Build the aggregation expression. `count` with no expression -> COUNT(*). */
function renderAggregation(metric: MetricForSql): string {
  const agg = metric.aggregation;
  const expr = metric.expression?.trim() || '';
  if (agg === 'count') {
    return expr ? `COUNT(${expr})` : 'COUNT(*)';
  }
  if (!expr) {
    if (agg === 'count_distinct') throw new Error('count_distinct requires an expression.');
    throw new Error(`${agg} requires an expression.`);
  }
  assertSafeIdentifier(expr, 'expression');
  if (agg === 'count_distinct') return `COUNT(DISTINCT ${expr})`;
  return `${agg.toUpperCase()}(${expr})`;
}

function escapeAlias(name: string): string {
  return name.replace(/`/g, '');
}

/**
 * Pure SQL builder. Given a resolved model + metric definition, a list of
 * group_by dimension names, and request filters, return parameterised SQL plus
 * the ordered bind params. This function performs NO I/O and is the unit under
 * test for the parameterisation + dimension-whitelist guarantees.
 *
 * Guarantees:
 *  - `groupBy` / `filters.dimension` must each be a declared model dimension,
 *    else it throws (prevents addressing undeclared columns).
 *  - every filter value is emitted as a `?` bind parameter — never concatenated.
 *  - `expression` and declared dimension columns are restricted to a single safe
 *    identifier.
 */
export function buildMetricSql(
  model: ModelForMetric,
  metric: MetricForSql | MetricForSql[],
  groupBy: string[],
  filters: FilterInput[],
  opts: MetricQueryOpts = {}
): BuiltMetricSql {
  if (!model?.baseTable || !Array.isArray(model.dimensions)) throw new Error('A model with base_table and dimensions is required.');
  const metrics = Array.isArray(metric) ? metric : [metric];
  if (metrics.length === 0) throw new Error('At least one metric is required.');
  for (const m of metrics) {
    if (!m?.aggregation) throw new Error('Each metric needs an aggregation.');
  }

  // Validate every declared dimension column up front (defense in depth).
  for (const d of model.dimensions) assertSafeIdentifier(d.column, `dimension column "${d.name}"`);

  const params: unknown[] = [];
  const groupCols: string[] = [];
  const selectCols: string[] = [];
  const seen = new Set<string>();
  // Dimension name -> rendered GROUP BY expression (plain column, or the
  // date_trunc bucket when timeGrain targets it).
  const groupExprByName = new Map<string, string>();
  for (const name of groupBy ?? []) {
    if (seen.has(name)) continue;
    const dim = model.dimensions.find((d) => d.name === name);
    if (!dim) {
      throw new Error(`Dimension "${name}" is not declared on this model. group_by may only reference declared dimensions.`);
    }
    seen.add(name);
    let expr = dim.column;
    if (opts.timeGrain !== undefined && model.timeColumn != null && dim.column === model.timeColumn) {
      const grain = TIME_GRAIN_MANIFEST[opts.timeGrain];
      if (!grain) throw new Error(`Unsupported timeGrain "${opts.timeGrain}".`);
      expr = `date_trunc('${grain}', ${dim.column})`;
    }
    groupExprByName.set(name, expr);
    groupCols.push(expr);
    selectCols.push(`${expr} AS \`${escapeAlias(name)}\``);
  }
  if (opts.timeGrain !== undefined) {
    if (model.timeColumn == null) throw new Error('timeGrain requires the model to declare a time_column.');
    const bucketed = [...groupExprByName.values()].some((expr) => expr.startsWith('date_trunc('));
    if (!bucketed) {
      throw new Error('timeGrain requires a group_by dimension mapped to the model time_column.');
    }
  }

  const selectAggs = metrics.map((m, index) => {
    const aggExpr = renderAggregation(m);
    return `${aggExpr} AS ${metricValueAlias(index, metrics.length)}`;
  });
  const aliases = metrics.map((_, index) => metricValueAlias(index, metrics.length));
  const selectList = [...selectCols, ...selectAggs].join(', ');

  const whereClauses: string[] = [];
  for (const m of metrics) {
    const fixedWhere = validateAndRenderFilters(m.fixedFilters ?? [], model, params);
    if (fixedWhere) whereClauses.push(fixedWhere);
  }
  const reqWhere = validateAndRenderFilters(filters ?? [], model, params);
  if (reqWhere) whereClauses.push(reqWhere);

  // A plain table reference goes straight into FROM as the source; a
  // SELECT/WITH expression must be wrapped in parentheses to be a valid
  // derived table. ClickHouse rejects `FROM (plain_table)` — it only accepts a
  // subquery inside the parentheses — so we must not wrap bare table names.
  const fromSource = isPlainTableRef(model.baseTable)
    ? model.baseTable.trim()
    : `(${model.baseTable})`;
  let sql = `SELECT ${selectList} FROM ${fromSource} AS chainlake_model`;
  if (whereClauses.length) sql += ` WHERE ${whereClauses.join(' AND ')}`;
  if (groupCols.length) sql += ` GROUP BY ${groupCols.join(', ')}`;

  if (opts.orderBy !== undefined) {
    if (!Array.isArray(opts.orderBy)) throw new Error('orderBy must be an array.');
    const orderParts: string[] = [];
    for (const item of opts.orderBy) {
      if (!item || typeof item !== 'object') throw new Error('Each orderBy entry must be an object.');
      const direction = (item as { direction?: unknown }).direction;
      if (direction !== 'asc' && direction !== 'desc') {
        throw new Error(`orderBy direction must be "asc" or "desc", got ${JSON.stringify(direction)}.`);
      }
      const field = (item as { field?: unknown }).field;
      if (typeof field !== 'string' || !field) throw new Error('orderBy.field must be a non-empty string.');
      if (groupExprByName.has(field)) {
        orderParts.push(`${groupExprByName.get(field)} ${direction === 'asc' ? 'ASC' : 'DESC'}`);
      } else if (aliases.includes(field)) {
        orderParts.push(`\`${field}\` ${direction === 'asc' ? 'ASC' : 'DESC'}`);
      } else {
        throw new Error(
          `orderBy field "${field}" must be a group-by dimension or a metric alias (${aliases.join(', ')}).`
        );
      }
    }
    if (orderParts.length) sql += ` ORDER BY ${orderParts.join(', ')}`;
  }

  if (opts.limit !== undefined) {
    if (!Number.isInteger(opts.limit) || opts.limit < 1 || opts.limit > MAX_QUERY_SPEC_LIMIT) {
      throw new Error(`limit must be an integer between 1 and ${MAX_QUERY_SPEC_LIMIT}.`);
    }
    sql += ` LIMIT ${opts.limit}`;
  }

  return { sql, params };
}

function parseFiltersJson(value: string): FilterInput[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? (parsed as FilterInput[]) : [];
  } catch {
    return [];
  }
}

/**
 * Env-backed wrapper reused by Chart / Dashboard / Agent (Batches 3-5). Loads the
 * metric + its model, resolves dimensions, and delegates to the pure `buildMetricSql`.
 * Permission gating is the caller's responsibility (the handlers do it via the
 * model's `canView`); this resolves within the actor's org for scoping only.
 */
export async function generateMetricQuery(
  env: Env,
  ctx: Identity,
  metricId: string,
  groupBy: string[],
  filters: FilterInput[],
  // Batch 4 (Dashboard Variables): extra pseudo-dimensions to append to the
  // model (e.g. a date_range variable's time column) so a filter can reference
  // a column that is the model's time_column rather than a declared dimension.
  extraDimensions: MetricDimensionDef[] = [],
  queryOpts: MetricQueryOpts = {}
): Promise<GeneratedMetricQuery> {
  return buildQuerySpec(
    env,
    ctx,
    {
      kind: 'metric',
      metrics: [metricId],
      groupBy,
      filters,
      orderBy: queryOpts.orderBy ?? [],
      ...(queryOpts.timeGrain !== undefined ? { timeGrain: queryOpts.timeGrain } : {}),
      ...(queryOpts.limit !== undefined ? { limit: queryOpts.limit } : {})
    },
    { extraDimensions }
  );
}
/**
 * Build a full QuerySpec (Batch 1 unified spec) into executable SQL.
 * All metrics must belong to the same model; when the spec carries a
 * modelId it is authoritative, otherwise the model is resolved from the
 * metric rows (the legacy single-metric path relies on the latter).
 */
export async function buildQuerySpec(
  env: Env,
  ctx: Identity,
  spec: {
    kind: 'metric';
    modelId?: string;
    metrics: string[];
    groupBy?: string[];
    timeGrain?: MetricQueryOpts['timeGrain'];
    filters?: FilterInput[];
    orderBy?: MetricQueryOpts['orderBy'];
    limit?: number;
  },
  opts: { extraDimensions?: MetricDimensionDef[] } = {}
): Promise<GeneratedMetricQuery> {
  const orgId = ctx.organizationId ?? ctx.orgId;
  if (!Array.isArray(spec.metrics) || spec.metrics.length === 0) {
    throw new Error('QuerySpec needs at least one metric.');
  }
  const metricRows: Array<{
    id: string;
    name: string;
    model_id: string;
    aggregation: Aggregation;
    expression: string | null;
    formula: string | null;
    filters_json: string;
  }> = [];
  for (const metricId of spec.metrics) {
    const row = await env.DB.prepare(
      `SELECT id, name, model_id, aggregation, expression, formula, filters_json
         FROM metrics WHERE id = ? AND org_id = ? LIMIT 1`
    )
      .bind(metricId, orgId)
      .first<{
        id: string;
        name: string;
        model_id: string;
        aggregation: Aggregation;
        expression: string | null;
        formula: string | null;
        filters_json: string;
      }>();
    if (!row) throw new Error(`Metric not found: ${metricId}.`);
    metricRows.push(row);
  }
  const modelId = metricRows[0].model_id;
  if (spec.modelId && spec.modelId !== modelId) {
    throw new Error('All QuerySpec metrics must belong to the spec modelId.');
  }
  for (const row of metricRows) {
    if (row.model_id !== modelId) throw new Error('All QuerySpec metrics must belong to the same model.');
  }

  const model = await env.DB.prepare(
    `SELECT name AS name, base_table AS base_table, time_column AS timeColumn, dimensions_json AS dimensions_json,
            data_connection_id AS dataConnectionId
       FROM semantic_models WHERE id = ? AND org_id = ? LIMIT 1`
  )
    .bind(modelId, orgId)
    .first<{
      name: string;
      base_table: string;
      timeColumn: string | null;
      dimensions_json: string;
      dataConnectionId: string | null;
    }>();
  if (!model) throw new Error('The metric references a model that no longer exists.');

  const modelForMetric: ModelForMetric = {
    baseTable: model.base_table,
    timeColumn: model.timeColumn,
    dimensions: [...parseDimensionsJson(model.dimensions_json), ...(opts.extraDimensions ?? [])]
  };

  // Formula measures (Phase 2a) and any joined field (dotted expression /
  // group-by / filter) cannot be expressed by buildMetricSql's single-model
  // template. Route the WHOLE spec through the SLayer deterministic compiler;
  // simple same-model specs keep the legacy path untouched.
  const usesJoinedFields =
    metricRows.some(
      (row) => typeof row.expression === 'string' && row.expression.includes('.')
    ) ||
    (spec.groupBy ?? []).some((field) => field.includes('.')) ||
    (spec.filters ?? []).some((filter) => filter.dimension.includes('.'));
  if (
    metricRows.some((row) => typeof row.formula === 'string' && row.formula.trim()) ||
    usesJoinedFields
  ) {
    return buildSlayerQuerySpec(env, ctx, modelId, model.dataConnectionId, model.timeColumn, metricRows, spec);
  }
  const metrics: MetricForSql[] = metricRows.map((row) => ({
    aggregation: row.aggregation,
    expression: row.expression,
    fixedFilters: parseFiltersJson(row.filters_json)
  }));
  const built = buildMetricSql(modelForMetric, metrics, spec.groupBy ?? [], spec.filters ?? [], {
    ...(spec.timeGrain !== undefined ? { timeGrain: spec.timeGrain } : {}),
    ...(spec.orderBy !== undefined ? { orderBy: spec.orderBy } : {}),
    ...(spec.limit !== undefined ? { limit: spec.limit } : {})
  });
  return { ...built, dataConnectionId: model.dataConnectionId };
}

/**
 * Dry-run validation for a candidate formula measure (write-time guard).
 * Builds a stateless SLayer document from the model's live bundle plus the
 * candidate measure, then compiles a one-row query (`dry_run` — warehouse
 * SQL never executes). Throws SlayerUpstreamError: 400 for an invalid
 * formula (unknown column, syntax error), 503 when the sidecar is
 * unreachable. Callers map the status to the write response and persist
 * nothing on failure.
 */
export async function validateCandidateFormula(
  env: Env,
  ctx: Identity,
  modelId: string,
  candidate: { name: string; aggregation: string; expression: string | null; formula: string }
): Promise<void> {
  const bundle = await loadSlayerBundle(env, ctx, modelId);
  await ensureSlayerDatasource(
    env,
    bundle.orgId,
    bundle.connectionName,
    bundle.connectionType
  );
  // Allocate a collision-free SLayer measure name the same way the converter
  // does (sanitize + case-insensitive dedupe against the live document).
  const taken = new Set<string>();
  for (const column of bundle.rootDoc.columns) taken.add(column.name.toLowerCase());
  for (const measure of bundle.rootDoc.measures) taken.add(measure.name.toLowerCase());
  let base = sanitizeSlayerSegment(candidate.name.trim());
  if (!/^[A-Za-z_]/.test(base)) base = `_${base}`;
  if (!base) base = '_measure';
  let slayerName = base;
  let suffix = 2;
  while (taken.has(slayerName.toLowerCase())) {
    slayerName = `${base}_${suffix}`;
    suffix += 1;
  }
  const displayName = candidate.name.trim();
  const doc = {
    ...bundle.rootDoc,
    measures: [
      ...bundle.rootDoc.measures,
      {
        name: slayerName,
        formula: candidate.formula.trim(),
        ...(slayerName !== displayName ? { label: displayName } : {})
      }
    ]
  };
  await compileSlayerQuery(env, {
    sourceModelDoc: doc,
    referencedModels: bundle.referencedModels,
    measures: [slayerName],
    dimensions: [],
    limit: 1,
    datasourceName: bundle.datasourceName,
    realOrgId: bundle.orgId
  });
}

/** SLayer-compiled variant of a metric QuerySpec, for formula measures and
 * any query that references a joined field. The full stateless bundle travels
 * with the request (root document + reachable peers), so dotted paths resolve
 * without sidecar storage. Filter/measure names are translated from human
 * display names to SLayer-safe spellings first. */
async function buildSlayerQuerySpec(
  env: Env,
  ctx: Identity,
  modelId: string,
  dataConnectionId: string | null,
  modelTimeColumn: string | null,
  metricRows: Array<{
    id: string;
    name: string;
    aggregation: string;
    expression: string | null;
    formula: string | null;
    filters_json: string;
  }>,
  spec: {
    groupBy?: string[];
    filters?: FilterInput[];
    orderBy?: MetricQueryOpts['orderBy'];
    limit?: number;
    timeGrain?: MetricQueryOpts['timeGrain'];
  }
): Promise<GeneratedMetricQuery> {
  if (!dataConnectionId) throw new Error('The metric model has no data source configured.');

  const bundle = await loadSlayerBundle(env, ctx, modelId);

  // Metric-level fixed filters: one shared set can be merged into the query;
  // different sets across multiple metrics would silently change each
  // metric's meaning, so fail closed.
  const fixedFilterSets = metricRows
    .map((row) => parseFiltersJson(row.filters_json))
    .filter((filters) => filters.length > 0);
  let metricFixedFilters: FilterInput[] = [];
  if (fixedFilterSets.length > 0) {
    if (metricRows.length > 1) {
      const signatures = new Set(fixedFilterSets.map((filters) => JSON.stringify(filters)));
      if (signatures.size > 1) {
        throw new Error(
          'Metrics with different fixed filters cannot be combined in one SLayer query. Split the query or align the metric filters.'
        );
      }
    }
    metricFixedFilters = fixedFilterSets[0];
  }
  const requestFilters = [...metricFixedFilters, ...(spec.filters ?? [])];
  const groupBy = spec.groupBy ?? [];

  const translated = translateSlayerQueryNames(bundle, {
    measures: metricRows.map((row) => row.name),
    dimensions: [...groupBy, ...requestFilters.map((filter) => filter.dimension)],
    filters: []
  });
  let dimensions = translated.dimensions.slice(0, groupBy.length);
  const filters = requestFilters.map((filter, index) => ({
    ...filter,
    dimension: translated.dimensions[groupBy.length + index]
  }));

  // Time-bucketing for formula/joined queries: SLayer expresses the bucket
  // as a `time_dimensions` entry on the model's declared time column
  // (translated to its SLayer spelling). The plain time-column dimension
  // moves out of `dimensions` so the column is grouped exactly once.
  let timeDimensions: SlayerTimeDimension[] | undefined;
  if (spec.timeGrain !== undefined) {
    if (modelTimeColumn == null) {
      throw new Error('timeGrain requires the model to declare a time_column.');
    }
    const slayerTime = bundle.rootDoc.columns.find((column) => column.sql === modelTimeColumn)?.name;
    if (!slayerTime) {
      throw new Error('timeGrain requires a group_by dimension mapped to the model time_column.');
    }
    for (const dim of dimensions) {
      if (functionalCallName(dim) !== null) {
        throw new Error(
          `timeGrain cannot be combined with an explicit time dimension ("${dim}"): express the bucketing with timeGrain only, or drop timeGrain.`
        );
      }
    }
    if (!dimensions.includes(slayerTime)) {
      throw new Error('timeGrain requires a group_by dimension mapped to the model time_column.');
    }
    dimensions = dimensions.filter((dim) => dim !== slayerTime);
    timeDimensions = [{ dimension: slayerTime, granularity: spec.timeGrain }];
  }

  await ensureSlayerDatasource(
    env,
    bundle.orgId,
    bundle.connectionName,
    bundle.connectionType
  );

  const translatedOrder = (spec.orderBy ?? []).map((entry) => {
    const match = /^metric_value(?:_(\d+))?$/.exec(entry.field);
    if (match !== null) {
      const index = match[1] === undefined ? 0 : Number(match[1]) - 1;
      return {
        column: translated.measures[index] ?? entry.field,
        direction: entry.direction
      };
    }
    const byMeasure = translateSlayerQueryNames(bundle, {
      measures: [entry.field],
      dimensions: [],
      filters: []
    }).measures[0];
    if (byMeasure !== entry.field) return { column: byMeasure, direction: entry.direction };
    const byDimension = translateSlayerQueryNames(bundle, {
      measures: [],
      dimensions: [entry.field],
      filters: []
    }).dimensions[0];
    return { column: byDimension ?? entry.field, direction: entry.direction };
  });

  const compiled = await compileSlayerQuery(env, {
    sourceModelDoc: bundle.rootDoc,
    referencedModels: bundle.referencedModels,
    measures: translated.measures,
    dimensions,
    ...(timeDimensions ? { timeDimensions } : {}),
    filters: filters.map(slayerFilterString),
    ...(spec.limit !== undefined ? { limit: spec.limit } : {}),
    ...(translatedOrder.length > 0 ? { orderBy: translatedOrder } : {}),
    datasourceName: bundle.datasourceName,
    realOrgId: bundle.orgId
  });
  return { sql: compiled.sql, params: [], dataConnectionId };
}

/**
 * The callee of a `name(...)` function-call dimension, lowercased — or null
 * when the dimension is a plain (possibly dotted) column reference. Used to
 * detect an explicit functional time bucket that would conflict with
 * `timeGrain`.
 */
function functionalCallName(value: string): string | null {
  const match = /^\s*([A-Za-z_]\w*)\s*\(.+\)\s*$/.exec(value);
  return match ? match[1].toLowerCase() : null;
}

/** ChainLake FilterInput → SLayer predicate string. Anything without an
 * exact translation throws — a silently dropped filter would change the
 * numbers without any visible signal. */
function slayerFilterString(filter: FilterInput): string {
  const dim = typeof filter.dimension === 'string' && filter.dimension.trim() ? filter.dimension.trim() : null;
  if (!dim) throw new Error('Filter needs a dimension.');
  const lit = (value: unknown): string => {
    if (value === null || value === undefined) throw new Error(`Filter on "${dim}" needs a value (use is_null instead).`);
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    if (typeof value === 'boolean') return value ? 'true' : 'false';
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (/^-?\d+(\.\d+)?$/.test(trimmed)) return trimmed;
      if (/^(true|false)$/i.test(trimmed)) return trimmed.toLowerCase();
      return `'${trimmed.replace(/'/g, "''")}'`;
    }
    throw new Error(`Filter on "${dim}" has an unsupported value.`);
  };
  switch (filter.op) {
    case '=':
      return filter.value === null || filter.value === undefined ? `${dim} is null` : `${dim} == ${lit(filter.value)}`;
    case '!=':
      return filter.value === null || filter.value === undefined ? `${dim} is not null` : `${dim} != ${lit(filter.value)}`;
    case '>':
    case '<':
    case '>=':
    case '<=':
      return `${dim} ${filter.op} ${lit(filter.value)}`;
    case 'in': {
      if (!Array.isArray(filter.value) || filter.value.length === 0) {
        throw new Error(`Filter on "${dim}" needs a non-empty value list.`);
      }
      return `${dim} in (${filter.value.map(lit).join(', ')})`;
    }
    case 'like':
      return `${dim} like ${lit(filter.value)}`;
    case 'not_like':
      return `not (${dim} like ${lit(filter.value)})`;
    case 'is_null':
      return `${dim} is null`;
    case 'is_not_null':
      return `${dim} is not null`;
    default:
      throw new Error(`Filter operator "${(filter as { op?: unknown }).op}" is not supported for formula measures.`);
  }
}

// ---------------------------------------------------------------------------
// Row / response shapes
// ---------------------------------------------------------------------------

export interface MetricRow {
  id: string;
  org_id: string;
  model_id: string;
  name: string;
  aggregation: Aggregation;
  expression: string | null;
  formula: string | null;
  filters_json: string;
  source: string;
  created_by: string;
  created_at: string;
  updated_at: string;
}

/**
 * Provenance of a metric row: created by the Agent's `define_metric` tool, or by
 * a user in the Metric management UI. Display / audit metadata only — visibility
 * and mutation still derive from the owning model (see migration 0030).
 */
export type MetricSource = 'ai_agent' | 'manual';

/**
 * Narrow a stored or request-supplied `source` value to the union. Anything that
 * is not the literal 'manual' becomes 'ai_agent', so a caller cannot forge Agent
 * provenance by posting `source: 'ai_agent'` (or any other string), and the
 * Agent tools — which send no `source` at all — keep landing on 'ai_agent'.
 * Mirrors `normalizeSource` in src/api/semantic-models.ts; the two enums are
 * intentionally independent even though they currently share their values.
 */
function normalizeSource(value: unknown): MetricSource {
  return value === 'manual' ? 'manual' : 'ai_agent';
}

interface MetricResponse {
  id: string;
  orgId: string;
  modelId: string;
  name: string;
  aggregation: Aggregation;
  expression: string | null;
  /** SLayer formula (Phase 2a): null = legacy simple metric (aggregation + expression only). */
  formula: string | null;
  filters: FilterInput[];
  source: MetricSource;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

function toClient(row: MetricRow): MetricResponse {
  return {
    id: row.id,
    orgId: row.org_id,
    modelId: row.model_id,
    name: row.name,
    aggregation: row.aggregation,
    expression: row.expression,
    formula: row.formula,
    filters: parseFiltersJson(row.filters_json),
    source: normalizeSource(row.source),
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

// ---------------------------------------------------------------------------
// Dependent-checker registration (Batch 1 extension point)
// ---------------------------------------------------------------------------

/**
 * Register a checker that reports how many metrics reference a given model. This
 * is what makes "a model referenced by a metric cannot be deleted" actually fire:
 * Batch 1 built the `registerSemanticModelDependentChecker` hook but nothing had
 * been attached yet. Called once at module load (see index.ts). Re-callable after
 * a test reset (it pushes a fresh checker; the test harness clears the registry
 * between cases so there is no double-count).
 */
export function ensureMetricModelDependencyRegistered(): void {
  registerSemanticModelDependentChecker(async (env, modelId) => {
    const row = await env.DB.prepare('SELECT COUNT(*) AS c FROM metrics WHERE model_id = ?')
      .bind(modelId)
      .first<{ c: number }>();
    return { resourceType: 'metric', count: row?.c ?? 0 };
  });
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

const AGGREGATION_VALUES: Aggregation[] = ['sum', 'count', 'avg', 'min', 'max', 'count_distinct'];

function validateAggregation(value: unknown): string | null {
  if (typeof value !== 'string' || !AGGREGATION_VALUES.includes(value as Aggregation)) {
    return `aggregation must be one of ${AGGREGATION_VALUES.join(', ')}.`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Routing entry points
// ---------------------------------------------------------------------------

export async function handleMetrics(
  env: Env,
  ctx: Identity,
  request: Request,
  url: URL
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  if (request.method === 'GET') return listMetrics(env, ctx, url);
  if (request.method === 'POST') return createMetric(env, ctx, request);
  return failure('Method not allowed', 405);
}

export async function handleMetric(
  env: Env,
  ctx: Identity,
  id: string,
  request: Request
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  const loaded = await loadVisibleMetric(env, ctx, id);
  if (loaded instanceof Response) return loaded;
  const { row } = loaded;

  if (request.method === 'GET') {
    return json({ success: true, data: toClient(row) });
  }

  if (request.method === 'PATCH') {
    const modelLoaded = await loadVisibleModel(env, ctx, row.model_id);
    const modelRp = modelLoaded instanceof Response ? null : modelLoaded.rp;
    if (!modelRp || !(await canMutateModel(env, ctx, modelRp))) {
      return failure('Only the model owner or an org admin can modify this metric.', 403);
    }
    return updateMetric(env, ctx, row, request);
  }

  if (request.method === 'DELETE') {
    const modelLoaded = await loadVisibleModel(env, ctx, row.model_id);
    const modelRp = modelLoaded instanceof Response ? null : modelLoaded.rp;
    if (!modelRp || !(await canMutateModel(env, ctx, modelRp))) {
      return failure('Only the model owner or an org admin can delete this metric.', 403);
    }
    await env.DB.prepare('DELETE FROM metrics WHERE id = ? AND org_id = ?').bind(row.id, row.org_id).run();
    return json({ success: true });
  }

  return failure('Method not allowed', 405);
}

export async function handleMetricQuery(
  env: Env,
  ctx: Identity,
  id: string,
  request: Request
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  const loaded = await loadVisibleMetric(env, ctx, id);
  if (loaded instanceof Response) return loaded;
  const { row } = loaded;

  let body: { groupBy?: unknown; filters?: unknown; maxResultRows?: unknown; timeoutSeconds?: unknown; maxBytes?: unknown };
  try {
    body = (await request.json()) as { groupBy?: unknown; filters?: unknown; maxResultRows?: unknown; timeoutSeconds?: unknown; maxBytes?: unknown };
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }

  const groupBy = Array.isArray(body.groupBy) ? (body.groupBy as string[]) : [];
  const filters = Array.isArray(body.filters) ? (body.filters as FilterInput[]) : [];
  if (groupBy.some((g) => typeof g !== 'string')) return failure('groupBy must be an array of dimension names.', 400);
  if (filters.some((f) => typeof f !== 'object' || f === null || typeof (f as FilterInput).dimension !== 'string')) {
    return failure('Each filter must be an object with a string "dimension".', 400);
  }

  let generated: GeneratedMetricQuery;
  try {
    generated = await generateMetricQuery(env, ctx, id, groupBy, filters);
  } catch (error) {
    return failure(error instanceof Error ? error.message : 'Failed to build metric query.', 400);
  }

  const maxRows = boundedRows(body.maxResultRows, 1000, 1000);
  // Whitelist-generated SQL gets the wider metric budget by default; an
  // explicit body override still wins (see METRIC_QUERY_* in src/sql/policy.ts).
  const timeoutSeconds = typeof body.timeoutSeconds === 'number' ? body.timeoutSeconds : METRIC_QUERY_TIMEOUT_SECONDS;
  const maxBytes = typeof body.maxBytes === 'number' ? body.maxBytes : METRIC_QUERY_MAX_BYTES;
  // Validate the read-only shape up front; defer the ClickHouse SETTINGS
  // governance until the connection dialect is known (PG et al. reject it).
  const baseSql = readOnlySql(generated.sql, maxRows, 'chainlake_metric');

  const queryId = await createQueryAsset(env, ctx, {
    sql: baseSql,
    params: generated.params,
    source: 'metric_query'
  });

  // Execute on the MODEL's own data source (same rationale as
  // runMetricExecution in ./charts.ts): the session default may point at a
  // different engine entirely.
  let conn;
  try {
    conn = generated.dataConnectionId
      ? await getConnectionById(env, ctx, generated.dataConnectionId)
      : await getDefaultConnection(env, ctx);
  } catch (error) {
    await finishQueryAsset(env, queryId, null, Date.now(), error);
    return json({ success: false, data: { queryId, status: 'failed', error: error instanceof Error ? error.message : 'No data source configured.' } }, 200);
  }
  const governedSql = governSql(baseSql, timeoutSeconds, maxBytes, conn.db_type);

  const startedAt = Date.now();
  try {
    const result = await queryConnector(env, conn, governedSql, generated.params);
    await finishQueryAsset(
      env,
      queryId,
      { data: result.data ?? [], meta: result.meta ?? [], rows: result.rows ?? 0 },
      startedAt
    );
    return json({
      success: true,
      data: {
        queryId,
        status: 'success',
        columns: (result.meta ?? []).map((m) => m.name),
        rows: result.data ?? [],
        meta: result.meta ?? []
      }
    });
  } catch (error) {
    await finishQueryAsset(env, queryId, null, startedAt, error);
    const message = error instanceof Error ? error.message : 'Metric query failed.';
    const status = isTimeoutErrorMessage(message) ? 'timeout' : 'failed';
    return json({ success: false, data: { queryId, status, error: message } }, 200);
  }
}

// ---------------------------------------------------------------------------
// Unified QuerySpec execution (Batch 1 Spec v2): POST /api/metric-queries/run
// ---------------------------------------------------------------------------

/**
 * Execute a v2 QuerySpec directly (used by v2 dashboard cards and the chart
 * builder preview). Metric kind only for now: `sql` specs are rejected with
 * a clear message until the builder lands its own governed execution path —
 * converted legacy cards render from their frozen snapshot instead.
 * Permission gating mirrors handleMetricQuery: every referenced metric must
 * be visible to the actor (loadVisibleMetric), and execution runs on the
 * model's own connection.
 */
export async function handleQuerySpecRun(env: Env, ctx: Identity, request: Request): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  let body: { query?: unknown; maxResultRows?: unknown };
  try {
    body = (await request.json()) as { query?: unknown; maxResultRows?: unknown };
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }
  const parsed = QuerySpecSchema.safeParse(body.query);
  if (!parsed.success) return failure(`Invalid QuerySpec: ${parsed.error.message}`, 400);
  const spec = parsed.data;
  if (spec.kind !== 'metric') {
    return failure('Live execution of raw-SQL QuerySpecs is not enabled yet; render from the card snapshot instead.', 400);
  }

  for (const metricId of spec.metrics) {
    const loaded = await loadVisibleMetric(env, ctx, metricId);
    if (loaded instanceof Response) return loaded;
  }

  let generated: GeneratedMetricQuery;
  try {
    generated = await buildQuerySpec(env, ctx, spec, {});
  } catch (error) {
    return failure(error instanceof Error ? error.message : 'Failed to build metric query.', 400);
  }

  const maxRows = boundedRows(body.maxResultRows, 1000, 1000);
  const baseSql = readOnlySql(generated.sql, maxRows, 'chainlake_metric');
  const queryId = await createQueryAsset(env, ctx, {
    sql: baseSql,
    params: generated.params,
    source: 'metric_query'
  });

  let conn;
  try {
    conn = generated.dataConnectionId
      ? await getConnectionById(env, ctx, generated.dataConnectionId)
      : await getDefaultConnection(env, ctx);
  } catch (error) {
    await finishQueryAsset(env, queryId, null, Date.now(), error);
    return json({
      success: false,
      data: { queryId, status: 'failed', error: error instanceof Error ? error.message : 'No data source configured.' }
    }, 200);
  }
  const governedSql = governSql(baseSql, METRIC_QUERY_TIMEOUT_SECONDS, METRIC_QUERY_MAX_BYTES, conn.db_type);

  const startedAt = Date.now();
  try {
    const result = await queryConnector(env, conn, governedSql, generated.params);
    await finishQueryAsset(
      env,
      queryId,
      { data: result.data ?? [], meta: result.meta ?? [], rows: result.rows ?? 0 },
      startedAt
    );
    return json({
      success: true,
      data: {
        queryId,
        status: 'success',
        columns: (result.meta ?? []).map((m) => ({ name: m.name, type: (m as { type?: string }).type ?? 'Unknown' })),
        rows: result.data ?? [],
        sourceSql: governedSql
      }
    });
  } catch (error) {
    await finishQueryAsset(env, queryId, null, startedAt, error);
    const message = error instanceof Error ? error.message : 'Metric query failed.';
    const status = isTimeoutErrorMessage(message) ? 'timeout' : 'failed';
    return json({ success: false, data: { queryId, status, error: message } }, 200);
  }
}

// ---------------------------------------------------------------------------
// List
// ---------------------------------------------------------------------------

const METRIC_SELECT = `SELECT id, org_id AS org_id, model_id AS model_id,
       name, aggregation, expression, formula, filters_json AS filters_json, source,
       created_by AS created_by, created_at AS created_at, updated_at AS updated_at
  FROM metrics`;

/** Visible metric rows (model-permission-filtered, no envelope). Shared with
 *  the unified catalog search so both surfaces apply the same
 *  model-derived visibility rule. */
export async function listVisibleMetricRows(env: Env, ctx: Identity): Promise<MetricRow[]> {
  const orgId = ctx.organizationId ?? ctx.orgId;
  const rows = await env.DB.prepare(
    `${METRIC_SELECT} WHERE org_id = ? ORDER BY updated_at DESC`
  ).bind(orgId).all<MetricRow>();
  const modelIds = [...new Set(rows.results.map((r) => r.model_id))];
  const modelRps = await visibleModelRps(env, ctx, modelIds);
  return rows.results.filter((row) => modelRps.has(row.model_id));
}

async function listMetrics(env: Env, ctx: Identity, url: URL): Promise<Response> {
  const orgId = ctx.organizationId ?? ctx.orgId;
  const modelId = url.searchParams.get('modelId');

  let sql = `${METRIC_SELECT} WHERE org_id = ?`;
  const params: (string | null)[] = [orgId];
  if (modelId) {
    sql += ' AND model_id = ?';
    params.push(modelId);
  }
  sql += ' ORDER BY updated_at DESC';

  const rows = await env.DB.prepare(sql).bind(...params).all<MetricRow>();

  // Visibility is derived from each metric's model. Batch-resolve the model
  // permission rows once and keep only metrics whose model the actor can view.
  const modelIds = [...new Set(rows.results.map((r) => r.model_id))];
  const modelRps = await visibleModelRps(env, ctx, modelIds);
  const visible = rows.results.filter((row) => modelRps.has(row.model_id));

  return json({ success: true, data: visible.map((row) => toClient(row)) });
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

interface CreateMetricBody {
  name?: string;
  modelId?: string;
  aggregation?: Aggregation;
  expression?: string;
  /** SLayer formula (Phase 2a): stored verbatim, validated at compile time. */
  formula?: string;
  filters?: unknown;
  source?: string;
}

async function createMetric(env: Env, ctx: Identity, request: Request): Promise<Response> {
  let body: CreateMetricBody;
  try {
    body = (await request.json()) as CreateMetricBody;
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }

  const name = body.name?.trim();
  const modelId = body.modelId?.trim();
  if (!name) return failure('name is required.', 400);
  if (!modelId) return failure('modelId is required.', 400);

  const aggError = validateAggregation(body.aggregation);
  if (aggError) return failure(aggError, 400);
  const aggregation = body.aggregation as Aggregation;

  const expression = typeof body.expression === 'string' ? body.expression.trim() : '';
  if (AGGREGATIONS_REQUIRING_EXPRESSION.has(aggregation) && !expression) {
    return failure(`${aggregation} requires an expression referencing a model column.`, 400);
  }
  const formula = typeof body.formula === 'string' && body.formula.trim() ? body.formula.trim() : null;
  if (formula && formula.length > 2000) {
    return failure('formula must be at most 2000 characters.', 400);
  }

  // The metric lives on a model the actor can see; its project follows the model.
  const modelLoaded = await loadVisibleModel(env, ctx, modelId);
  if (modelLoaded instanceof Response) return modelLoaded; // 404/403
  const { row: modelRow } = modelLoaded;

  const filters = parseFiltersJson(JSON.stringify(body.filters ?? []));
  const modelForMetric: ModelForMetric = {
    baseTable: modelRow.base_table,
    dimensions: parseDimensionsJson(modelRow.dimensions_json)
  };
  // Validate filters reference declared dimensions (throws -> 400).
  try {
    validateAndRenderFilters(filters, modelForMetric, []);
  } catch (error) {
    return failure(error instanceof Error ? error.message : 'Invalid filters.', 400);
  }

  // A non-empty formula is validated against the SLayer compiler (dry_run —
  // warehouse SQL never executes) before anything is persisted. Simple
  // (non-formula) metrics skip this entirely, so they keep working while
  // SLayer is unreachable; a formula write while SLayer is down is a 503
  // with no row created.
  if (formula) {
    try {
      await validateCandidateFormula(
        env,
        ctx,
        modelId,
        { name, aggregation, expression: expression || null, formula }
      );
    } catch (error) {
      if (error instanceof SlayerUpstreamError) return failure(error.message, error.status);
      return failure(error instanceof Error ? error.message : 'Formula validation failed.', 400);
    }
  }

  const orgId = ctx.organizationId ?? ctx.orgId;
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  const filtersJson = JSON.stringify(filters);
  const source = normalizeSource(body.source);

  await env.DB.prepare(
    `INSERT INTO metrics (id, org_id, model_id, name, aggregation, expression, formula, filters_json, source, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(id, orgId, modelId, name, aggregation, expression || null, formula, filtersJson, source, ctx.sub, now, now)
    .run();

  const row = await env.DB.prepare(`${METRIC_SELECT} WHERE id = ? AND org_id = ? LIMIT 1`).bind(id, orgId).first<MetricRow>();
  if (!row) return failure('Failed to persist metric.', 500);

  return json({ success: true, data: toClient(row) }, 201);
}

// ---------------------------------------------------------------------------
// Load + visibility (derived from the metric's model)
// ---------------------------------------------------------------------------

// Exported so the Chart layer (Batch 3) can gate a metric-backed chart on the
// metric's model visibility before generating/executing its query — the same
// gate the Metric handlers use.
export async function loadVisibleMetric(
  env: Env,
  ctx: Identity,
  id: string
): Promise<{ row: MetricRow } | Response> {
  const orgId = ctx.organizationId ?? ctx.orgId;
  const row = await env.DB.prepare(`${METRIC_SELECT} WHERE id = ? AND org_id = ? LIMIT 1`)
    .bind(id, orgId)
    .first<MetricRow>();
  if (!row) return failure('Metric not found.', 404);
  // Gate on the model's visibility: if the actor cannot see the model, the
  // metric is invisible too.
  const modelLoaded = await loadVisibleModel(env, ctx, row.model_id);
  if (modelLoaded instanceof Response) return failure('Metric not found.', 404);
  return { row };
}

// Batch-resolve which of the given model ids the actor can view.
async function visibleModelRps(env: Env, ctx: Identity, modelIds: string[]): Promise<Map<string, ResourcePermission>> {
  const orgId = ctx.organizationId ?? ctx.orgId;
  const map = new Map<string, ResourcePermission>();
  if (modelIds.length === 0) return map;
  const placeholders = modelIds.map(() => '?').join(',');
  const rpRows = await env.DB.prepare(
    `SELECT id, resource_type AS resourceType, resource_id AS resourceId, org_id AS orgId,
            owner_user_id AS ownerUserId, scope,
            shared_with_users AS sharedWithUsers,
            promoted_by AS promotedBy, promoted_at AS promotedAt, created_at AS createdAt, updated_at AS updatedAt
       FROM resource_permissions
      WHERE resource_type = 'semantic_model' AND resource_id IN (${placeholders})`
  )
    .bind(...modelIds)
    .all<{
      id: string; resourceType: 'semantic_model'; resourceId: string; orgId: string;
      ownerUserId: string; scope: string;
      sharedWithUsers: string;
      promotedBy: string | null; promotedAt: string | null; createdAt: string; updatedAt: string;
    }>();
  // Same real-org resolution as the semantic-models paths: browser
  // identities carry `user:<sub>` in ctx.orgId (see canMutateResource).
  const view = {
    identity: { sub: ctx.sub, orgId: ctx.organizationId ?? ctx.orgId, organizationRole: ctx.organizationRole, platformRole: ctx.platformRole }
  };
  for (const rp of rpRows.results) {
    const permission: ResourcePermission = {
      id: rp.id, resourceType: rp.resourceType, resourceId: rp.resourceId, orgId: rp.orgId,
      ownerUserId: rp.ownerUserId, scope: rp.scope as ResourcePermission['scope'],
      sharedWithUsers: rp.sharedWithUsers ? JSON.parse(rp.sharedWithUsers) : [],
      promotedBy: rp.promotedBy, promotedAt: rp.promotedAt, createdAt: rp.createdAt, updatedAt: rp.updatedAt
    };
    if (canView(view, permission)) map.set(rp.resourceId, permission);
  }
  return map;
}

// ---------------------------------------------------------------------------
// Update
// ---------------------------------------------------------------------------

interface UpdateMetricBody {
  name?: string;
  aggregation?: Aggregation;
  expression?: string;
  formula?: string | null;
  filters?: unknown;
}

async function updateMetric(env: Env, ctx: Identity, row: MetricRow, request: Request): Promise<Response> {
  let body: UpdateMetricBody;
  try {
    body = (await request.json()) as UpdateMetricBody;
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }

  const orgId = ctx.organizationId ?? ctx.orgId;
  const updatedAt = new Date().toISOString();
  const sets: string[] = ['updated_at = ?'];
  const params: (string | number | null)[] = [updatedAt];

  if (body.name !== undefined) {
    const name = body.name.trim();
    if (!name) return failure('name cannot be empty.', 400);
    sets.push('name = ?');
    params.push(name);
  }

  if (body.aggregation !== undefined) {
    const aggError = validateAggregation(body.aggregation);
    if (aggError) return failure(aggError, 400);
    sets.push('aggregation = ?');
    params.push(body.aggregation);
  }

  if (body.expression !== undefined) {
    const expression = body.expression.trim();
    sets.push('expression = ?');
    params.push(expression || null);
  }

  if (body.formula !== undefined) {
    const formula = typeof body.formula === 'string' && body.formula.trim() ? body.formula.trim() : null;
    if (formula && formula.length > 2000) {
      return failure('formula must be at most 2000 characters.', 400);
    }
    // A newly written non-empty formula is dry-run validated before the row
    // is touched: an invalid formula leaves the stored row unchanged.
    if (formula) {
      const effectiveName = body.name !== undefined ? body.name.trim() : row.name;
      const effectiveAggregation = (body.aggregation ?? row.aggregation) as string;
      const effectiveExpression =
        body.expression !== undefined
          ? body.expression.trim() || null
          : row.expression;
      try {
        await validateCandidateFormula(
          env,
          ctx,
          row.model_id,
          {
            name: effectiveName,
            aggregation: effectiveAggregation,
            expression: effectiveExpression,
            formula
          }
        );
      } catch (error) {
        if (error instanceof SlayerUpstreamError) return failure(error.message, error.status);
        return failure(error instanceof Error ? error.message : 'Formula validation failed.', 400);
      }
    }
    sets.push('formula = ?');
    params.push(formula);
  }

  if (body.filters !== undefined) {
    const filters = parseFiltersJson(JSON.stringify(body.filters ?? []));
    const modelRow = await env.DB.prepare('SELECT dimensions_json AS d FROM semantic_models WHERE id = ? AND org_id = ? LIMIT 1')
      .bind(row.model_id, orgId)
      .first<{ d: string }>();
    const modelForMetric: ModelForMetric = { baseTable: '', dimensions: parseDimensionsJson(modelRow?.d ?? '[]') };
    try {
      validateAndRenderFilters(filters, modelForMetric, []);
    } catch (error) {
      return failure(error instanceof Error ? error.message : 'Invalid filters.', 400);
    }
    sets.push('filters_json = ?');
    params.push(JSON.stringify(filters));
  }

  params.push(row.id, orgId);
  await env.DB.prepare(`UPDATE metrics SET ${sets.join(', ')} WHERE id = ? AND org_id = ?`).bind(...params).run();

  const updatedRow = await env.DB.prepare(`${METRIC_SELECT} WHERE id = ? AND org_id = ? LIMIT 1`).bind(row.id, orgId).first<MetricRow>();
  if (!updatedRow) return failure('Metric not found.', 404);

  return json({ success: true, data: toClient(updatedRow) });
}
