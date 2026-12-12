/**
 * ChainLake semantic layer → SLayer model conversion (Phase 2a).
 *
 * Pure functions, no DB and no network: rows in → SLayer REST JSON out.
 * The SLayer sidecar only ever receives these shapes (compiler mode), so
 * this file is also the single place where the D0-2 tenant-isolation naming
 * rule is enforced. Keep it dependency-light: only `isPlainTableRef` is
 * imported (shared with `buildMetricSql` so a base table classifies the
 * same way in both compilers).
 *
 * Pinned against SLayer v1.5.0 (`SlayerModel` / `DatasourceConfig` /
 * `Column` / `ModelMeasure` in `slayer/core/models.py`; datasource type
 * aliases in `slayer/sql/dialects/*`). Bump with care on upgrade (D0-3).
 */

import { isPlainTableRef } from '../sql/policy';

/** D0-2: gateway-side enforcement regex for every SLayer-bound name. */
export const SLAYER_NAME_RE = /^org_[A-Za-z0-9_]+__[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Scrub one naming segment for SLayer. SLayer forbids `.` `:` `/` `\` NUL
 * and the `__slayer_` prefix, and folds case on collision — so anything
 * outside `[A-Za-z0-9_]` becomes `_`, a leading digit/empty result gets a
 * `_` prefix, and the reserved prefix is suffixed away. Lossy by design;
 * residual collisions fail loudly server-side (fail-closed, never silent
 * cross-tenant reads).
 */
export function sanitizeSlayerSegment(raw: string): string {
  let out = raw.replace(/[^A-Za-z0-9_]/g, '_');
  if (out.length === 0 || /^[0-9]/.test(out)) out = `_${out}`;
  if (out.startsWith('__slayer_')) out = `${out}_`;
  return out;
}

/**
 * Real org id for SLayer naming. Browser identities carry a synthetic
 * personal namespace in `ctx.orgId` (`user:<sub>`, with a SLayer-forbidden
 * colon) — the owning org (`organizationId ?? orgId`) is what isolates.
 */
export function slayerRealOrgId(organizationId: string | null | undefined, orgId: string): string {
  return organizationId ?? orgId;
}

export function slayerOrgPrefix(realOrgId: string): string {
  return `org_${sanitizeSlayerSegment(realOrgId)}`;
}

/** `org_<org>__<connection alias>` — alias is the human `data_connections.name`. */
export function slayerDatasourceName(realOrgId: string, connectionAlias: string): string {
  return `${slayerOrgPrefix(realOrgId)}__${sanitizeSlayerSegment(connectionAlias)}`;
}

/** `org_<org>__<model name>` — mirrors `semantic_models.name`. */
export function slayerModelName(realOrgId: string, modelName: string): string {
  return `${slayerOrgPrefix(realOrgId)}__${sanitizeSlayerSegment(modelName)}`;
}

/**
 * ChainLake `db_type` → SLayer datasource `type` (compile dialect only; the
 * sidecar never connects, so this selects sqlglot emission, not a driver).
 * Returns null for unmapped engines — the caller must skip the model with a
 * loud warning rather than silently compiling under the wrong dialect
 * (SLayer itself would fall back to Postgres).
 */
const DS_TYPE_MAP: Record<string, string> = {
  postgresql: 'postgres',
  postgres: 'postgres',
  mysql: 'mysql',
  mariadb: 'mariadb',
  clickhouse: 'clickhouse',
  sqlite: 'sqlite',
  duckdb: 'duckdb',
  snowflake: 'snowflake',
  bigquery: 'bigquery',
  trino: 'trino',
  presto: 'presto',
  mssql: 'mssql',
  sqlserver: 'mssql',
  tsql: 'mssql',
  oracle: 'oracle',
  redshift: 'redshift'
};

export function slayerDatasourceType(dbType: string): string | null {
  return DS_TYPE_MAP[dbType.trim().toLowerCase()] ?? null;
}

export type SlayerDataType =
  | 'TEXT'
  | 'INT'
  | 'DOUBLE'
  | 'BOOLEAN'
  | 'DATE'
  | 'TIMESTAMP'
  | 'UNKNOWN';

/**
 * Free-form ChainLake dimension `type` → SLayer `DataType` (sqlglot-shaped,
 * uppercase). Unknown/blank falls back to TEXT — the SLayer `Column` default
 * — so the column stays groupable instead of turning opaque (UNKNOWN can
 * neither group nor aggregate).
 */
export function slayerColumnType(raw: unknown): SlayerDataType {
  if (typeof raw !== 'string') return 'TEXT';
  const base = raw.trim().toLowerCase().replace(/\(.*$/, '');
  if (/^(tinyint|smallint|mediumint|int|integer|bigint|serial|bigserial|smallserial)$/.test(base))
    return 'INT';
  if (/^(float|double|real|decimal|numeric|number|dec|fixed)$/.test(base)) return 'DOUBLE';
  if (/^(bool|boolean)$/.test(base)) return 'BOOLEAN';
  if (base === 'date') return 'DATE';
  if (/^(timestamp|datetime|timestamptz|timestamptz|time)/.test(base)) return 'TIMESTAMP';
  return 'TEXT';
}

export interface ChainLakeMetricShape {
  name: string;
  aggregation: string;
  expression?: string | null;
  formula?: string | null;
}

/**
 * ChainLake metric → SLayer measure formula. The stored `formula` wins when
 * non-blank (D0-1 formula measures); otherwise the legacy triple renders as
 * `agg(expr)`, with bare `count(*)` for expression-less counts. Unknown
 * aggregations pass through verbatim — SLayer fails closed on unknown
 * functions at compile time, which is preferable to the gateway guessing.
 */
export function metricToMeasureFormula(metric: ChainLakeMetricShape): string {
  if (typeof metric.formula === 'string' && metric.formula.trim()) return metric.formula.trim();
  const expr =
    typeof metric.expression === 'string' && metric.expression.trim()
      ? metric.expression.trim()
      : '*';
  return `${metric.aggregation}(${expr})`;
}

export interface ChainLakeDimensionShape {
  name: string;
  column: string;
  type?: string | null;
  description?: string | null;
}

export interface ChainLakeModelShape {
  /** Optional ChainLake model id; used to select outgoing relationships. */
  id?: string;
  name: string;
  baseTable: string;
  primaryKey?: string | null;
  timeColumn?: string | null;
  dimensions: ChainLakeDimensionShape[];
}

export type ChainLakeRelationshipCardinality =
  | 'one_to_one'
  | 'one_to_many'
  | 'many_to_one'
  | 'many_to_many';

/**
 * One ChainLake relationship, already resolved to display names. The converter
 * filters to active outgoing edges and maps source/target dimension names to
 * SLayer's `join_pairs` (SLayer keys columns by `Column.name`).
 */
export interface ChainLakeRelationshipShape {
  sourceModelId: string;
  sourceModelName: string;
  targetModelId: string;
  targetModelName: string;
  sourceColumns: string[];
  targetColumns: string[];
  /** Optional SLayer-safe spellings supplied by the bundle builder. */
  sourceSlayerColumns?: string[];
  targetSlayerColumns?: string[];
  cardinality: ChainLakeRelationshipCardinality;
  joinType?: 'left' | 'inner';
  isActive?: boolean;
  name?: string | null;
  description?: string | null;
}

export interface SlayerNameMaps {
  columns: Map<string, string>;
  measures: Map<string, string>;
  /** Ordered per-dimension / per-metric spellings (duplicates included). */
  columnNames: string[];
  measureNames: string[];
}

/**
 * SLayer requires measure names to match `^[a-zA-Z_]\w*$` and disallows dots
 * and colons in column names. Aplora keeps human display names, so map each
 * display name to a stable, unique SLayer-safe identifier. Columns and measures
 * share one namespace (SLayer rejects collisions).
 */
export function buildSlayerNameMaps(
  model: ChainLakeModelShape,
  metrics: ChainLakeMetricShape[]
): SlayerNameMaps {
  const used = new Set<string>();
  const assign = (display: string): string => {
    let base = sanitizeSlayerSegment(display);
    if (!/^[A-Za-z_]/.test(base)) base = `_${base}`;
    let candidate = base;
    let suffix = 2;
    while (used.has(candidate.toLowerCase())) {
      candidate = `${base}_${suffix}`;
      suffix += 1;
    }
    used.add(candidate.toLowerCase());
    return candidate;
  };
  const columns = new Map<string, string>();
  const columnNames: string[] = [];
  for (const dimension of model.dimensions) {
    const slayerName = assign(dimension.name);
    columnNames.push(slayerName);
    if (!columns.has(dimension.name)) columns.set(dimension.name, slayerName);
  }
  const measures = new Map<string, string>();
  const measureNames: string[] = [];
  for (const metric of metrics) {
    const slayerName = assign(metric.name);
    measureNames.push(slayerName);
    if (!measures.has(metric.name)) measures.set(metric.name, slayerName);
  }
  return { columns, measures, columnNames, measureNames };
}

export interface SlayerModelJson {
  name: string;
  data_source: string;
  sql_table?: string;
  sql?: string;
  columns: Array<{
    name: string;
    sql: string;
    type: SlayerDataType;
    primary_key: boolean;
    description?: string;
    label?: string;
  }>;
  measures: Array<{ name: string; formula: string; label?: string }>;
  joins?: Array<{
    target_model: string;
    join_pairs: string[][];
    join_type: 'left' | 'inner';
    cardinality: ChainLakeRelationshipCardinality;
    name?: string;
    description?: string;
  }>;
}

/**
 * One ChainLake model (+ its metrics) → one SLayer model document.
 * `datasourceName` must already be org-prefixed (`slayerDatasourceName`).
 * Plain table refs compile to `sql_table`; SELECT/WITH base tables compile
 * to the `sql` subquery source — the same split `buildMetricSql` uses, so
 * both compilers agree on what "the model" means.
 */
export function toSlayerModel(
  model: ChainLakeModelShape,
  metrics: ChainLakeMetricShape[],
  opts: {
    orgId: string;
    datasourceName: string;
    relationships?: ChainLakeRelationshipShape[];
  }
): SlayerModelJson {
  const baseTable = model.baseTable.trim();
  const nameMaps = buildSlayerNameMaps(model, metrics);
  const doc: SlayerModelJson = {
    name: slayerModelName(opts.orgId, model.name),
    data_source: opts.datasourceName,
    columns: model.dimensions.map((d, index) => {
      const slayerName = nameMaps.columnNames[index] ?? nameMaps.columns.get(d.name) ?? d.name;
      return {
        name: slayerName,
        sql: d.column,
        type: slayerColumnType(d.type),
        primary_key:
          typeof model.primaryKey === 'string' &&
          model.primaryKey.trim() !== '' &&
          d.column === model.primaryKey.trim(),
        ...(slayerName !== d.name ? { label: d.name } : {}),
        ...(typeof d.description === 'string' && d.description.trim()
          ? { description: d.description.trim() }
          : {})
      };
    }),
    measures: metrics.map((m, index) => {
      const slayerName = nameMaps.measureNames[index] ?? nameMaps.measures.get(m.name) ?? m.name;
      return {
        name: slayerName,
        formula: metricToMeasureFormula(m),
        ...(slayerName !== m.name ? { label: m.name } : {})
      };
    })
  };
  if (isPlainTableRef(baseTable)) doc.sql_table = baseTable;
  else doc.sql = baseTable;

  // Only active edges declared *from this model* become joins. SLayer walks
  // the edge in both directions, so the target's document does not need a
  // mirrored declaration.
  const outgoing = (opts.relationships ?? []).filter(
    (relationship) =>
      relationship.isActive !== false && (!model.id || relationship.sourceModelId === model.id)
  );
  if (outgoing.length > 0) {
    doc.joins = outgoing.map((relationship) => ({
      target_model: slayerModelName(opts.orgId, relationship.targetModelName),
      join_pairs: (relationship.sourceSlayerColumns ?? relationship.sourceColumns).map(
        (column, index) => [
          column,
          (relationship.targetSlayerColumns ?? relationship.targetColumns)[index] ?? ''
        ]
      ),
      join_type: relationship.joinType ?? 'left',
      cardinality: relationship.cardinality,
      ...(relationship.name ? { name: relationship.name } : {}),
      ...(relationship.description?.trim() ? { description: relationship.description.trim() } : {})
    }));
  }
  return doc;
}

/** Credentials-free datasource stub for compiler mode (D0-2 / Phase 1). */
export function toSlayerDatasourceStub(
  datasourceName: string,
  dsType: string
): {
  name: string;
  type: string;
} {
  return { name: datasourceName, type: dsType };
}
