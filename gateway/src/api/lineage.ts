// Lineage graph API — Batch D.
//
//   GET /api/lineage?resourceType=&resourceId=&direction=&depth=
//
// Answers "what is upstream / downstream of this asset?" as a subgraph (node
// list + edge list) centred on one node, so the console can render a lineage
// graph. Layout is deliberately NOT computed here — where a node sits on the
// canvas is the frontend's dagre problem; this endpoint only answers the pure
// data question "which nodes are connected by which edges".
//
// Every edge is COMPUTED from columns that already exist. This batch adds no
// lineage table, no lineage cache, and no schema change:
//
//   raw table -> model      semantic_models.base_table
//   model     -> metric     metrics.model_id
//   metric    -> chart      charts.metric_refs_json (the JSON `metricId`)
//   raw table -> chart      charts.query_id -> queries.table_refs_json, for the
//                           render_chart / run_select_query charts that read a
//                           table directly and skip the model/metric layers
//   chart     -> dashboard  dashboard_charts.chart_id + dashboard_chart_assets
//
// `semantic_models.base_table` may hold either a plain table reference or a
// read-only SELECT/WITH expression (see validateBaseTable in
// src/api/semantic-models.ts). For the SQL form we reuse `tableReferences()`
// from src/assets.ts — the same extractor that fills `queries.table_refs_json`
// — rather than writing a second SQL parser.
//
// Traversal semantics (settled with the product owner before implementation):
//   - `depth` is a HOP count: depth=1 returns the immediate neighbours. It is
//     clamped to 1..5 rather than rejected, because the frontend's "expand
//     more" affordance just adds a hop and an over-large depth would compute a
//     huge subgraph on a densely referenced table.
//   - `direction=both` seeds one upstream branch and one downstream branch, and
//     a branch never turns around. Walking up from a model to its raw table
//     therefore does NOT drag in every other model built on that table.
//   - A node that sits on the depth limit and still has at least one *visible*
//     neighbour we did not include is flagged `isBoundary`, which is what the
//     frontend hangs its "expand" button on.
//
// Visibility (the important part): every node is checked against the rules that
// already govern its resource type BEFORE it enters the response —
// `loadVisibleModel` for models, the owning model for metrics, `created_by` for
// charts, resource_permissions/canView for dashboards, and the owning
// data_connection for raw tables. A node the actor cannot see is dropped
// entirely: we do not emit a "restricted" placeholder and we do not keep
// walking past it. Otherwise the graph's edges would leak the names — or even
// the mere existence — of resources the actor has no access to.

import { failure, json } from '../lib/http';
import { requireMfaComplianceForActiveOrg } from '../auth/mfa-enforcement';
import { canView } from '../permissions';
import { isPlainTableRef } from '../sql/policy';
import { tableReferences } from '../assets';
import { listVisibleDataConnections } from '../connectors/connector';
import { loadVisibleModel } from './semantic-models';
import { loadVisibleMetric } from './metrics';
import { listVisibleDatasets, loadVisibleDataset, parseSources } from './datasets';
import { uploadOwnerOrgIds } from './upload-scope';
import type { Env, Identity } from '../types';
import type { ResourcePermission, ViewContext } from '../permissions/types';

// ---------------------------------------------------------------------------
// Public shapes
// ---------------------------------------------------------------------------

export type LineageResourceType = 'table' | 'model' | 'metric' | 'chart' | 'dashboard' | 'dataset' | 'volume';
export type LineageDirection = 'upstream' | 'downstream' | 'both';

/** Provenance, mirroring ModelSource / MetricSource. Only model + metric nodes carry it. */
export type LineageNodeSource = 'ai_agent' | 'manual';

export interface LineageNode {
  /** `${type}:${resourceId}` — the frontend's React key / graph node id. */
  id: string;
  type: LineageResourceType;
  label: string;
  source?: LineageNodeSource;
  isCenter: boolean;
  isBoundary: boolean;
}

export interface LineageEdge {
  /** `${from}->${to}`. */
  id: string;
  from: string;
  to: string;
}

const RESOURCE_TYPES: ReadonlySet<string> = new Set<LineageResourceType>(['table', 'model', 'metric', 'chart', 'dashboard', 'dataset', 'volume']);
const DIRECTIONS: ReadonlySet<string> = new Set<LineageDirection>(['upstream', 'downstream', 'both']);

const MIN_DEPTH = 1;
const MAX_DEPTH = 5;
const DEFAULT_DEPTH = 2;

/** One traversal direction. `both` fans out into one of each at the centre. */
type Dir = 'upstream' | 'downstream';

function nodeId(type: LineageResourceType, id: string): string {
  return `${type}:${id}`;
}

function placeholders(count: number): string {
  return new Array(count).fill('?').join(',');
}

function normalizeSource(value: unknown): LineageNodeSource {
  return value === 'manual' ? 'manual' : 'ai_agent';
}

/**
 * Canonical form of a table reference: quoting stripped, trimmed. Matching is
 * exact on this canonical string. We deliberately do NOT try to reconcile a
 * two-part `analytics.orders` with a three-part `default.analytics.orders`:
 * `tableReferences()` captures at most two segments, so loosening the match to
 * a suffix comparison would invent edges that are not really there.
 */
function normalizeTableRef(value: string): string {
  return value.trim().replace(/[`"]/g, '');
}

/** The raw tables a `base_table` reads: itself when plain, else its FROM/JOIN refs. */
function baseTableRefs(baseTable: string): string[] {
  const trimmed = baseTable.trim();
  if (!trimmed) return [];
  if (isPlainTableRef(trimmed)) return [normalizeTableRef(trimmed)];
  return [...new Set(tableReferences(trimmed).map(normalizeTableRef))].filter(Boolean);
}

function safeJsonArray(value: string | null): unknown[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * The `metricId` a chart's `metric_refs_json` points at, or null. Parsed as
 * JSON (never matched with a LIKE against the raw column) and tolerant of the
 * snake_case spelling, exactly like `normalizeMetricRefs` in src/api/charts.ts.
 */
function metricIdFromRefs(value: string | null): string | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Record<string, unknown> | null;
    if (typeof parsed !== 'object' || parsed === null) return null;
    const id = typeof parsed.metricId === 'string' ? parsed.metricId : typeof parsed.metric_id === 'string' ? parsed.metric_id : '';
    return id || null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Internal traversal shapes
// ---------------------------------------------------------------------------

/** A node queued for expansion, carrying the direction its branch travels in. */
interface Frontier {
  key: string;
  type: LineageResourceType;
  id: string;
  dir: Dir;
}

/** A candidate neighbour, before the visibility filter. */
interface Neighbor {
  fromKey: string;
  dir: Dir;
  type: LineageResourceType;
  id: string;
  label: string;
  source?: LineageNodeSource;
  /** Metric nodes only: the model whose visibility the metric inherits. */
  ownerModelId?: string;
}

interface ModelEntry {
  id: string;
  name: string;
  baseTable: string;
  dataConnectionId: string;
  source: LineageNodeSource;
  createdBy: string;
  tableRefs: string[];
}

interface ModelIndex {
  byId: Map<string, ModelEntry>;
  /** normalized table ref -> model ids reading it. */
  modelsByTable: Map<string, string[]>;
  /** normalized table ref -> data_connection ids that expose it. */
  connectionsByTable: Map<string, string[]>;
}

interface ChartRef {
  id: string;
  title: string;
}

// ---------------------------------------------------------------------------
// The scan
// ---------------------------------------------------------------------------

/**
 * Per-request traversal state. Everything a hop needs is either resolved with a
 * single batched `IN (...)` query for the whole frontier, or read from a
 * one-shot org-scoped index built here — never with one query per node. See
 * docs/lineage-batch-d.md for the full N+1 accounting.
 */
class LineageScan {
  private readonly env: Env;
  private readonly ctx: Identity;
  /** Org for the permission-model tables (models, metrics, dashboards, connections). */
  private readonly orgId: string;
  /**
   * Org for `charts` / `queries`. Those rows are written with `ctx.orgId` (see
   * handleChartCreate / createQueryAsset), so they must be read back with the
   * same field or a personal-namespace actor would never match their own rows.
   */
  private readonly assetOrgId: string;

  private view: ViewContext | null = null;
  private modelIndex: ModelIndex | null = null;
  private chartsByMetric: Map<string, ChartRef[]> | null = null;
  private chartsByTable: Map<string, ChartRef[]> | null = null;
  private visibleConnectionIds: Set<string> | null = null;

  private readonly modelVisibility = new Map<string, boolean>();
  private readonly dashboardVisibility = new Map<string, boolean>();
  private readonly tableVisibility = new Map<string, boolean>();
  private readonly datasetVisibility = new Map<string, boolean>();
  private readonly volumeVisibility = new Map<string, boolean>();

  private readonly nodes = new Map<string, LineageNode>();
  private readonly edges = new Map<string, LineageEdge>();

  constructor(env: Env, ctx: Identity) {
    this.env = env;
    this.ctx = ctx;
    this.orgId = ctx.organizationId ?? ctx.orgId;
    this.assetOrgId = ctx.orgId;
  }

  // -- caches ---------------------------------------------------------------

  private async viewContext(): Promise<ViewContext> {
    if (!this.view) {
      this.view = {
        identity: {
          sub: this.ctx.sub,
          orgId: this.ctx.orgId,
          organizationRole: this.ctx.organizationRole,
          platformRole: this.ctx.platformRole
        }
      };
    }
    return this.view;
  }

  /**
   * All models in the org, indexed by id and by the raw tables they read.
   * Loaded in ONE query because `base_table` can be a SQL expression: SQLite
   * cannot match a table name inside it, so the table -> model edge has to be
   * resolved by parsing every candidate's `base_table` in memory. Model rows
   * per org are a small, bounded set (they are a curated semantic layer, not
   * per-execution history like `queries`).
   */
  private async models(): Promise<ModelIndex> {
    if (this.modelIndex) return this.modelIndex;
    const rows = await this.env.DB.prepare(
      `SELECT id, name, base_table AS baseTable, data_connection_id AS dataConnectionId,
              source, created_by AS createdBy
         FROM semantic_models WHERE org_id = ?`
    )
      .bind(this.orgId)
      .all<{ id: string; name: string; baseTable: string; dataConnectionId: string; source: string; createdBy: string }>();

    const index: ModelIndex = { byId: new Map(), modelsByTable: new Map(), connectionsByTable: new Map() };
    for (const row of rows.results) {
      const entry: ModelEntry = {
        id: row.id,
        name: row.name,
        baseTable: row.baseTable,
        dataConnectionId: row.dataConnectionId,
        source: normalizeSource(row.source),
        createdBy: row.createdBy,
        tableRefs: baseTableRefs(row.baseTable)
      };
      index.byId.set(entry.id, entry);
      for (const ref of entry.tableRefs) {
        const models = index.modelsByTable.get(ref);
        if (models) models.push(entry.id);
        else index.modelsByTable.set(ref, [entry.id]);
        const connections = index.connectionsByTable.get(ref);
        if (connections) {
          if (!connections.includes(entry.dataConnectionId)) connections.push(entry.dataConnectionId);
        } else {
          index.connectionsByTable.set(ref, [entry.dataConnectionId]);
        }
      }
    }
    this.modelIndex = index;
    return index;
  }

  /**
   * metricId -> charts rendering it, from `charts.metric_refs_json`. One query,
   * then a JSON parse per row: the metric id lives inside a JSON object, so it
   * cannot be resolved with an indexed SQL predicate (and a LIKE against the
   * raw column would match a substring of an unrelated id). Restricted to the
   * actor's own charts up front, so an invisible chart is never even loaded.
   */
  private async metricCharts(): Promise<Map<string, ChartRef[]>> {
    if (this.chartsByMetric) return this.chartsByMetric;
    const rows = await this.env.DB.prepare(
      `SELECT id, title, metric_refs_json AS metricRefsJson
         FROM charts
        WHERE org_id = ? AND created_by = ? AND metric_refs_json IS NOT NULL`
    )
      .bind(this.assetOrgId, this.ctx.sub)
      .all<{ id: string; title: string; metricRefsJson: string | null }>();

    const map = new Map<string, ChartRef[]>();
    for (const row of rows.results) {
      const metricId = metricIdFromRefs(row.metricRefsJson);
      if (!metricId) continue;
      const list = map.get(metricId);
      if (list) list.push({ id: row.id, title: row.title });
      else map.set(metricId, [{ id: row.id, title: row.title }]);
    }
    this.chartsByMetric = map;
    return map;
  }

  /**
   * table ref -> charts reading that table directly, i.e. the render_chart /
   * run_select_query charts that carry only a `query_id`. Driven off `charts`
   * (a modest table) joined to its query, never off `queries` (which grows with
   * every execution).
   *
   * `metric_refs_json IS NULL` is what makes this the *direct* edge: a
   * metric-backed chart also stores the generated metric query in `query_id`,
   * and that query's `table_refs_json` contains the model's base table too — so
   * without this filter every metric-backed chart would also sprout a spurious
   * table -> chart edge that short-circuits its own model/metric path.
   */
  private async tableCharts(): Promise<Map<string, ChartRef[]>> {
    if (this.chartsByTable) return this.chartsByTable;
    const rows = await this.env.DB.prepare(
      `SELECT c.id AS id, c.title AS title, q.table_refs_json AS tableRefsJson
         FROM charts c
         JOIN queries q ON q.id = c.query_id
        WHERE c.org_id = ? AND c.created_by = ? AND c.metric_refs_json IS NULL`
    )
      .bind(this.assetOrgId, this.ctx.sub)
      .all<{ id: string; title: string; tableRefsJson: string | null }>();

    const map = new Map<string, ChartRef[]>();
    for (const row of rows.results) {
      for (const raw of safeJsonArray(row.tableRefsJson)) {
        if (typeof raw !== 'string') continue;
        const ref = normalizeTableRef(raw);
        if (!ref) continue;
        const list = map.get(ref);
        if (list) {
          if (!list.some((c) => c.id === row.id)) list.push({ id: row.id, title: row.title });
        } else {
          map.set(ref, [{ id: row.id, title: row.title }]);
        }
      }
    }
    this.chartsByTable = map;
    return map;
  }

  private async visibleConnections(): Promise<Set<string>> {
    if (!this.visibleConnectionIds) {
      const { visible } = await listVisibleDataConnections(this.env, this.ctx);
      this.visibleConnectionIds = new Set(visible.map((row) => row.id));
    }
    return this.visibleConnectionIds;
  }

  // -- visibility -----------------------------------------------------------

  /**
   * Batch-resolve model visibility with one `resource_permissions IN (...)`
   * query for every unresolved id. Same rule as listModels: canView, and a
   * creator-only fallback when the permission row is somehow missing so a
   * stray model can never leak past its owner.
   */
  private async resolveModelVisibility(ids: string[]): Promise<void> {
    const pending = [...new Set(ids)].filter((id) => !this.modelVisibility.has(id));
    if (pending.length === 0) return;
    const index = await this.models();
    const view = await this.viewContext();
    const rpById = await this.resourcePermissions('semantic_model', pending);
    for (const id of pending) {
      const entry = index.byId.get(id);
      if (!entry) {
        this.modelVisibility.set(id, false);
        continue;
      }
      const rp = rpById.get(id);
      this.modelVisibility.set(id, rp ? canView(view, rp) : entry.createdBy === this.ctx.sub);
    }
  }

  /**
   * Batch-resolve dashboard visibility. Mirrors listDashboards: canView on the
   * dashboard's permission row, falling back to owner-only when there is no
   * row — agent-created dashboards (handleChartAsset) never get one, and
   * `loadVisibleDashboard` would 404 them even for their owner, so the fallback
   * is what keeps centre and neighbour judgements identical.
   */
  private async resolveDashboardVisibility(ids: string[]): Promise<void> {
    const pending = [...new Set(ids)].filter((id) => !this.dashboardVisibility.has(id));
    if (pending.length === 0) return;
    const view = await this.viewContext();
    const rpById = await this.resourcePermissions('dashboard', pending);
    const rows = await this.env.DB.prepare(
      `SELECT id, user_id AS userId FROM dashboards WHERE org_id = ? AND id IN (${placeholders(pending.length)})`
    )
      .bind(this.orgId, ...pending)
      .all<{ id: string; userId: string }>();
    const ownerById = new Map(rows.results.map((row) => [row.id, row.userId]));
    for (const id of pending) {
      const owner = ownerById.get(id);
      if (owner === undefined) {
        this.dashboardVisibility.set(id, false);
        continue;
      }
      const rp = rpById.get(id);
      this.dashboardVisibility.set(id, rp ? canView(view, rp) : owner === this.ctx.sub);
    }
  }

  /**
   * Batch-resolve raw-table visibility through the `data_connections` the table
   * is known to belong to.
   *
   * A physical table is not a row in D1 — the only recorded binding between a
   * table and a connection is `semantic_models.data_connection_id`. So: if any
   * model reads this table, the table is visible when at least one of those
   * connections is visible. If no model reads it (the table is only known from
   * a `queries.table_refs_json` entry, which carries no connection id), we fall
   * back to "the actor can see at least one connection in this org". That is
   * not a leak: the table reference was supplied by the caller, so nothing is
   * disclosed by acknowledging it, and every neighbour still faces its own
   * check.
   */
  private async resolveTableVisibility(refs: string[]): Promise<void> {
    const pending = [...new Set(refs)].filter((ref) => !this.tableVisibility.has(ref));
    if (pending.length === 0) return;
    const index = await this.models();
    const visibleConnections = await this.visibleConnections();
    for (const ref of pending) {
      const connections = index.connectionsByTable.get(ref) ?? [];
      this.tableVisibility.set(
        ref,
        connections.length > 0
          ? connections.some((id) => visibleConnections.has(id))
          : visibleConnections.size > 0
      );
    }
  }

  /**
   * Dataset neighbours resolve through the same org-scoped visibility gate
   * as the dataset endpoints (loadVisibleDataset), one row at a time —
   * frontier groups are small and correctness outranks batching here.
   */
  private async resolveDatasetVisibility(ids: string[]): Promise<void> {
    const pending = [...new Set(ids)].filter((id) => !this.datasetVisibility.has(id));
    for (const id of pending) {
      this.datasetVisibility.set(id, (await loadVisibleDataset(this.env, this.ctx, id)) !== null);
    }
  }

  /** Volume files are per-user assets (org + user scope, like the files endpoints). */
  private async resolveVolumeVisibility(ids: string[]): Promise<void> {
    const pending = [...new Set(ids)].filter((id) => !this.volumeVisibility.has(id));
    if (pending.length === 0) return;
    const rows = await this.env.DB.prepare(
      `SELECT id FROM agent_uploads WHERE id IN (${placeholders(pending.length)}) AND org_id IN (?, ?) AND user_id = ? AND superseded_by IS NULL`
    )
      .bind(...pending, ...uploadOwnerOrgIds(this.ctx), this.ctx.sub)
      .all<{ id: string }>();
    const seen = new Set(rows.results.map((r) => r.id));
    for (const id of pending) this.volumeVisibility.set(id, seen.has(id));
  }

  private async resourcePermissions(
    resourceType: 'semantic_model' | 'dashboard',
    ids: string[]
  ): Promise<Map<string, ResourcePermission>> {
    const map = new Map<string, ResourcePermission>();
    if (ids.length === 0) return map;
    const rows = await this.env.DB.prepare(
      `SELECT id, resource_type AS resourceType, resource_id AS resourceId, org_id AS orgId,
              owner_user_id AS ownerUserId, scope,
              shared_with_users AS sharedWithUsers,
              promoted_by AS promotedBy, promoted_at AS promotedAt,
              created_at AS createdAt, updated_at AS updatedAt
         FROM resource_permissions
        WHERE resource_type = ? AND resource_id IN (${placeholders(ids.length)})`
    )
      .bind(resourceType, ...ids)
      .all<{
        id: string;
        resourceType: ResourcePermission['resourceType'];
        resourceId: string;
        orgId: string;
        ownerUserId: string;
        scope: ResourcePermission['scope'];
        sharedWithUsers: string;
        promotedBy: string | null;
        promotedAt: string | null;
        createdAt: string;
        updatedAt: string;
      }>();
    for (const row of rows.results) {
      if (row.orgId !== this.orgId) continue;
      map.set(row.resourceId, {
        id: row.id,
        resourceType: row.resourceType,
        resourceId: row.resourceId,
        orgId: row.orgId,
        ownerUserId: row.ownerUserId,
        scope: row.scope,
        sharedWithUsers: safeJsonArray(row.sharedWithUsers).filter((v): v is string => typeof v === 'string'),
        promotedBy: row.promotedBy,
        promotedAt: row.promotedAt,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt
      });
    }
    return map;
  }

  /**
   * Drop every neighbour the actor may not see, resolving each resource type in
   * one batch. Chart neighbours need no pass here: every chart query above is
   * already constrained to `created_by = ctx.sub`, so an invisible chart never
   * enters the candidate set in the first place.
   */
  private async visibleNeighbors(neighbors: Neighbor[]): Promise<Neighbor[]> {
    if (neighbors.length === 0) return [];
    await this.resolveModelVisibility([
      ...neighbors.filter((n) => n.type === 'model').map((n) => n.id),
      ...neighbors.filter((n) => n.type === 'metric' && n.ownerModelId).map((n) => n.ownerModelId as string)
    ]);
    await this.resolveDashboardVisibility(neighbors.filter((n) => n.type === 'dashboard').map((n) => n.id));
    await this.resolveTableVisibility(neighbors.filter((n) => n.type === 'table').map((n) => n.id));
    await this.resolveDatasetVisibility(neighbors.filter((n) => n.type === 'dataset').map((n) => n.id));
    await this.resolveVolumeVisibility(neighbors.filter((n) => n.type === 'volume').map((n) => n.id));

    return neighbors.filter((n) => {
      switch (n.type) {
        case 'model':
          return this.modelVisibility.get(n.id) === true;
        case 'metric':
          return Boolean(n.ownerModelId) && this.modelVisibility.get(n.ownerModelId as string) === true;
        case 'dashboard':
          return this.dashboardVisibility.get(n.id) === true;
        case 'table':
          return this.tableVisibility.get(n.id) === true;
        case 'dataset':
          return this.datasetVisibility.get(n.id) === true;
        case 'volume':
          return this.volumeVisibility.get(n.id) === true;
        case 'chart':
          return true;
      }
    });
  }

  // -- edge resolution (one batched query per frontier group) ---------------

  private async expand(frontier: Frontier[]): Promise<Neighbor[]> {
    const groups = new Map<string, Frontier[]>();
    for (const entry of frontier) {
      const key = `${entry.type}|${entry.dir}`;
      const group = groups.get(key);
      if (group) group.push(entry);
      else groups.set(key, [entry]);
    }
    const neighbors: Neighbor[] = [];
    for (const group of groups.values()) {
      neighbors.push(...(await this.expandGroup(group[0].type, group[0].dir, [...new Set(group.map((g) => g.id))])));
    }
    return neighbors;
  }

  private async expandGroup(type: LineageResourceType, dir: Dir, ids: string[]): Promise<Neighbor[]> {
    if (ids.length === 0) return [];
    if (dir === 'downstream') {
      switch (type) {
        case 'table':
          return [...(await this.modelsForTables(ids)), ...(await this.chartsForTables(ids))];
        case 'model':
          return this.metricsForModels(ids);
        case 'metric':
          return this.chartsForMetrics(ids);
        case 'chart':
          return this.dashboardsForCharts(ids);
        case 'dashboard':
          // A dashboard is the end of the line: nothing consumes it.
          return [];
        case 'dataset':
          return this.modelsForDatasets(ids);
        case 'volume':
          return [...(await this.datasetsForUploads(ids)), ...(await this.modelsForUploadSlugs(ids))];
      }
    }
    switch (type) {
      case 'table':
        // The raw table is the top of the graph. Going further up would mean
        // ETL / ingestion lineage, which is explicitly out of scope.
        return [];
      case 'model':
        return this.tablesForModels(ids);
      case 'metric':
        return this.modelsForMetrics(ids);
      case 'chart':
        return this.upstreamOfCharts(ids);
      case 'dashboard':
        return this.chartsForDashboards(ids);
      case 'dataset':
        return this.datasetsUpstream(ids);
      case 'volume':
        // Raw files are the top of the graph, like raw tables.
        return [];
    }
  }

  private async modelsForTables(refs: string[]): Promise<Neighbor[]> {
    const index = await this.models();
    const neighbors: Neighbor[] = [];
    for (const ref of refs) {
      for (const modelId of index.modelsByTable.get(ref) ?? []) {
        const entry = index.byId.get(modelId);
        if (!entry) continue;
        neighbors.push({
          fromKey: nodeId('table', ref),
          dir: 'downstream',
          type: 'model',
          id: entry.id,
          label: entry.name,
          source: entry.source
        });
      }
    }
    return neighbors;
  }

  private async chartsForTables(refs: string[]): Promise<Neighbor[]> {
    const index = await this.tableCharts();
    const neighbors: Neighbor[] = [];
    for (const ref of refs) {
      for (const chart of index.get(ref) ?? []) {
        neighbors.push({
          fromKey: nodeId('table', ref),
          dir: 'downstream',
          type: 'chart',
          id: chart.id,
          label: chart.title
        });
      }
    }
    return neighbors;
  }

  private async tablesForModels(modelIds: string[]): Promise<Neighbor[]> {
    const index = await this.models();
    const neighbors: Neighbor[] = [];
    for (const modelId of modelIds) {
      const entry = index.byId.get(modelId);
      if (!entry) continue;
      for (const ref of entry.tableRefs) {
        neighbors.push({
          fromKey: nodeId('model', modelId),
          dir: 'upstream',
          type: 'table',
          id: ref,
          label: ref
        });
      }
    }
    return neighbors;
  }

  /**
   * Dataset <-> volume/model edges. Lineage reflects the CURRENT published
   * state only (current_version_id): inputs of purged versions are gone by
   * definition, and walking every historical version would fan out without
   * bound on long-lived datasets.
   */

  private async currentVersionRefs(
    datasetIds: string[]
  ): Promise<Map<string, { name: string; refs: string[] }>> {
    const out = new Map<string, { name: string; refs: string[] }>();
    if (datasetIds.length === 0) return out;
    const rows = await this.env.DB.prepare(
      `SELECT d.id AS id, d.name AS name, v.source_refs_json AS sourceRefs
         FROM workspace_datasets d
         JOIN workspace_dataset_versions v ON v.id = d.current_version_id
        WHERE d.id IN (${placeholders(datasetIds.length)}) AND d.org_id = ? AND d.status = 'ready'`
    )
      .bind(...datasetIds, this.orgId)
      .all<{ id: string; name: string; sourceRefs: string }>();
    for (const row of rows.results) {
      let refs: string[] = [];
      try {
        const parsed = parseSources(JSON.parse(row.sourceRefs));
        if (parsed) {
          refs = parsed.map((r) =>
            r.kind === 'upload' ? `upload:${r.fileId}` : `dataset:${r.datasetId}:${r.versionId}`
          );
        }
      } catch {
        refs = [];
      }
      out.set(row.id, { name: row.name, refs });
    }
    return out;
  }

  /** compact(id) mirrors the SLayer table alias in datasets.ts (`ds_<hex>_v<N>`). */
  private datasetVersionRef(datasetId: string, versionNumber: number): string {
    return `ds_${datasetId.replace(/-/g, '')}_v${versionNumber}`;
  }

  private async datasetsUpstream(datasetIds: string[]): Promise<Neighbor[]> {
    const current = await this.currentVersionRefs(datasetIds);
    // Names for dataset_version neighbours (labels, not ids).
    const versionDatasetIds = new Set<string>();
    for (const { refs } of current.values()) {
      for (const ref of refs) {
        if (ref.startsWith('dataset:')) versionDatasetIds.add(ref.split(':')[1]!);
      }
    }
    const names = new Map<string, string>();
    if (versionDatasetIds.size > 0) {
      const rows = await this.env.DB.prepare(
        `SELECT id, name FROM workspace_datasets WHERE id IN (${placeholders(versionDatasetIds.size)}) AND org_id = ?`
      )
        .bind(...versionDatasetIds, this.orgId)
        .all<{ id: string; name: string }>();
      for (const row of rows.results) names.set(row.id, row.name);
    }
    const neighbors: Neighbor[] = [];
    for (const datasetId of datasetIds) {
      const entry = current.get(datasetId);
      if (!entry) continue;
      for (const ref of entry.refs) {
        if (ref.startsWith('upload:')) {
          const fileId = ref.slice('upload:'.length);
          neighbors.push({
            fromKey: nodeId('dataset', datasetId),
            dir: 'upstream',
            type: 'volume',
            id: fileId,
            label: fileId
          });
        } else if (ref.startsWith('dataset:')) {
          const sourceId = ref.split(':')[1]!;
          neighbors.push({
            fromKey: nodeId('dataset', datasetId),
            dir: 'upstream',
            type: 'dataset',
            id: sourceId,
            label: names.get(sourceId) ?? sourceId
          });
        }
      }
    }
    return neighbors;
  }

  private async modelsForDatasets(datasetIds: string[]): Promise<Neighbor[]> {
    if (datasetIds.length === 0) return [];
    const versions = await this.env.DB.prepare(
      `SELECT dataset_id AS datasetId, version_number AS versionNumber
         FROM workspace_dataset_versions
        WHERE dataset_id IN (${placeholders(datasetIds.length)}) AND org_id = ? AND status = 'ready'`
    )
      .bind(...datasetIds, this.orgId)
      .all<{ datasetId: string; versionNumber: number }>();
    const index = await this.models();
    const neighbors: Neighbor[] = [];
    for (const row of versions.results) {
      const ref = this.datasetVersionRef(row.datasetId, row.versionNumber);
      for (const modelId of index.modelsByTable.get(ref) ?? []) {
        const entry = index.byId.get(modelId);
        if (!entry) continue;
        neighbors.push({
          fromKey: nodeId('dataset', row.datasetId),
          dir: 'downstream',
          type: 'model',
          id: entry.id,
          label: entry.name,
          source: entry.source
        });
      }
    }
    return neighbors;
  }

  private async datasetsForUploads(fileIds: string[]): Promise<Neighbor[]> {
    if (fileIds.length === 0) return [];
    const wanted = new Set(fileIds);
    const datasets = await listVisibleDatasets(this.env, this.ctx);
    const neighbors: Neighbor[] = [];
    for (const ds of datasets) {
      if (!ds.current_version_id) continue;
      const version = await this.env.DB.prepare(
        'SELECT source_refs_json AS sourceRefs FROM workspace_dataset_versions WHERE id = ? AND dataset_id = ? LIMIT 1'
      )
        .bind(ds.current_version_id, ds.id)
        .first<{ sourceRefs: string }>();
      if (!version) continue;
      let hits: string[] = [];
      try {
        const parsed = parseSources(JSON.parse(version.sourceRefs));
        hits = (parsed ?? [])
          .filter((r) => r.kind === 'upload' && wanted.has(r.fileId))
          .map((r) => (r.kind === 'upload' ? r.fileId : ''));
      } catch {
        hits = [];
      }
      for (const fileId of hits) {
        neighbors.push({
          fromKey: nodeId('volume', fileId),
          dir: 'downstream',
          type: 'dataset',
          id: ds.id,
          label: ds.name
        });
      }
    }
    return neighbors;
  }

  private async modelsForUploadSlugs(fileIds: string[]): Promise<Neighbor[]> {
    if (fileIds.length === 0) return [];
    const rows = await this.env.DB.prepare(
      `SELECT id, table_slug AS tableSlug FROM agent_uploads WHERE id IN (${placeholders(fileIds.length)})`
    )
      .bind(...fileIds)
      .all<{ id: string; tableSlug: string | null }>();
    const index = await this.models();
    const neighbors: Neighbor[] = [];
    for (const row of rows.results) {
      if (!row.tableSlug) continue;
      for (const modelId of index.modelsByTable.get(row.tableSlug) ?? []) {
        const entry = index.byId.get(modelId);
        if (!entry) continue;
        neighbors.push({
          fromKey: nodeId('volume', row.id),
          dir: 'downstream',
          type: 'model',
          id: entry.id,
          label: entry.name,
          source: entry.source
        });
      }
    }
    return neighbors;
  }

  private async metricsForModels(modelIds: string[]): Promise<Neighbor[]> {
    const rows = await this.env.DB.prepare(
      `SELECT id, name, model_id AS modelId, source
         FROM metrics WHERE org_id = ? AND model_id IN (${placeholders(modelIds.length)})`
    )
      .bind(this.orgId, ...modelIds)
      .all<{ id: string; name: string; modelId: string; source: string }>();
    return rows.results.map((row) => ({
      fromKey: nodeId('model', row.modelId),
      dir: 'downstream' as const,
      type: 'metric' as const,
      id: row.id,
      label: row.name,
      source: normalizeSource(row.source),
      ownerModelId: row.modelId
    }));
  }

  private async modelsForMetrics(metricIds: string[]): Promise<Neighbor[]> {
    const rows = await this.env.DB.prepare(
      `SELECT id, model_id AS modelId
         FROM metrics WHERE org_id = ? AND id IN (${placeholders(metricIds.length)})`
    )
      .bind(this.orgId, ...metricIds)
      .all<{ id: string; modelId: string }>();
    const index = await this.models();
    const neighbors: Neighbor[] = [];
    for (const row of rows.results) {
      const entry = index.byId.get(row.modelId);
      if (!entry) continue;
      neighbors.push({
        fromKey: nodeId('metric', row.id),
        dir: 'upstream',
        type: 'model',
        id: entry.id,
        label: entry.name,
        source: entry.source
      });
    }
    return neighbors;
  }

  private async chartsForMetrics(metricIds: string[]): Promise<Neighbor[]> {
    const index = await this.metricCharts();
    const neighbors: Neighbor[] = [];
    for (const metricId of metricIds) {
      for (const chart of index.get(metricId) ?? []) {
        neighbors.push({
          fromKey: nodeId('metric', metricId),
          dir: 'downstream',
          type: 'chart',
          id: chart.id,
          label: chart.title
        });
      }
    }
    return neighbors;
  }

  /**
   * A chart's upstream: its metric when it is metric-backed, otherwise the raw
   * tables of its `query_id` (the render_chart / run_select_query direct path).
   * Two batched follow-up queries at most, regardless of frontier size.
   */
  private async upstreamOfCharts(chartIds: string[]): Promise<Neighbor[]> {
    const rows = await this.env.DB.prepare(
      `SELECT id, metric_refs_json AS metricRefsJson, query_id AS queryId
         FROM charts
        WHERE org_id = ? AND created_by = ? AND id IN (${placeholders(chartIds.length)})`
    )
      .bind(this.assetOrgId, this.ctx.sub, ...chartIds)
      .all<{ id: string; metricRefsJson: string | null; queryId: string | null }>();

    const metricIdByChart = new Map<string, string>();
    const queryIdByChart = new Map<string, string>();
    for (const row of rows.results) {
      const metricId = metricIdFromRefs(row.metricRefsJson);
      if (metricId) metricIdByChart.set(row.id, metricId);
      else if (row.queryId) queryIdByChart.set(row.id, row.queryId);
    }

    const neighbors: Neighbor[] = [];

    const metricIds = [...new Set(metricIdByChart.values())];
    if (metricIds.length > 0) {
      const metricRows = await this.env.DB.prepare(
        `SELECT id, name, model_id AS modelId, source
           FROM metrics WHERE org_id = ? AND id IN (${placeholders(metricIds.length)})`
      )
        .bind(this.orgId, ...metricIds)
        .all<{ id: string; name: string; modelId: string; source: string }>();
      const metricById = new Map(metricRows.results.map((row) => [row.id, row]));
      for (const [chartId, metricId] of metricIdByChart) {
        const metric = metricById.get(metricId);
        if (!metric) continue;
        neighbors.push({
          fromKey: nodeId('chart', chartId),
          dir: 'upstream',
          type: 'metric',
          id: metric.id,
          label: metric.name,
          source: normalizeSource(metric.source),
          ownerModelId: metric.modelId
        });
      }
    }

    const queryIds = [...new Set(queryIdByChart.values())];
    if (queryIds.length > 0) {
      const queryRows = await this.env.DB.prepare(
        `SELECT id, table_refs_json AS tableRefsJson
           FROM queries WHERE org_id = ? AND id IN (${placeholders(queryIds.length)})`
      )
        .bind(this.assetOrgId, ...queryIds)
        .all<{ id: string; tableRefsJson: string | null }>();
      const refsByQuery = new Map(
        queryRows.results.map((row) => [
          row.id,
          [...new Set(safeJsonArray(row.tableRefsJson).filter((v): v is string => typeof v === 'string').map(normalizeTableRef))].filter(Boolean)
        ])
      );
      for (const [chartId, queryId] of queryIdByChart) {
        for (const ref of refsByQuery.get(queryId) ?? []) {
          neighbors.push({
            fromKey: nodeId('chart', chartId),
            dir: 'upstream',
            type: 'table',
            id: ref,
            label: ref
          });
        }
      }
    }

    return neighbors;
  }

  /**
   * Dashboards displaying any of these charts. `dashboard_charts.chart_id` is
   * the modern link and `dashboard_chart_assets` the many-to-many one; a chart
   * can be recorded in either, so both are unioned in a single statement.
   */
  private async dashboardsForCharts(chartIds: string[]): Promise<Neighbor[]> {
    const list = placeholders(chartIds.length);
    const rows = await this.env.DB.prepare(
      `SELECT dc.chart_id AS chartId, d.id AS dashboardId, d.title AS title
         FROM dashboard_charts dc
         JOIN dashboards d ON d.id = dc.dashboard_id
        WHERE d.org_id = ? AND dc.chart_id IN (${list})
       UNION
       SELECT dca.chart_id AS chartId, d.id AS dashboardId, d.title AS title
         FROM dashboard_chart_assets dca
         JOIN dashboards d ON d.id = dca.dashboard_id
        WHERE d.org_id = ? AND dca.chart_id IN (${list})`
    )
      .bind(this.orgId, ...chartIds, this.orgId, ...chartIds)
      .all<{ chartId: string; dashboardId: string; title: string }>();
    return rows.results.map((row) => ({
      fromKey: nodeId('chart', row.chartId),
      dir: 'downstream' as const,
      type: 'dashboard' as const,
      id: row.dashboardId,
      label: row.title
    }));
  }

  private async chartsForDashboards(dashboardIds: string[]): Promise<Neighbor[]> {
    const list = placeholders(dashboardIds.length);
    const rows = await this.env.DB.prepare(
      `SELECT dc.dashboard_id AS dashboardId, c.id AS chartId, c.title AS title
         FROM dashboard_charts dc
         JOIN charts c ON c.id = dc.chart_id
        WHERE dc.dashboard_id IN (${list}) AND c.org_id = ? AND c.created_by = ?
       UNION
       SELECT dca.dashboard_id AS dashboardId, c.id AS chartId, c.title AS title
         FROM dashboard_chart_assets dca
         JOIN charts c ON c.id = dca.chart_id
        WHERE dca.dashboard_id IN (${list}) AND c.org_id = ? AND c.created_by = ?`
    )
      .bind(...dashboardIds, this.assetOrgId, this.ctx.sub, ...dashboardIds, this.assetOrgId, this.ctx.sub)
      .all<{ dashboardId: string; chartId: string; title: string }>();
    return rows.results.map((row) => ({
      fromKey: nodeId('dashboard', row.dashboardId),
      dir: 'upstream' as const,
      type: 'chart' as const,
      id: row.chartId,
      label: row.title
    }));
  }

  // -- centre ---------------------------------------------------------------

  /**
   * Resolve + authorize the centre node. Returns a 404 Response both when the
   * resource does not exist and when the actor may not see it, so the endpoint
   * cannot be used to probe for the existence of someone else's resource.
   */
  async loadCenter(type: LineageResourceType, id: string): Promise<LineageNode | Response> {
    switch (type) {
      case 'model': {
        const loaded = await loadVisibleModel(this.env, this.ctx, id);
        if (loaded instanceof Response) return loaded;
        this.modelVisibility.set(id, true);
        return { id: nodeId('model', id), type, label: loaded.row.name, source: normalizeSource(loaded.row.source), isCenter: true, isBoundary: false };
      }
      case 'metric': {
        const loaded = await loadVisibleMetric(this.env, this.ctx, id);
        if (loaded instanceof Response) return loaded;
        this.modelVisibility.set(loaded.row.model_id, true);
        return { id: nodeId('metric', id), type, label: loaded.row.name, source: normalizeSource(loaded.row.source), isCenter: true, isBoundary: false };
      }
      case 'chart': {
        const row = await this.env.DB.prepare(
          'SELECT id, title FROM charts WHERE id = ? AND org_id = ? AND created_by = ? LIMIT 1'
        )
          .bind(id, this.assetOrgId, this.ctx.sub)
          .first<{ id: string; title: string }>();
        if (!row) return failure('Chart not found.', 404);
        return { id: nodeId('chart', id), type, label: row.title, isCenter: true, isBoundary: false };
      }
      case 'dashboard': {
        const row = await this.env.DB.prepare('SELECT id, title FROM dashboards WHERE id = ? AND org_id = ? LIMIT 1')
          .bind(id, this.orgId)
          .first<{ id: string; title: string }>();
        if (!row) return failure('Dashboard not found.', 404);
        await this.resolveDashboardVisibility([id]);
        if (this.dashboardVisibility.get(id) !== true) return failure('Dashboard not found.', 404);
        return { id: nodeId('dashboard', id), type, label: row.title, isCenter: true, isBoundary: false };
      }
      case 'table': {
        await this.resolveTableVisibility([id]);
        if (this.tableVisibility.get(id) !== true) return failure('Table not found.', 404);
        return { id: nodeId('table', id), type, label: id, isCenter: true, isBoundary: false };
      }
      case 'dataset': {
        const dataset = await loadVisibleDataset(this.env, this.ctx, id);
        if (!dataset) return failure('Dataset not found.', 404);
        this.datasetVisibility.set(id, true);
        return { id: nodeId('dataset', id), type, label: dataset.name, isCenter: true, isBoundary: false };
      }
      case 'volume': {
        await this.resolveVolumeVisibility([id]);
        if (this.volumeVisibility.get(id) !== true) return failure('File not found.', 404);
        const row = await this.env.DB.prepare(
          'SELECT name FROM agent_uploads WHERE id = ? LIMIT 1'
        ).bind(id).first<{ name: string }>();
        return { id: nodeId('volume', id), type, label: row?.name ?? id, isCenter: true, isBoundary: false };
      }
    }
  }

  // -- traversal ------------------------------------------------------------

  async run(center: LineageNode, direction: LineageDirection, depth: number): Promise<{ nodes: LineageNode[]; edges: LineageEdge[] }> {
    this.nodes.set(center.id, center);

    const centerType = center.type;
    const centerId = center.id.slice(centerType.length + 1);
    const dirs: Dir[] = direction === 'both' ? ['upstream', 'downstream'] : [direction];

    let frontier: Frontier[] = dirs.map((dir) => ({ key: center.id, type: centerType, id: centerId, dir }));

    for (let hop = 0; hop < depth && frontier.length > 0; hop += 1) {
      const visible = await this.visibleNeighbors(await this.expand(frontier));
      const next: Frontier[] = [];
      const queued = new Set<string>();
      for (const neighbor of visible) {
        const key = nodeId(neighbor.type, neighbor.id);
        if (key === neighbor.fromKey) continue; // a model whose base_table is itself, etc.
        this.addEdge(neighbor.dir, neighbor.fromKey, key);
        if (!this.nodes.has(key)) {
          this.nodes.set(key, {
            id: key,
            type: neighbor.type,
            label: neighbor.label,
            ...(neighbor.source ? { source: neighbor.source } : {}),
            isCenter: false,
            isBoundary: false
          });
        }
        // Re-queueing an already-known node would walk the same subtree twice;
        // its edges are recorded above either way.
        const queueKey = `${key}|${neighbor.dir}`;
        if (!queued.has(queueKey) && !this.visited.has(queueKey)) {
          queued.add(queueKey);
          next.push({ key, type: neighbor.type, id: neighbor.id, dir: neighbor.dir });
        }
      }
      for (const entry of frontier) this.visited.add(`${entry.key}|${entry.dir}`);
      frontier = next;
    }

    // Anything still queued when the depth budget ran out sits on the edge of
    // the subgraph. Probe one more hop (batched, exactly like a real hop) and
    // flag the nodes that would actually reveal something new, so the frontend
    // only offers "expand" where expanding pays off.
    if (frontier.length > 0) {
      const beyond = await this.visibleNeighbors(await this.expand(frontier));
      const revealing = new Set<string>();
      for (const neighbor of beyond) {
        const key = nodeId(neighbor.type, neighbor.id);
        if (!this.nodes.has(key)) revealing.add(neighbor.fromKey);
      }
      for (const entry of frontier) {
        if (!revealing.has(entry.key)) continue;
        const node = this.nodes.get(entry.key);
        if (node) node.isBoundary = true;
      }
    }

    return { nodes: [...this.nodes.values()], edges: [...this.edges.values()] };
  }

  private readonly visited = new Set<string>();

  /** Edges always point upstream -> downstream, whichever way we walked them. */
  private addEdge(dir: Dir, currentKey: string, neighborKey: string): void {
    const from = dir === 'downstream' ? currentKey : neighborKey;
    const to = dir === 'downstream' ? neighborKey : currentKey;
    const id = `${from}->${to}`;
    if (!this.edges.has(id)) this.edges.set(id, { id, from, to });
  }
}

// ---------------------------------------------------------------------------
// Routing entry point
// ---------------------------------------------------------------------------

/** Clamp rather than reject: see the depth note in the file header. */
function parseDepth(raw: string | null): number {
  const parsed = Number.parseInt(raw ?? '', 10);
  if (!Number.isFinite(parsed)) return DEFAULT_DEPTH;
  return Math.min(MAX_DEPTH, Math.max(MIN_DEPTH, parsed));
}

export async function handleLineage(env: Env, ctx: Identity, request: Request, url: URL): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  const resourceType = url.searchParams.get('resourceType') ?? '';
  const rawResourceId = url.searchParams.get('resourceId') ?? '';
  const rawDirection = url.searchParams.get('direction') ?? 'both';

  if (!RESOURCE_TYPES.has(resourceType)) {
    return failure('resourceType must be one of table, model, metric, chart, dashboard.', 400);
  }
  if (!DIRECTIONS.has(rawDirection)) {
    return failure('direction must be one of upstream, downstream, both.', 400);
  }
  const type = resourceType as LineageResourceType;
  const direction = rawDirection as LineageDirection;

  // A `table` resourceId is a table-reference string ("db.table"), not a
  // primary key, because a raw table is a physical table behind a
  // data_connection rather than a row in one of our tables.
  const resourceId = type === 'table' ? normalizeTableRef(rawResourceId) : rawResourceId.trim();
  if (!resourceId) return failure('resourceId is required.', 400);

  const depth = parseDepth(url.searchParams.get('depth'));

  const scan = new LineageScan(env, ctx);
  const center = await scan.loadCenter(type, resourceId);
  if (center instanceof Response) return center;

  const { nodes, edges } = await scan.run(center, direction, depth);
  return json({ success: true, data: { nodes, edges } });
}
