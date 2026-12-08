// SLayer BFF (Phase 2b): the gateway is the only caller of the sidecar.
//
// The SLayer REST API has no auth of its own, so every route here does the
// Zitadel/MFA gating first, enforces the D0-2 org-prefix naming rule, and
// only then forwards compiler calls (dry_run / save-for-validation) to
// `http://slayer.<ns>.svc.cluster.local:5143`. The sidecar never sees
// credentials: datasource stubs carry `{name, type}` only (compiler mode),
// and query execution always goes through the existing governed connector
// path on the model's own connection — never through SLayer.
//
// Pinned against SLayer v1.5.0 (`POST /query{dry_run}`, `PUT/POST /models`,
// `GET /datasources/{name}`). The converter (`./slayer-convert`) owns the
// ChainLake → SlayerModel document shape; this module owns transport,
// permission checks, and execution.

import { failure, json } from '../lib/http';
import { requireMfaComplianceForActiveOrg } from '../auth/mfa-enforcement';
import { canView, getResourcePermission } from '../permissions';
import { createQueryAsset, finishQueryAsset, isTimeoutErrorMessage } from '../assets';
import {
  governSql,
  METRIC_QUERY_MAX_BYTES,
  METRIC_QUERY_TIMEOUT_SECONDS,
  readOnlySql
} from '../sql/policy';
import {
  getConnectionById,
  listVisibleDataConnections,
  queryConnector
} from '../connectors/connector';
import { listVisibleModelRows, loadVisibleModel, parseDimensionsJson } from './semantic-models';
import {
  buildSlayerNameMaps,
  metricToMeasureFormula,
  slayerDatasourceName,
  slayerDatasourceType,
  slayerModelName,
  SLAYER_NAME_RE,
  slayerRealOrgId,
  toSlayerDatasourceStub,
  toSlayerModel,
  type ChainLakeMetricShape,
  type ChainLakeRelationshipShape,
  type SlayerModelJson,
  type SlayerNameMaps
} from '../agents/slayer-convert';
import type { Env, Identity } from '../types';
import type { ResourcePermission } from '../permissions/types';

export const SLAYER_DEFAULT_ORIGIN = 'http://slayer:5143';
const SLAYER_FETCH_TIMEOUT_MS = 30000;

export function slayerOrigin(env: Env): string {
  const origin = (env.SLAYER_ORIGIN ?? '').trim();
  return origin || SLAYER_DEFAULT_ORIGIN;
}

export class SlayerUpstreamError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'SlayerUpstreamError';
    this.status = status;
  }
}

/** POST/PUT/GET against the sidecar with a hard timeout. Never throws raw fetch errors. */
async function slayerFetch(
  env: Env,
  path: string,
  init: { method?: string; body?: unknown } = {}
): Promise<{ status: number; data: unknown }> {
  let response: Response;
  try {
    response = await fetch(`${slayerOrigin(env)}${path}`, {
      method: init.method ?? 'GET',
      headers: { 'Content-Type': 'application/json' },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(SLAYER_FETCH_TIMEOUT_MS)
    });
  } catch (error) {
    throw new SlayerUpstreamError(
      503,
      error instanceof Error && error.name === 'TimeoutError'
        ? 'SLayer sidecar timed out.'
        : 'SLayer sidecar is unreachable.'
    );
  }
  let data: unknown = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  return { status: response.status, data };
}

function slayerDetail(data: unknown, fallback: string): string {
  if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
    const detail = (data as Record<string, unknown>).detail;
    if (typeof detail === 'string' && detail.trim()) return detail.trim().slice(0, 500);
  }
  return fallback;
}

export interface SlayerDatasourceRef {
  name: string;
  type: string;
}

/**
 * Time-bucketing granularities the gateway accepts for SLayer
 * `time_dimensions`. This is the day|week|month|quarter|year subset of
 * SLayer's TimeGranularity — always valid downstream — so the gateway and
 * the sidecar can never disagree on a grain. Shared by the metric
 * `timeGrain` path, `/api/slayer/query`, and the `slayer_query` agent tool.
 */
export const SLAYER_TIME_GRAIN_VALUES = ['day', 'week', 'month', 'quarter', 'year'] as const;
export type SlayerTimeGrain = (typeof SLAYER_TIME_GRAIN_VALUES)[number];

export function isSlayerTimeGrain(value: unknown): value is SlayerTimeGrain {
  return typeof value === 'string' && (SLAYER_TIME_GRAIN_VALUES as readonly string[]).includes(value);
}

/** One SLayer `time_dimensions` dict entry (translated SLayer spellings). */
export interface SlayerTimeDimension {
  dimension: string;
  granularity: string;
}

/**
 * Ensure the compiler stub datasource exists (credentials-free by design:
 * only the dialect `type` travels). Throws 400 for unmapped engines —
 * compiling under SLayer's silent Postgres fallback would produce SQL for
 * the wrong dialect, so the failure must be loud and pre-compile.
 */
export async function ensureSlayerDatasource(
  env: Env,
  realOrgId: string,
  connectionAlias: string,
  dbType: string
): Promise<SlayerDatasourceRef> {
  const dsType = slayerDatasourceType(dbType);
  if (!dsType) {
    throw new SlayerUpstreamError(
      400,
      `Data source type "${dbType}" has no SLayer dialect mapping; refusing to compile.`
    );
  }
  const name = slayerDatasourceName(realOrgId, connectionAlias);
  if (!SLAYER_NAME_RE.test(name)) {
    throw new SlayerUpstreamError(400, `Datasource name "${name}" violates the SLayer naming rule.`);
  }
  const existing = await slayerFetch(env, `/datasources/${encodeURIComponent(name)}`);
  if (existing.status === 200) return toSlayerDatasourceStub(name, dsType);
  if (existing.status !== 404) {
    throw new SlayerUpstreamError(
      existing.status,
      slayerDetail(existing.data, 'SLayer datasource lookup failed.')
    );
  }
  const created = await slayerFetch(env, '/datasources', {
    method: 'POST',
    body: toSlayerDatasourceStub(name, dsType)
  });
  if (created.status !== 200 && created.status !== 201) {
    throw new SlayerUpstreamError(
      created.status,
      slayerDetail(created.data, 'SLayer datasource registration failed.')
    );
  }
  return toSlayerDatasourceStub(name, dsType);
}

export interface SlayerCompileInput {
  model?: {
    id?: string;
    name: string;
    baseTable: string;
    primaryKey?: string | null;
    timeColumn?: string | null;
    dimensions: Array<{ name: string; column: string; type?: string | null; description?: string | null }>;
  };
  metrics?: ChainLakeMetricShape[];
  relationships?: ChainLakeRelationshipShape[];
  /** Pre-built root document (bundle compile); wins over model/metrics. */
  sourceModelDoc?: SlayerModelJson;
  /** Stateless peers for the root document's joins. */
  referencedModels?: SlayerModelJson[];
  measures: Array<string | { formula?: string; name?: string }>;
  dimensions: string[];
  /**
   * Optional time bucketing, sent as SLayer `time_dimensions` dict entries.
   * Each entry must name the SLayer spelling of the model's declared time
   * column with a supported granularity (see SLAYER_TIME_GRAIN_VALUES).
   */
  timeDimensions?: SlayerTimeDimension[];
  filters?: string[];
  limit?: number;
  orderBy?: Array<{ column: string; direction: 'asc' | 'desc' }>;
  datasourceName: string;
  realOrgId: string;
}

export interface SlayerCompileResult {
  sql: string;
  columns: string[];
  slayerModel: string;
}

/**
 * Compile a semantic query to SQL via the sidecar (dry_run — nothing
 * executes). The model document travels inline (`source_model`), so
 * compilation is stateless: no per-request model upserts, no name-lookup
 * ambiguity. Formula syntax errors surface as 400 here, fail-fast.
 */
export async function compileSlayerQuery(
  env: Env,
  input: SlayerCompileInput
): Promise<SlayerCompileResult> {
  const doc: SlayerModelJson | undefined =
    input.sourceModelDoc ??
    (input.model
      ? toSlayerModel(input.model, input.metrics ?? [], {
          orgId: input.realOrgId,
          datasourceName: input.datasourceName,
          relationships: input.relationships
        })
      : undefined);
  if (!doc) throw new SlayerUpstreamError(400, 'A model or sourceModelDoc is required.');
  if (!SLAYER_NAME_RE.test(doc.name) || !SLAYER_NAME_RE.test(input.datasourceName)) {
    throw new SlayerUpstreamError(400, 'SLayer name violates the D0-2 naming rule.');
  }
  const limit = Math.min(10000, Math.max(1, Math.floor(input.limit ?? 100)));
  const res = await slayerFetch(env, '/query', {
    method: 'POST',
    body: {
      source_model: doc,
      ...(input.referencedModels && input.referencedModels.length
        ? { referenced_models: input.referencedModels }
        : {}),
      measures: input.measures,
      dimensions: input.dimensions,
      ...(input.timeDimensions && input.timeDimensions.length ? { time_dimensions: input.timeDimensions } : {}),
      ...(input.filters && input.filters.length ? { filters: input.filters } : {}),
      limit,
      ...(input.orderBy && input.orderBy.length ? { order: input.orderBy } : {}),
      dry_run: true
    }
  });
  if (res.status !== 200) {
    throw new SlayerUpstreamError(res.status, slayerDetail(res.data, 'SLayer compilation failed.'));
  }
  const data = (res.data ?? {}) as { sql?: unknown; columns?: unknown };
  if (typeof data.sql !== 'string' || !data.sql.trim()) {
    throw new SlayerUpstreamError(502, 'SLayer returned no SQL.');
  }
  return {
    sql: data.sql,
    columns: Array.isArray(data.columns) ? data.columns.filter((c): c is string => typeof c === 'string') : [],
    slayerModel: doc.name
  };
}

export interface SlayerValidateResult {
  ok: boolean;
  issues: string[];
}

/**
 * Syntax-validate a converted model document against the sidecar save path
 * (formula parsing is fail-fast there, no DB connection needed). Persists
 * the document as a side effect — harmless, since the content is derived
 * verbatim from the ChainLake source of truth.
 */
export async function validateSlayerModel(
  env: Env,
  datasourceName: string,
  doc: SlayerModelJson
): Promise<SlayerValidateResult> {
  if (!SLAYER_NAME_RE.test(doc.name)) {
    return { ok: false, issues: [`Model name "${doc.name}" violates the D0-2 naming rule.`] };
  }
  const saved = await slayerFetch(env, `/models/${encodeURIComponent(doc.name)}`, {
    method: 'PUT',
    body: doc
  });
  if (saved.status === 404) {
    const created = await slayerFetch(env, '/models', { method: 'POST', body: doc });
    if (created.status !== 200 && created.status !== 201) {
      return { ok: false, issues: [slayerDetail(created.data, 'SLayer model validation failed.')] };
    }
    return { ok: true, issues: [] };
  }
  if (saved.status !== 200) {
    return { ok: false, issues: [slayerDetail(saved.data, 'SLayer model validation failed.')] };
  }
  void datasourceName;
  return { ok: true, issues: [] };
}

interface SlayerModelListItem {
  id: string;
  name: string;
  slayerName: string;
  baseTable: string;
  /** Org-prefixed SLayer datasource name (canonical id segment). */
  datasourceName: string;
  dimensions: Array<{
    name: string;
    slayerName: string;
    column: string;
    type?: string | null;
  }>;
  measures: Array<{
    name: string;
    slayerName: string;
    formula: string;
    kind: 'simple' | 'formula';
  }>;
}

async function listVisibleSlayerModels(
  env: Env,
  ctx: Identity
): Promise<{ orgId: string; items: SlayerModelListItem[] }> {
  const orgId = slayerRealOrgId(ctx.organizationId, ctx.orgId);
  const connections = await listVisibleDataConnections(env, ctx);
  const connById = new Map(connections.visible.map((c) => [c.id, c]));
  const rows = await env.DB.prepare(
    `SELECT id, name, base_table, primary_key, time_column, dimensions_json, created_by, data_connection_id
       FROM semantic_models WHERE org_id = ? ORDER BY updated_at DESC`
  )
    .bind(orgId)
    .all<{
      id: string;
      name: string;
      base_table: string;
      primary_key: string | null;
      time_column: string | null;
      dimensions_json: string;
      created_by: string;
      data_connection_id: string;
    }>();
  const items: SlayerModelListItem[] = [];
  for (const row of rows.results) {
    const rp = await getResourcePermission(env, 'semantic_model', row.id);
    // Missing permission row = legacy owner-only fallback (same rule as
    // loadVisibleModel): only the creator can see it.
    const effective: ResourcePermission = rp ?? {
      id: '',
      resourceType: 'semantic_model',
      resourceId: row.id,
      orgId,
      ownerUserId: row.created_by,
      scope: 'personal',
      sharedWithUsers: [],
      promotedBy: null,
      promotedAt: null,
      createdAt: '',
      updatedAt: ''
    };
    if (
      !canView(
        {
          identity: {
            sub: ctx.sub,
            orgId: ctx.organizationId ?? ctx.orgId,
            organizationRole: ctx.organizationRole,
            platformRole: ctx.platformRole
          }
        },
        effective
      )
    ) {
      continue;
    }
    const metrics = await env.DB.prepare(
      `SELECT name, aggregation, expression, formula FROM metrics
        WHERE model_id = ? AND org_id = ? ORDER BY updated_at DESC`
    )
      .bind(row.id, orgId)
      .all<{ name: string; aggregation: string; expression: string | null; formula: string | null }>();
    const dimensions = parseDimensionsJson(row.dimensions_json);
    const conn = connById.get(row.data_connection_id) ?? null;
    const nameMaps = buildSlayerNameMaps(
      {
        name: row.name,
        baseTable: row.base_table,
        dimensions
      },
      metrics.results
    );
    items.push({
      id: row.id,
      name: row.name,
      slayerName: slayerModelName(orgId, row.name),
      baseTable: row.base_table,
      datasourceName: slayerDatasourceName(orgId, conn?.name ?? row.data_connection_id),
      dimensions: dimensions.map((d) => ({
        name: d.name,
        slayerName: nameMaps.columns.get(d.name) ?? d.name,
        column: d.column,
        type: d.type ?? null
      })),
      measures: metrics.results.map((m) => ({
        name: m.name,
        slayerName: nameMaps.measures.get(m.name) ?? m.name,
        formula: metricToMeasureFormula(m),
        kind: typeof m.formula === 'string' && m.formula.trim() ? ('formula' as const) : ('simple' as const)
      }))
    });
  }
  return { orgId, items };
}

/** GET /api/slayer/models — visible models with measures (D0-1 kinds). */
export async function handleSlayerModels(
  env: Env,
  ctx: Identity,
  request: Request
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;
  if (request.method !== 'GET') return failure('Method not allowed', 405);
  const { items } = await listVisibleSlayerModels(env, ctx);
  return json({ success: true, data: items });
}

/**
 * Translate human display names (and display dotted paths) into the exact
 * SLayer spellings: root columns/measures use their sanitized `Column.name` /
 * `ModelMeasure.name`, joined fields use the org-prefixed document name (or
 * the edge name when parallel edges make a bare model name ambiguous).
 */
export function translateSlayerQueryNames(
  bundle: SlayerBundle,
  input: { measures: string[]; dimensions: string[]; filters: string[] }
): { measures: string[]; dimensions: string[]; filters: string[] } {
  const joined = buildJoinedFields(bundle);
  const rootMeasures = new Map<string, string>();
  const rootColumns = new Map<string, string>();
  for (const measure of bundle.rootDoc.measures) {
    rootMeasures.set(measure.label ?? measure.name, measure.name);
    rootMeasures.set(measure.name, measure.name);
  }
  for (const column of bundle.rootDoc.columns) {
    rootColumns.set(column.label ?? column.name, column.name);
    rootColumns.set(column.name, column.name);
  }
  const joinedMeasures = new Map<string, string>();
  const joinedDimensions = new Map<string, string>();
  const filterReplacements = new Map<string, string>();
  for (const field of joined) {
    if (field.kind === 'measure') {
      joinedMeasures.set(field.label, field.path);
      joinedMeasures.set(field.path, field.path);
    } else {
      joinedDimensions.set(field.label, field.path);
      joinedDimensions.set(field.path, field.path);
      filterReplacements.set(field.label, field.path);
    }
  }
  for (const [display, slayer] of rootColumns) {
    filterReplacements.set(display, slayer);
  }
  const replacements = [...filterReplacements.entries()].sort(
    (a, b) => b[0].length - a[0].length
  );
  const escape = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const translateFilter = (filter: string): string => {
    let out = filter;
    for (const [from, to] of replacements) {
      if (!from || from === to) continue;
      const pattern = new RegExp(
        `(?<![A-Za-z0-9_])${escape(from)}(?![A-Za-z0-9_])`,
        'g'
      );
      out = out.replace(pattern, to);
    }
    return out;
  };
  return {
    measures: input.measures.map(
      (name) => rootMeasures.get(name) ?? joinedMeasures.get(name) ?? name
    ),
    dimensions: input.dimensions.map(
      (name) => rootColumns.get(name) ?? joinedDimensions.get(name) ?? name
    ),
    filters: input.filters.map(translateFilter)
  };
}

/**
 * Validate caller-supplied time dimensions for `/api/slayer/query` against
 * the model's declared time column. Accepts ONLY the time column (no
 * arbitrary SQL expressions as dimension names) with a supported
 * granularity, and returns the entries translated to SLayer spellings.
 * Returns undefined when the caller sent no time dimensions. Throws
 * SlayerUpstreamError(400) on anything else — always before any sidecar
 * call, so undeclared columns and bad grains never reach execution.
 */
export function resolveSlayerTimeDimensions(
  bundle: SlayerBundle,
  modelRow: { time_column: string | null; dimensions_json: string },
  raw: unknown
): SlayerTimeDimension[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new SlayerUpstreamError(400, 'timeDimensions must be an array of { dimension, granularity }.');
  }
  if (raw.length === 0) return undefined;
  const timeColumn = modelRow.time_column;
  if (timeColumn == null || !timeColumn.trim()) {
    throw new SlayerUpstreamError(400, 'timeDimensions requires the model to declare a time_column.');
  }
  const declared = new Set(
    translateSlayerQueryNames(bundle, {
      measures: [],
      dimensions: parseDimensionsJson(modelRow.dimensions_json)
        .filter((dim) => dim.column === timeColumn)
        .map((dim) => dim.name),
      filters: []
    }).dimensions
  );
  if (declared.size === 0) {
    throw new SlayerUpstreamError(400, 'timeDimensions requires a dimension mapped to the model time_column.');
  }
  const seen = new Map<string, string>();
  return raw.map((entry) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new SlayerUpstreamError(400, 'Each timeDimensions entry must be an object with "dimension" and "granularity".');
    }
    const record = entry as Record<string, unknown>;
    if (typeof record.dimension !== 'string' || !record.dimension.trim()) {
      throw new SlayerUpstreamError(400, 'Each timeDimensions entry needs a non-empty "dimension".');
    }
    if (!isSlayerTimeGrain(record.granularity)) {
      const got = typeof record.granularity === 'string' ? `"${record.granularity}"` : 'a non-string value';
      throw new SlayerUpstreamError(
        400,
        `Unsupported time granularity ${got}. Supported: ${SLAYER_TIME_GRAIN_VALUES.join(', ')}.`
      );
    }
    const translated = translateSlayerQueryNames(bundle, {
      measures: [],
      dimensions: [record.dimension.trim()],
      filters: []
    }).dimensions[0];
    if (!declared.has(translated)) {
      throw new SlayerUpstreamError(
        400,
        `Time dimension "${record.dimension.trim()}" is not the model's declared time column.`
      );
    }
    const previous = seen.get(translated);
    if (previous !== undefined && previous !== record.granularity) {
      throw new SlayerUpstreamError(
        400,
        `Conflicting time granularities for "${record.dimension.trim()}": "${previous}" vs "${record.granularity}".`
      );
    }
    seen.set(translated, record.granularity);
    return { dimension: translated, granularity: record.granularity };
  });
}

/** Active outgoing relationships for one model, resolved to display names. */
async function loadOutgoingRelationshipShapes(
  env: Env,
  ctx: Identity,
  orgId: string,
  modelId: string
): Promise<ChainLakeRelationshipShape[]> {
  const visible = await listVisibleModelRows(env, ctx);
  const visibleIds = new Set(visible.map((entry) => entry.row.id));
  const rows = await env.DB.prepare(
    `SELECT r.id, r.source_model_id, r.target_model_id, r.source_columns_json,
            r.target_columns_json, r.cardinality, r.cross_filter_direction,
            r.join_type, r.name, r.description,
            s.name AS source_model_name, t.name AS target_model_name
       FROM semantic_model_relationships r
       JOIN semantic_models s ON s.id = r.source_model_id AND s.org_id = r.org_id
       JOIN semantic_models t ON t.id = r.target_model_id AND t.org_id = r.org_id
      WHERE r.org_id = ? AND r.source_model_id = ? AND r.is_active = 1
        AND s.data_connection_id = t.data_connection_id
      ORDER BY r.updated_at DESC`
  )
    .bind(orgId, modelId)
    .all<{
      source_model_id: string;
      target_model_id: string;
      source_columns_json: string;
      target_columns_json: string;
      cardinality: ChainLakeRelationshipShape['cardinality'];
      join_type: 'left' | 'inner';
      name: string;
      description: string | null;
      source_model_name: string;
      target_model_name: string;
    }>();
  const parse = (value: string): string[] => {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
    } catch {
      return [];
    }
  };
  return rows.results
    .filter((row) => visibleIds.has(row.target_model_id))
    .map((row) => ({
      sourceModelId: row.source_model_id,
      sourceModelName: row.source_model_name,
      targetModelId: row.target_model_id,
      targetModelName: row.target_model_name,
      sourceColumns: parse(row.source_columns_json),
      targetColumns: parse(row.target_columns_json),
      cardinality: row.cardinality,
      joinType: row.join_type,
      isActive: true,
      name: row.name,
      description: row.description
    }));
}

export interface SlayerBundle {
  orgId: string;
  rootModelId: string;
  connectionId: string;
  connectionName: string;
  connectionType: string;
  datasourceName: string;
  rootDoc: SlayerModelJson;
  referencedModels: SlayerModelJson[];
  docsById: Map<string, SlayerModelJson>;
  nameMapsByModel: Map<string, SlayerNameMaps>;
  models: Array<{ id: string; name: string }>;
  relationships: ChainLakeRelationshipShape[];
}

export interface SlayerJoinedField {
  path: string;
  label: string;
  modelId: string;
  modelName: string;
  name: string;
  slayerName: string;
  kind: 'dimension' | 'measure';
  type?: string;
}

/**
 * Dotted paths reachable from the bundle root. Single edges use the target
 * model name (e.g. `customers.region`); parallel edges use the edge name so
 * the path is unambiguous, while `label` stays human-readable.
 */
export function buildJoinedFields(bundle: SlayerBundle): SlayerJoinedField[] {
  const pairCounts = new Map<string, number>();
  const pairKey = (a: string, b: string): string => [a, b].sort().join('|');
  for (const edge of bundle.relationships) {
    const key = pairKey(edge.sourceModelId, edge.targetModelId);
    pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1);
  }
  const adjacency = new Map<
    string,
    Array<{ edge: ChainLakeRelationshipShape; otherId: string; otherName: string }>
  >();
  const link = (
    from: string,
    to: string,
    edge: ChainLakeRelationshipShape,
    otherName: string
  ): void => {
    const list = adjacency.get(from) ?? [];
    list.push({ edge, otherId: to, otherName });
    adjacency.set(from, list);
  };
  for (const edge of bundle.relationships) {
    link(edge.sourceModelId, edge.targetModelId, edge, edge.targetModelName);
    link(edge.targetModelId, edge.sourceModelId, edge, edge.sourceModelName);
  }

  const paths = new Map<
    string,
    { pathSegments: string[]; labelSegments: string[] }
  >([[bundle.rootModelId, { pathSegments: [], labelSegments: [] }]]);
  const queue = [bundle.rootModelId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const currentPath = paths.get(current)!;
    for (const next of adjacency.get(current) ?? []) {
      if (paths.has(next.otherId)) continue;
      const parallel =
        (pairCounts.get(pairKey(current, next.otherId)) ?? 0) > 1;
      const targetDoc = bundle.docsById.get(next.otherId);
      const pathSegment = parallel
        ? next.edge.name ?? targetDoc?.name ?? next.otherName
        : targetDoc?.name ?? next.otherName;
      paths.set(next.otherId, {
        pathSegments: [...currentPath.pathSegments, pathSegment],
        labelSegments: [...currentPath.labelSegments, next.otherName]
      });
      queue.push(next.otherId);
    }
  }

  const fields: SlayerJoinedField[] = [];
  const modelNameById = new Map(bundle.models.map((model) => [model.id, model.name]));
  for (const [modelId, path] of paths) {
    if (modelId === bundle.rootModelId) continue;
    const doc = bundle.docsById.get(modelId);
    if (!doc) continue;
    const modelName = modelNameById.get(modelId) ?? modelId;
    for (const column of doc.columns) {
      const displayName = column.label ?? column.name;
      fields.push({
        path: [...path.pathSegments, column.name].join('.'),
        label: [...path.labelSegments, displayName].join('.'),
        modelId,
        modelName,
        name: displayName,
        slayerName: column.name,
        kind: 'dimension',
        type: column.type
      });
    }
    for (const measure of doc.measures) {
      const displayName = measure.label ?? measure.name;
      fields.push({
        path: [...path.pathSegments, measure.name].join('.'),
        label: [...path.labelSegments, displayName].join('.'),
        modelId,
        modelName,
        name: displayName,
        slayerName: measure.name,
        kind: 'measure'
      });
    }
  }
  return fields.slice(0, 200);
}

/**
 * Build the stateless model bundle for one root: the root document plus every
 * visible model reachable through active relationships on the same data
 * source. Each document carries its own outgoing joins, so the sidecar can
 * resolve dotted paths without any stored peer documents.
 */
export async function loadSlayerBundle(
  env: Env,
  ctx: Identity,
  rootModelId: string
): Promise<SlayerBundle> {
  const orgId = slayerRealOrgId(ctx.organizationId, ctx.orgId);
  const visible = await listVisibleModelRows(env, ctx);
  const byId = new Map(visible.map((entry) => [entry.row.id, entry]));
  const root = byId.get(rootModelId);
  if (!root) throw new SlayerUpstreamError(404, 'Model not found.');

  const connections = await listVisibleDataConnections(env, ctx);
  const picked = connections.visible.find((c) => c.id === root.row.data_connection_id) ?? null;
  if (!picked) throw new SlayerUpstreamError(400, 'No data source configured.');
  const datasourceName = slayerDatasourceName(orgId, picked.name);

  const rows = await env.DB.prepare(
    `SELECT r.id, r.source_model_id, r.target_model_id, r.source_columns_json,
            r.target_columns_json, r.cardinality, r.join_type, r.is_active,
            r.name, r.description,
            s.name AS source_model_name, t.name AS target_model_name,
            s.data_connection_id AS source_connection_id,
            t.data_connection_id AS target_connection_id
       FROM semantic_model_relationships r
       JOIN semantic_models s ON s.id = r.source_model_id AND s.org_id = r.org_id
       JOIN semantic_models t ON t.id = r.target_model_id AND t.org_id = r.org_id
      WHERE r.org_id = ? AND r.is_active = 1
      ORDER BY r.updated_at DESC`
  )
    .bind(orgId)
    .all<{
      id: string;
      source_model_id: string;
      target_model_id: string;
      source_columns_json: string;
      target_columns_json: string;
      cardinality: ChainLakeRelationshipShape['cardinality'];
      join_type: 'left' | 'inner';
      is_active: number;
      name: string;
      description: string | null;
      source_model_name: string;
      target_model_name: string;
      source_connection_id: string;
      target_connection_id: string;
    }>();

  const edges = rows.results.filter(
    (row) =>
      row.is_active === 1 &&
      byId.has(row.source_model_id) &&
      byId.has(row.target_model_id) &&
      row.source_connection_id === row.target_connection_id &&
      row.source_connection_id === root.row.data_connection_id
  );

  const parse = (value: string): string[] => {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
    } catch {
      return [];
    }
  };

  const adjacency = new Map<string, Set<string>>();
  const link = (a: string, b: string): void => {
    const set = adjacency.get(a) ?? new Set<string>();
    set.add(b);
    adjacency.set(a, set);
  };
  for (const edge of edges) {
    link(edge.source_model_id, edge.target_model_id);
    link(edge.target_model_id, edge.source_model_id);
  }
  const component: string[] = [];
  const seen = new Set<string>([rootModelId]);
  const queue = [rootModelId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    component.push(current);
    for (const next of adjacency.get(current) ?? []) {
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }

  const placeholders = component.map(() => '?').join(',');
  const metricRows = await env.DB.prepare(
    `SELECT model_id, name, aggregation, expression, formula
       FROM metrics WHERE org_id = ? AND model_id IN (${placeholders})`
  )
    .bind(orgId, ...component)
    .all<{
      model_id: string;
      name: string;
      aggregation: string;
      expression: string | null;
      formula: string | null;
    }>();
  const metricsByModel = new Map<string, ChainLakeMetricShape[]>();
  for (const metric of metricRows.results) {
    const list = metricsByModel.get(metric.model_id) ?? [];
    list.push({
      name: metric.name,
      aggregation: metric.aggregation,
      expression: metric.expression,
      formula: metric.formula
    });
    metricsByModel.set(metric.model_id, list);
  }

  const nameMapsByModel = new Map<string, SlayerNameMaps>();
  for (const modelId of component) {
    const entry = byId.get(modelId)!;
    nameMapsByModel.set(
      modelId,
      buildSlayerNameMaps(
        {
          id: modelId,
          name: entry.row.name,
          baseTable: entry.row.base_table,
          primaryKey: entry.row.primary_key,
          timeColumn: entry.row.time_column,
          dimensions: parseDimensionsJson(entry.row.dimensions_json)
        },
        metricsByModel.get(modelId) ?? []
      )
    );
  }

  const docs = new Map<string, SlayerModelJson>();
  for (const modelId of component) {
    const entry = byId.get(modelId)!;
    const outgoing = edges
      .filter((edge) => edge.source_model_id === modelId)
      .map<ChainLakeRelationshipShape>((edge) => {
        const sourceMaps = nameMapsByModel.get(edge.source_model_id);
        const targetMaps = nameMapsByModel.get(edge.target_model_id);
        const sourceColumns = parse(edge.source_columns_json);
        const targetColumns = parse(edge.target_columns_json);
        return {
          sourceModelId: edge.source_model_id,
          sourceModelName: edge.source_model_name,
          targetModelId: edge.target_model_id,
          targetModelName: edge.target_model_name,
          sourceColumns,
          targetColumns,
          sourceSlayerColumns: sourceColumns.map(
            (column) => sourceMaps?.columns.get(column) ?? column
          ),
          targetSlayerColumns: targetColumns.map(
            (column) => targetMaps?.columns.get(column) ?? column
          ),
          cardinality: edge.cardinality,
          joinType: edge.join_type,
          isActive: true,
          name: edge.name,
          description: edge.description
        };
      });
    docs.set(
      modelId,
      toSlayerModel(
        {
          id: modelId,
          name: entry.row.name,
          baseTable: entry.row.base_table,
          primaryKey: entry.row.primary_key,
          timeColumn: entry.row.time_column,
          dimensions: parseDimensionsJson(entry.row.dimensions_json)
        },
        metricsByModel.get(modelId) ?? [],
        { orgId, datasourceName, relationships: outgoing }
      )
    );
  }

  const names = new Set<string>();
  for (const doc of docs.values()) {
    if (names.has(doc.name)) {
      throw new SlayerUpstreamError(
        400,
        `Two models resolve to the same SLayer name "${doc.name}". Rename one of them.`
      );
    }
    names.add(doc.name);
  }

  const rootDoc = docs.get(rootModelId);
  if (!rootDoc) throw new SlayerUpstreamError(500, 'Failed to build the root SLayer document.');
  return {
    orgId,
    rootModelId,
    connectionId: root.row.data_connection_id,
    connectionName: picked.name,
    connectionType: picked.db_type,
    datasourceName,
    rootDoc,
    referencedModels: component
      .filter((modelId) => modelId !== rootModelId)
      .map((modelId) => docs.get(modelId)!),
    docsById: docs,
    nameMapsByModel,
    models: component.map((modelId) => ({
      id: modelId,
      name: byId.get(modelId)!.row.name
    })),
    relationships: edges.map((edge) => ({
      sourceModelId: edge.source_model_id,
      sourceModelName: edge.source_model_name,
      targetModelId: edge.target_model_id,
      targetModelName: edge.target_model_name,
      sourceColumns: parse(edge.source_columns_json),
      targetColumns: parse(edge.target_columns_json),
      cardinality: edge.cardinality,
      joinType: edge.join_type,
      isActive: true,
      name: edge.name,
      description: edge.description
    }))
  };
}

/** GET /api/slayer/models/:id — converted SlayerModel document + ChainLake ids. */
export async function handleSlayerModel(
  env: Env,
  ctx: Identity,
  id: string,
  request: Request
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;
  if (request.method !== 'GET') return failure('Method not allowed', 405);
  const loaded = await loadVisibleModel(env, ctx, id);
  if (loaded instanceof Response) return loaded;
  let bundle: Awaited<ReturnType<typeof loadSlayerBundle>>;
  try {
    bundle = await loadSlayerBundle(env, ctx, id);
  } catch (error) {
    if (error instanceof SlayerUpstreamError) return failure(error.message, error.status);
    throw error;
  }
  return json({
    success: true,
    data: {
      chainlake: { modelId: id, connectionId: bundle.connectionId },
      slayer: bundle.rootDoc,
      relationships: bundle.relationships,
      joinedFields: buildJoinedFields(bundle)
    }
  });
}

interface SlayerSearchHit {
  kind: 'model' | 'dimension' | 'measure';
  id: string;
  modelId: string;
  slayerId: string;
  name: string;
  slayerName?: string;
}

/** POST /api/slayer/search — keyword discovery over visible models (gateway-side). */
export async function handleSlayerSearch(
  env: Env,
  ctx: Identity,
  request: Request
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;
  if (request.method !== 'POST') return failure('Method not allowed', 405);
  let body: { q?: unknown; limit?: unknown };
  try {
    body = (await request.json()) as { q?: unknown; limit?: unknown };
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }
  const q = typeof body.q === 'string' ? body.q.trim() : '';
  if (!q) return failure('q is required.', 400);
  const limit = Math.min(50, Math.max(1, Math.floor(typeof body.limit === 'number' ? body.limit : 20)));
  const { items } = await listVisibleSlayerModels(env, ctx);
  const needle = q.toLowerCase();
  const hits: SlayerSearchHit[] = [];
  for (const item of items) {
    const dsName = item.datasourceName;
    if (item.name.toLowerCase().includes(needle) && hits.length < limit) {
      hits.push({
        kind: 'model',
        id: item.id,
        modelId: item.id,
        slayerId: `${dsName}.${item.slayerName}`,
        name: item.name
      });
    }
    for (const d of item.dimensions) {
      if (hits.length >= limit) break;
      if (d.name.toLowerCase().includes(needle) || d.column.toLowerCase().includes(needle)) {
        hits.push({
          kind: 'dimension',
          id: `${item.id}:${d.name}`,
          modelId: item.id,
          slayerId: `${dsName}.${item.slayerName}.${d.slayerName}`,
          name: `${item.name}.${d.name}`,
          slayerName: d.slayerName
        });
      }
    }
    for (const m of item.measures) {
      if (hits.length >= limit) break;
      if (m.name.toLowerCase().includes(needle)) {
        hits.push({
          kind: 'measure',
          id: `${item.id}:${m.name}`,
          modelId: item.id,
          slayerId: `${dsName}.${item.slayerName}.${m.slayerName}`,
          name: `${item.name}.${m.name}`,
          slayerName: m.slayerName
        });
      }
    }
    if (hits.length >= limit) break;
  }
  return json({ success: true, data: hits });
}

interface SlayerQueryBody {
  modelId?: unknown;
  measures?: unknown;
  dimensions?: unknown;
  timeDimensions?: unknown;
  filters?: unknown;
  limit?: unknown;
  execute?: unknown;
  maxResultRows?: unknown;
}

/** POST /api/slayer/query — compile (dry_run), optionally execute via the governed path. */
export async function handleSlayerQuery(
  env: Env,
  ctx: Identity,
  request: Request
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;
  if (request.method !== 'POST') return failure('Method not allowed', 405);
  let body: SlayerQueryBody;
  try {
    body = (await request.json()) as SlayerQueryBody;
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }
  if (typeof body.modelId !== 'string' || !body.modelId) return failure('modelId is required.', 400);
  const measures = Array.isArray(body.measures) ? body.measures : [];
  if (measures.length === 0) return failure('measures[] is required.', 400);
  const dimensions = Array.isArray(body.dimensions)
    ? body.dimensions.filter((d): d is string => typeof d === 'string')
    : [];
  const filters = Array.isArray(body.filters)
    ? body.filters.filter((f): f is string => typeof f === 'string')
    : [];

  const loaded = await loadVisibleModel(env, ctx, body.modelId);
  if (loaded instanceof Response) return loaded;
  const orgId = slayerRealOrgId(ctx.organizationId, ctx.orgId);

  const conn = await listVisibleDataConnections(env, ctx);
  const picked = conn.visible.find((c) => c.id === loaded.row.data_connection_id) ?? null;
  if (!picked) return failure('No data source configured.', 400);

  let bundle: Awaited<ReturnType<typeof loadSlayerBundle>>;
  try {
    bundle = await loadSlayerBundle(env, ctx, loaded.row.id);
  } catch (error) {
    if (error instanceof SlayerUpstreamError) return failure(error.message, error.status);
    throw error;
  }
  // Time-dimension validation happens here — after the bundle load (pure DB)
  // but before ensureSlayerDatasource / compile (sidecar), so undeclared
  // columns and bad grains fail before any SLayer call.
  let timeDimensions: SlayerTimeDimension[] | undefined;
  try {
    timeDimensions = resolveSlayerTimeDimensions(bundle, loaded.row, body.timeDimensions);
  } catch (error) {
    if (error instanceof SlayerUpstreamError) return failure(error.message, error.status);
    throw error;
  }
  try {
    await ensureSlayerDatasource(env, orgId, picked.name, picked.db_type);
  } catch (error) {
    if (error instanceof SlayerUpstreamError) return failure(error.message, error.status);
    throw error;
  }
  const translated = translateSlayerQueryNames(bundle, {
    measures: measures as string[],
    dimensions,
    filters
  });
  let compiled;
  try {
    compiled = await compileSlayerQuery(env, {
      sourceModelDoc: bundle.rootDoc,
      referencedModels: bundle.referencedModels,
      measures: translated.measures as Array<string | { formula?: string; name?: string }>,
      dimensions: translated.dimensions,
      ...(timeDimensions ? { timeDimensions } : {}),
      filters: translated.filters,
      limit: typeof body.limit === 'number' ? body.limit : 100,
      datasourceName: bundle.datasourceName,
      realOrgId: bundle.orgId
    });
  } catch (error) {
    if (error instanceof SlayerUpstreamError) return failure(error.message, error.status);
    throw error;
  }

  if (body.execute !== true) {
    return json({ success: true, data: { sql: compiled.sql, columns: compiled.columns } });
  }

  // Execution reuses the governed connector path (same budgets as metric
  // queries) on the model's own connection — SLayer never executes.
  const maxRows = Math.min(10000, Math.max(1, Math.floor(typeof body.maxResultRows === 'number' ? body.maxResultRows : 1000)));
  let baseSql: string;
  try {
    baseSql = readOnlySql(compiled.sql, maxRows, 'chainlake_slayer');
  } catch (error) {
    return failure(error instanceof Error ? error.message : 'Compiled SQL failed the read-only check.', 400);
  }
  // Audit source is 'metric_query' (not a dedicated 'slayer_query'):
  // adding a CHECK value needs a table rebuild on SQLite (see 0030), and a
  // SLayer-compiled query IS a metric-layer query — same budgets, same path.
  const queryId = await createQueryAsset(env, ctx, { sql: baseSql, source: 'metric_query' });
  let execConn;
  try {
    execConn = await getConnectionById(env, ctx, loaded.row.data_connection_id);
  } catch {
    await finishQueryAsset(env, queryId, null, Date.now(), new Error('No data source configured.'));
    return json({ success: false, data: { queryId, status: 'failed', error: 'No data source configured.' } }, 200);
  }
  const governedSql = governSql(baseSql, METRIC_QUERY_TIMEOUT_SECONDS, METRIC_QUERY_MAX_BYTES, execConn.db_type);
  const startedAt = Date.now();
  try {
    const result = await queryConnector(env, execConn, governedSql, []);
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
        sql: compiled.sql,
        columns: (result.meta ?? []).map((m) => m.name),
        rows: result.data ?? [],
        meta: result.meta ?? []
      }
    });
  } catch (error) {
    await finishQueryAsset(env, queryId, null, startedAt, error);
    const message = error instanceof Error ? error.message : 'Slayer query failed.';
    const status = isTimeoutErrorMessage(message) ? 'timeout' : 'failed';
    return json({ success: false, data: { queryId, status, sql: compiled.sql, error: message } }, 200);
  }
}

/** POST /api/slayer/validate — syntax-validate converted model(s) via the sidecar save path. */
export async function handleSlayerValidate(
  env: Env,
  ctx: Identity,
  request: Request
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;
  if (request.method !== 'POST') return failure('Method not allowed', 405);
  let body: { modelId?: unknown };
  try {
    body = (await request.json()) as { modelId?: unknown };
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }
  const { orgId, items } = await listVisibleSlayerModels(env, ctx);
  const targets = typeof body.modelId === 'string' && body.modelId
    ? items.filter((i) => i.id === body.modelId)
    : items.slice(0, 50);
  if (typeof body.modelId === 'string' && body.modelId && targets.length === 0) {
    return failure('Model not found.', 404);
  }
  const conn = await listVisibleDataConnections(env, ctx);
  const results: Array<{ modelId: string; name: string; ok: boolean; issues: string[] }> = [];
  for (const item of targets) {
    const modelRow = await env.DB.prepare(
      `SELECT name, base_table, primary_key, time_column, dimensions_json, data_connection_id
         FROM semantic_models WHERE id = ? AND org_id = ? LIMIT 1`
    )
      .bind(item.id, orgId)
      .first<{
        name: string;
        base_table: string;
        primary_key: string | null;
        time_column: string | null;
        dimensions_json: string;
        data_connection_id: string;
      }>();
    if (!modelRow) {
      results.push({ modelId: item.id, name: item.name, ok: false, issues: ['Model not found.'] });
      continue;
    }
    const picked = conn.visible.find((c) => c.id === modelRow.data_connection_id) ?? null;
    if (!picked) {
      results.push({ modelId: item.id, name: item.name, ok: false, issues: ['No data source configured.'] });
      continue;
    }
    try {
      await ensureSlayerDatasource(env, orgId, picked.name, picked.db_type);
    } catch (error) {
      results.push({
        modelId: item.id,
        name: item.name,
        ok: false,
        issues: [error instanceof SlayerUpstreamError ? error.message : 'SLayer datasource check failed.']
      });
      continue;
    }
    try {
      // Validate the full stateless bundle, not a single stored document:
      // joins resolve against referenced_models, so a model with relationships
      // does not need its targets pre-saved in the sidecar.
      const bundle = await loadSlayerBundle(env, ctx, item.id);
      await compileSlayerQuery(env, {
        sourceModelDoc: bundle.rootDoc,
        referencedModels: bundle.referencedModels,
        measures: ['count(*)'],
        dimensions: [],
        limit: 1,
        datasourceName: bundle.datasourceName,
        realOrgId: bundle.orgId
      });
      results.push({ modelId: item.id, name: item.name, ok: true, issues: [] });
    } catch (error) {
      results.push({
        modelId: item.id,
        name: item.name,
        ok: false,
        issues: [error instanceof SlayerUpstreamError ? error.message : 'SLayer validation failed.']
      });
    }
  }
  return json({ success: true, data: results });
}
