'use client';

/**
 * Plan 016: versioned recall-grounding bundle (DataBuddy `recall-context`).
 *
 * Pure, dependency-free helpers. The Gateway endpoint `POST
 * /api/context/recall` does not exist yet — see `recall-context-client.ts`
 * for the network wrapper (tries the endpoint once, `null` on any failure)
 * and this plan's handoff spec. Pure helpers are unit-tested.
 */

export interface GroundingTable {
  name: string;
  database?: string;
  schema?: string;
  columns: Array<{ name: string; type?: string }>;
}

export interface GroundingMetric {
  name: string;
  formula?: string;
  modelId?: string;
  modelName?: string;
}

export interface GroundingDoc {
  fileId: string;
  name: string;
  excerpt: string;
}

export interface GroundingBundle {
  v: 1;
  /** 'gateway' when the recall endpoint answered, else locally assembled. */
  source: 'gateway' | 'local';
  tables: GroundingTable[];
  metrics: GroundingMetric[];
  docs: GroundingDoc[];
}

export interface TableRef {
  database: string;
  schema?: string;
  table: string;
}

/**
 * `db.table` / `db.schema.table` references from FROM / JOIN clauses.
 * Comments and string literals are stripped first so identifiers inside
 * them are not mistaken for table refs.
 */
export function extractTableRefs(sql: string): TableRef[] {
  const sanitized = sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:''|[^'])*'/g, "''");
  const out: TableRef[] = [];
  // db.schema.table first (3-part), then db.table (2-part).
  for (const match of sanitized.matchAll(
    /\b(?:FROM|JOIN)\s+([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)/gi
  )) {
    out.push({ database: match[1], schema: match[2], table: match[3] });
  }
  for (const match of sanitized.matchAll(
    /\b(?:FROM|JOIN)\s+([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)/gi
  )) {
    // Skip the 2-part prefix of an already-captured 3-part ref
    // (`FROM db.schema.table` also matches `db.schema` here).
    if (out.some((ref) => ref.database === match[1] && ref.schema === match[2])) {
      continue;
    }
    out.push({ database: match[1], table: match[2] });
  }
  const seen = new Set<string>();
  return out.filter((ref) => {
    const key = `${ref.database}.${ref.schema ?? ''}.${ref.table}`.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function bundleIsEmpty(bundle: GroundingBundle): boolean {
  return bundle.tables.length === 0 && bundle.metrics.length === 0 && bundle.docs.length === 0;
}

/**
 * Local fallback: combine table details (schema), related models/metrics
 * (baseTable match), and — only when the Gateway recall endpoint answered —
 * KB excerpts. The Console never invents doc excerpts locally.
 */
export function assembleGroundingBundle(input: {
  refs: TableRef[];
  tableColumns: Record<string, Array<{ name: string; type?: string }>>;
  models?: Array<{ id: string; name: string; baseTable: string }>;
  metrics?: Array<{ name: string; formula?: string; modelId?: string }>;
  docs?: GroundingDoc[];
}): GroundingBundle {
  const tables: GroundingTable[] = input.refs.map((ref) => ({
    name: ref.table,
    database: ref.database,
    schema: ref.schema,
    columns:
      input.tableColumns[`${ref.database}.${ref.schema ?? ''}.${ref.table}`.toLowerCase()] ?? []
  }));
  const tableNames = new Set(input.refs.map((ref) => ref.table.toLowerCase()));
  const relatedModels = (input.models ?? []).filter((model) =>
    tableNames.has(model.baseTable.split('.').at(-1)?.toLowerCase() ?? '')
  );
  const relatedModelIds = new Set(relatedModels.map((model) => model.id));
  const modelName = new Map(relatedModels.map((model) => [model.id, model.name]));
  const metrics: GroundingMetric[] = (input.metrics ?? [])
    .filter((metric) => !metric.modelId || relatedModelIds.has(metric.modelId))
    .map((metric) => ({
      name: metric.name,
      formula: metric.formula,
      modelId: metric.modelId,
      modelName: metric.modelId ? modelName.get(metric.modelId) : undefined
    }));
  return {
    v: 1,
    source: input.docs && input.docs.length > 0 ? 'gateway' : 'local',
    tables,
    metrics,
    docs: input.docs ?? []
  };
}

export interface RecallRequest {
  tables: string[];
  question: string;
  v: 1;
}
