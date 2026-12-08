import { requireMfaComplianceForActiveOrg } from '../auth/mfa-enforcement';
import {
  listVisibleDataConnections,
  queryConnectorMetadata,
  type Connection,
  type DataConnectionCandidate
} from '../connectors/connector';
import { failure, json } from '../lib/http';
import { formatFqn } from '../lib/catalog-fqn';
import type { Env, Identity } from '../types';
import { listVisibleDatasets } from './datasets';
import { listVisibleMetricRows } from './metrics';
import { listVisibleModelRows } from './semantic-models';
import { uploadOwnerOrgIds } from './upload-scope';

// Unified catalog (Databricks-style three-level namespace):
//
//   <connection>.<db>[.<schema>].<table>   foreign tables, read-only passthrough
//   chainlake.datasets.<dataset>            managed tables (workspace datasets)
//   chainlake.metrics.<model|metric>        semantic objects
//   volume.<folder_path>.<file>             R2 files as volume objects
//
// P0 is aggregation-only: no new tables, no caching. Metadata fans out to
// the existing list/metadata paths with hard caps (see *_CAP below); the
// heavy levels (foreign tables, volume files in the tree) stay lazy and
// keep flowing through the existing explorer/files endpoints. The console
// renders `objects: null` + `lazy: true` as an expander affordance.

// --- bounds: keep one search/tree call from fanning out without limit ---
const MAX_CONNECTIONS = 8;
const MAX_DBS_PER_CONNECTION = 10;
const MAX_SCHEMAS_PER_DB = 10;
const MAX_TABLES_PER_SCOPE = 100;
const MAX_SCANNED_TABLES = 2000;
const DEFAULT_SEARCH_LIMIT = 50;
const MAX_SEARCH_LIMIT = 200;

export type CatalogObjectKind =
  | 'catalog'
  | 'schema'
  | 'table'
  | 'view'
  | 'volume'
  | 'model'
  | 'metric';

export interface CatalogItem {
  kind: CatalogObjectKind;
  fqn: string;
  catalog: string;
  schema: string | null;
  /** Structured database for foreign tables/views (FQN schema may be `db` or `db.schema`). */
  database: string | null;
  name: string;
  description: string | null;
  owner: string | null;
  updatedAt: string | null;
  source: { type: 'connection' | 'dataset' | 'upload' | 'model' | 'metric'; id: string };
  /** Navigation target for metric items (the owning model). */
  parent?: { type: 'model'; id: string };
  flags: { readOnly: boolean; queryable: boolean };
}

export type CatalogKindFilter = CatalogObjectKind | 'all';

function parseKind(raw: string | null): CatalogKindFilter | null {
  if (raw === null || raw === 'all') return 'all';
  if (
    raw === 'catalog' ||
    raw === 'schema' ||
    raw === 'table' ||
    raw === 'view' ||
    raw === 'volume' ||
    raw === 'model' ||
    raw === 'metric'
  ) {
    return raw;
  }
  return null;
}

function parseLimit(raw: string | null): number {
  const n = Number.parseInt(raw ?? '', 10);
  if (!Number.isFinite(n)) return DEFAULT_SEARCH_LIMIT;
  return Math.min(MAX_SEARCH_LIMIT, Math.max(1, n));
}

function matchesQuery(haystack: string, q: string): boolean {
  return q.length === 0 || haystack.toLowerCase().includes(q);
}

function kindRank(kind: CatalogObjectKind): number {
  switch (kind) {
    case 'catalog': return 0;
    case 'schema': return 1;
    case 'table': return 2;
    case 'view': return 3;
    case 'volume': return 4;
    case 'model': return 5;
    case 'metric': return 6;
  }
}

function sortItems(items: CatalogItem[], q: string): void {
  items.sort((a, b) => {
    const aPrefix = a.name.toLowerCase().startsWith(q) ? 0 : 1;
    const bPrefix = b.name.toLowerCase().startsWith(q) ? 0 : 1;
    if (aPrefix !== bPrefix) return aPrefix - bPrefix;
    if (kindRank(a.kind) !== kindRank(b.kind)) return kindRank(a.kind) - kindRank(b.kind);
    return a.name.localeCompare(b.name);
  });
}

/** Executable connection handle from a visible candidate row (same mapping
 *  as `getConnectionById`, without a second visibility lookup). */
function toConnection(candidate: DataConnectionCandidate): Connection {
  let config: Record<string, unknown> = {};
  try {
    config = JSON.parse(candidate.config_json || '{}') as Record<string, unknown>;
  } catch {
    config = {};
  }
  return { id: candidate.id, db_type: candidate.db_type, config };
}

async function searchExternalTables(
  env: Env,
  candidates: DataConnectionCandidate[],
  q: string,
  state: { scanned: number; capped: boolean }
): Promise<CatalogItem[]> {
  const items: CatalogItem[] = [];
  const targets = candidates.filter((c) => c.db_type !== 'uploads').slice(0, MAX_CONNECTIONS);
  await Promise.allSettled(
    targets.map(async (candidate) => {
      const conn = toConnection(candidate);
      const tree = await queryConnectorMetadata(env, conn, '/connectors/metadata/tree');
      if (!tree) return;
      const dbs = ((tree.databases as Array<{ name: string; has_schemas?: boolean }>) ?? []).slice(
        0,
        MAX_DBS_PER_CONNECTION
      );
      for (const db of dbs) {
        const scopes: Array<{ db: string; schema: string | null; tables: Array<{ name: string; type?: string }> }> = [];
        if (db.has_schemas === true) {
          const schemasRes = await queryConnectorMetadata(env, conn, '/connectors/metadata/schemas', {
            database: db.name
          });
          const schemas = ((schemasRes?.schemas as string[]) ?? []).slice(0, MAX_SCHEMAS_PER_DB);
          for (const schema of schemas) {
            if (state.scanned >= MAX_SCANNED_TABLES) {
              state.capped = true;
              return;
            }
            const tablesRes = await queryConnectorMetadata(env, conn, '/connectors/metadata/tables', {
              database: db.name,
              schema
            });
            const tables = ((tablesRes?.tables as Array<{ name: string; type?: string }>) ?? []).slice(
              0,
              MAX_TABLES_PER_SCOPE
            );
            state.scanned += tables.length;
            scopes.push({
              db: db.name,
              schema: `${db.name}.${schema}`,
              tables
            });
          }
        } else {
          if (state.scanned >= MAX_SCANNED_TABLES) {
            state.capped = true;
            return;
          }
          const tablesRes = await queryConnectorMetadata(env, conn, '/connectors/metadata/tables', {
            database: db.name,
            schema: ''
          });
          const tables = ((tablesRes?.tables as Array<{ name: string; type?: string }>) ?? []).slice(
            0,
            MAX_TABLES_PER_SCOPE
          );
          state.scanned += tables.length;
          scopes.push({ db: db.name, schema: db.name, tables });
        }
        for (const scope of scopes) {
          for (const table of scope.tables) {
            if (!matchesQuery(table.name, q)) continue;
            const kind: CatalogObjectKind = table.type === 'view' ? 'view' : 'table';
            items.push({
              kind,
              fqn: formatFqn(candidate.name, scope.schema, table.name),
              catalog: candidate.name,
              schema: scope.schema,
              database: scope.db,
              name: table.name,
              description: null,
              owner: null,
              updatedAt: null,
              source: { type: 'connection', id: candidate.id },
              flags: { readOnly: true, queryable: true }
            });
          }
        }
      }
    })
  );
  return items;
}

interface VolumeFileRow {
  id: string;
  name: string;
  mime: string;
  kind: string;
  size_bytes: number;
  created_at: string;
  description: string | null;
  folder_id: string | null;
  storage_key: string;
}

async function folderPathMap(env: Env, orgId: string): Promise<Map<string, string>> {
  const rows = await env.DB.prepare(
    'SELECT id, path FROM volume_folders WHERE org_id = ?'
  ).bind(orgId).all<{ id: string; path: string }>();
  return new Map(rows.results.map((r) => [r.id, r.path]));
}

async function searchVolumeFiles(
  env: Env,
  ctx: Identity,
  orgId: string,
  q: string
): Promise<CatalogItem[]> {
  const orgs = uploadOwnerOrgIds(ctx);
  const now = new Date().toISOString();
  const rows = await env.DB.prepare(
    `SELECT id, name, mime, kind, size_bytes, created_at,
            description, folder_id, storage_key
       FROM agent_uploads
      WHERE org_id IN (?, ?) AND user_id = ? AND superseded_by IS NULL
        AND is_ephemeral = 0 AND (expires_at > ? OR is_ephemeral = 0)
        AND name LIKE ? ESCAPE '\\'
      ORDER BY created_at DESC
      LIMIT 200`
  )
    .bind(orgs[0], orgs[1], ctx.sub, now, `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`)
    .all<VolumeFileRow>();
  const paths = await folderPathMap(env, orgId);
  return rows.results.map((row) => {
    const schema = row.folder_id ? (paths.get(row.folder_id) ?? null) : null;
    const queryable = row.kind === 'table';
    return {
      kind: 'volume' as const,
      fqn: formatFqn('volume', schema, row.name),
      catalog: 'volume',
      database: null,
      schema,
      name: row.name,
      description: row.description,
      // Volume files are per-user assets (org_id + user_id scope).
      owner: ctx.sub,
      updatedAt: row.created_at,
      source: { type: 'upload' as const, id: row.id },
      flags: { readOnly: false, queryable }
    };
  });
}

/** Core search used by both the HTTP handler and the agent tool. */
export async function searchCatalogItems(
  env: Env,
  ctx: Identity,
  q: string,
  kind: CatalogKindFilter,
  limit: number
): Promise<{ items: CatalogItem[]; truncated: boolean }> {
  const want = (k: CatalogObjectKind): boolean => kind === 'all' || kind === k;

  const items: CatalogItem[] = [];
  let truncated = false;
  const state = { scanned: 0, capped: false };

  const { visible: connections } = await listVisibleDataConnections(env, ctx);
  if (want('catalog')) {
    for (const conn of connections) {
      if (conn.db_type === 'uploads') continue;
      if (!matchesQuery(`${conn.name} ${conn.db_type}`, q)) continue;
      items.push({
        kind: 'catalog',
        fqn: conn.name,
        catalog: conn.name,
        database: null,
        schema: null,
        name: conn.name,
        description: `${conn.db_type} connection`,
        owner: conn.created_by,
        updatedAt: null,
        source: { type: 'connection', id: conn.id },
        flags: { readOnly: true, queryable: false }
      });
    }
  }

  if ((want('table') || want('view')) && q.length > 0) {
    items.push(...(await searchExternalTables(env, connections, q, state)));
    truncated = truncated || state.capped;
  }

  if (want('table')) {
    const datasets = await listVisibleDatasets(env, ctx);
    for (const ds of datasets) {
      if (!matchesQuery(ds.name, q)) continue;
      items.push({
        kind: 'table',
        fqn: formatFqn('chainlake', 'datasets', ds.name),
        catalog: 'chainlake',
        database: null,
        schema: 'datasets',
        name: ds.name,
        description: ds.description,
        owner: ds.created_by,
        updatedAt: ds.updated_at,
        source: { type: 'dataset', id: ds.id },
        flags: { readOnly: true, queryable: true }
      });
    }
  }

  if (want('model') || want('metric')) {
    const models = await listVisibleModelRows(env, ctx);
    if (want('model')) {
      for (const entry of models) {
        if (!matchesQuery(entry.row.name, q)) continue;
        items.push({
          kind: 'model',
          fqn: formatFqn('chainlake', 'metrics', entry.row.name),
          catalog: 'chainlake',
          database: null,
          schema: 'metrics',
          name: entry.row.name,
          // Semantic models carry no description column; the base table
          // reference doubles as the informative subtitle in the UI.
          description: `Base table ${entry.row.base_table}`,
          owner: entry.row.created_by,
          updatedAt: entry.row.updated_at,
          source: { type: 'model', id: entry.row.id },
          flags: { readOnly: false, queryable: false }
        });
      }
    }
    if (want('metric')) {
      const metrics = await listVisibleMetricRows(env, ctx);
      const modelName = new Map(models.map((m) => [m.row.id, m.row.name]));
      for (const row of metrics) {
        if (!matchesQuery(`${row.name} ${modelName.get(row.model_id) ?? ''}`, q)) continue;
        items.push({
          kind: 'metric',
          fqn: formatFqn('chainlake', 'metrics', row.name),
          catalog: 'chainlake',
          database: null,
          schema: 'metrics',
          name: row.name,
          description: null,
          owner: row.created_by,
          updatedAt: row.updated_at,
          source: { type: 'metric', id: row.id },
          parent: { type: 'model', id: row.model_id },
          flags: { readOnly: false, queryable: true }
        });
      }
    }
  }

  if (want('volume')) {
    const orgId = ctx.organizationId ?? ctx.orgId;
    items.push(...(await searchVolumeFiles(env, ctx, orgId, q)));
  }

  sortItems(items, q);
  const sliced = items.slice(0, limit);
  if (items.length > limit) truncated = true;
  return { items: sliced, truncated };
}

async function handleSearch(env: Env, ctx: Identity, url: URL): Promise<Response> {
  const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
  const kind = parseKind(url.searchParams.get('kind'));
  if (kind === null) return failure('Invalid catalog kind filter.', 400);
  const limit = parseLimit(url.searchParams.get('limit'));
  const result = await searchCatalogItems(env, ctx, q, kind, limit);
  return json({ success: true, data: result });
}

export interface CatalogTreeObject {
  name: string;
  kind: CatalogObjectKind;
  fqn: string;
  /** Navigation target: the underlying resource id (datasets/models/metrics). */
  source: { type: 'dataset' | 'model' | 'metric'; id: string } | null;
  /** Metric objects point at their owning model for detail navigation. */
  parent?: { type: 'model'; id: string };
}

export interface CatalogTreeSchema {
  name: string;
  /** Null + lazy means the console loads objects on expand (foreign tables). */
  objects: CatalogTreeObject[] | null;
  lazy: boolean;
  /**
   * Structured identity so the console never parses the display `name`
   * (`db` vs `db.schema` flattening, dots in names). Null for system
   * catalog schemas, which the console addresses by kind instead.
   */
  database: string | null;
  schema: string | null;
}

export interface CatalogTreeCatalog {
  name: string;
  kind: 'foreign' | 'system';
  description: string | null;
  connectionId: string | null;
  schemas: CatalogTreeSchema[];
}

async function handleTree(env: Env, ctx: Identity): Promise<Response> {
  const catalogs: CatalogTreeCatalog[] = [];
  const { visible: connections } = await listVisibleDataConnections(env, ctx);

  // System catalog first (Databricks lists alphabetically; ours pins the
  // managed catalogs up top so managed assets are always one glance away).
  const datasets = await listVisibleDatasets(env, ctx);
  const models = await listVisibleModelRows(env, ctx);
  const metrics = await listVisibleMetricRows(env, ctx);
  catalogs.push({
    name: 'chainlake',
    kind: 'system',
    description: 'Managed workspace assets: published datasets and semantic models.',
    connectionId: null,
    schemas: [
      {
        name: 'datasets',
        lazy: false,
        database: null,
        schema: 'datasets',
        objects: datasets.map((ds) => ({
          name: ds.name,
          kind: 'table' as const,
          fqn: formatFqn('chainlake', 'datasets', ds.name),
          source: { type: 'dataset' as const, id: ds.id }
        }))
      },
      {
        name: 'metrics',
        lazy: false,
        database: null,
        schema: 'metrics',
        objects: [
          ...models.map((m) => ({
            name: m.row.name,
            kind: 'model' as const,
            fqn: formatFqn('chainlake', 'metrics', m.row.name),
            source: { type: 'model' as const, id: m.row.id }
          })),
          ...metrics.map((m) => ({
            name: m.name,
            kind: 'metric' as const,
            fqn: formatFqn('chainlake', 'metrics', m.name),
            source: { type: 'metric' as const, id: m.id },
            parent: { type: 'model' as const, id: m.model_id }
          }))
        ]
      }
    ]
  });

  // Volume catalog: folder paths as schemas. Objects stay lazy past a cap
  // (files stream in through the existing files endpoint per folder).
  const orgId = ctx.organizationId ?? ctx.orgId;
  const paths = await folderPathMap(env, orgId);
  const schemas: CatalogTreeSchema[] = [{ name: '', objects: null, lazy: true, database: null, schema: null }];
  for (const path of [...new Set(paths.values())].sort()) {
    schemas.push({ name: path, objects: null, lazy: true, database: null, schema: path });
  }
  catalogs.push({
    name: 'volume',
    kind: 'system',
    description: 'Workspace files (R2) addressed as volume objects.',
    connectionId: null,
    schemas
  });

  for (const candidate of connections
    .filter((c) => c.db_type !== 'uploads')
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name))) {
    const conn = toConnection(candidate);
    const tree = await queryConnectorMetadata(env, conn, '/connectors/metadata/tree');
    const dbs = (((tree?.databases as Array<{ name: string; has_schemas?: boolean }>) ?? [])).slice(
      0,
      MAX_DBS_PER_CONNECTION
    );
    const treeSchemas: CatalogTreeSchema[] = [];
    for (const db of dbs) {
      if (db.has_schemas === true) {
        const schemasRes = await queryConnectorMetadata(env, conn, '/connectors/metadata/schemas', {
          database: db.name
        });
        const names = ((schemasRes?.schemas as string[]) ?? []).slice(0, MAX_SCHEMAS_PER_DB);
        for (const schema of names) treeSchemas.push({ name: `${db.name}.${schema}`, objects: null, lazy: true, database: db.name, schema: schema });
        if (names.length === 0) treeSchemas.push({ name: db.name, objects: null, lazy: true, database: db.name, schema: null });
      } else {
        treeSchemas.push({ name: db.name, objects: null, lazy: true, database: db.name, schema: null });
      }
    }
    catalogs.push({
      name: candidate.name,
      kind: 'foreign',
      description: `${candidate.db_type} connection (read-only)`,
      connectionId: candidate.id,
      schemas: treeSchemas
    });
  }

  return json({ success: true, data: { catalogs } });
}

export async function handleCatalog(env: Env, ctx: Identity, request: Request, url: URL): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;
  if (request.method === 'GET' && url.pathname === '/api/catalog/search') {
    return handleSearch(env, ctx, url);
  }
  if (request.method === 'GET' && url.pathname === '/api/catalog/tree') {
    return handleTree(env, ctx);
  }
  return failure('Catalog endpoint not found.', 404);
}
