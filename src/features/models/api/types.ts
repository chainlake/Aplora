// Types mirroring the gateway's `SemanticModelResponse` (Batch A).
//
// A model wraps a data connection and declares the table/view it exposes plus
// its dimensions, primary key and time column. `source` records provenance
// (created by the Agent's `define_model` tool, or manually in the UI) and is
// the only field the shared `ModelSourceBadge` cares about.

export type ModelSource = 'ai_agent' | 'manual';

/**
 * Aggregations accepted by the gateway's `metrics` table `CHECK` constraint and
 * the `POST /api/metrics` validation. Hardcoded on the client (no extra lookup
 * needed) so the metric form's dropdown stays in lockstep with the backend.
 */
export type Aggregation = 'sum' | 'count' | 'avg' | 'min' | 'max' | 'count_distinct';

/** Aggregations that require a non-empty `expression` (a model column). */
export const AGGREGATIONS_REQUIRING_EXPRESSION: ReadonlySet<Aggregation> = new Set([
  'sum',
  'avg',
  'min',
  'max',
  'count_distinct'
]);

export const AGGREGATION_OPTIONS: Aggregation[] = [
  'sum',
  'count',
  'avg',
  'min',
  'max',
  'count_distinct'
];

/**
 * Provenance of a metric row — the same union as `ModelSource`, so the shared
 * `ModelSourceBadge` (written against `ModelSource`) renders it unchanged.
 */
export type MetricSource = 'ai_agent' | 'manual';

/**
 * A metric belongs to exactly one semantic model and declares an aggregation
 * over one of that model's declared dimensions/columns. Mirrors the gateway's
 * `MetricResponse` (Batch B / metrics layer). `expression` is the model column
 * (null for `count(*)`); `filters` is intentionally omitted from the manual
 * form (fixed filter conditions are a later batch).
 */
export interface Metric {
  id: string;
  orgId: string;
  modelId: string;
  name: string;
  aggregation: Aggregation;
  expression: string | null;
  /** SLayer formula (Phase 2): null = legacy simple metric. Shown with a
   * `formula` kind badge (D0-1); wins over aggregation/expression at query time. */
  formula: string | null;
  source: MetricSource;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface ModelDimension {
  name: string;
  column: string;
  type?: string;
  description?: string;
}

export interface ModelSummary {
  id: string;
  orgId: string;
  dataConnectionId: string;
  name: string;
  baseTable: string;
  /** Derived by the gateway from baseTable: plain table ref vs SELECT/WITH. */
  baseTableKind?: 'table' | 'query';
  /** Whether the current actor may edit/delete the model (gateway-computed). */
  canMutate?: boolean;
  primaryKey: string | null;
  timeColumn: string | null;
  dimensions: ModelDimension[];
  source: ModelSource;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  scope: string;
  sharedWithUsers: string[];
}

export type ModelDetail = ModelSummary;

export interface ModelDependentEntry {
  resourceType: string;
  count: number;
}

export interface ModelDependents {
  count: number;
  byType: ModelDependentEntry[];
}

/** SLayer BFF shapes (Phase 2 `src/api/slayer.ts`). Canonical slayer ids are
 * `org_<org>__<name>` (D0-2); only names travel, never credentials. */
export interface SlayerMeasure {
  name: string;
  formula: string;
  kind: 'simple' | 'formula';
}

export interface SlayerDimension {
  name: string;
  column: string;
  type?: string | null;
}

export interface SlayerModelDoc {
  name: string;
  data_source: string;
  sql_table?: string;
  sql?: string;
  columns: Array<{
    name: string;
    sql: string;
    type: string;
    primary_key: boolean;
    description?: string;
    label?: string;
  }>;
  measures: Array<{ name: string; formula: string; label?: string }>;
  joins?: Array<{
    target_model: string;
    join_pairs: string[][];
    join_type: 'left' | 'inner';
    cardinality: RelationshipCardinality;
    name?: string;
    description?: string;
  }>;
}

export interface SlayerCompileResult {
  sql: string;
  columns: string[];
  queryId?: string;
  status?: string;
  rows?: Array<Record<string, unknown>>;
  error?: string;
}

export interface SlayerValidateItem {
  modelId: string;
  name: string;
  ok: boolean;
  issues: string[];
}

// ---------------------------------------------------------------------------
// Relationships (Model view Phase 1)
// ---------------------------------------------------------------------------

export type RelationshipCardinality = 'one_to_one' | 'one_to_many' | 'many_to_one' | 'many_to_many';

export type CrossFilterDirection = 'single' | 'both';
export type RelationshipJoinType = 'left' | 'inner';

/**
 * A relationship between two semantic models. Mirrors the gateway's
 * `ModelRelationshipResponse`; `sourceColumns`/`targetColumns` are declared
 * dimension names, not physical SQL columns.
 */
export interface ModelRelationship {
  id: string;
  orgId: string;
  sourceModelId: string;
  sourceModelName: string;
  targetModelId: string;
  targetModelName: string;
  sourceColumns: string[];
  targetColumns: string[];
  cardinality: RelationshipCardinality;
  crossFilterDirection: CrossFilterDirection;
  isActive: boolean;
  joinType: RelationshipJoinType;
  name: string;
  description: string | null;
  source: ModelSource;
  canMutate: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/** One reachable joined field from the gateway's `slayer_inspect` response.
 * `path` is the exact SLayer spelling to send in a query; `label` is the
 * human-readable dotted path. */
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
