import { canView } from '../permissions';
import type { ResourcePermission } from '../permissions/types';
import type { QueryResult, Env, Identity } from '../types';
import { uploadOwnerOrgIds } from '../api/upload-scope';
import {
  WORKSPACE_DATASETS_CONNECTION_ID,
  WORKSPACE_DATASETS_DATABASE,
  WORKSPACE_DATASETS_MAX_SAMPLE_ROWS,
  loadWorkspaceDatasetCatalog,
  rewriteWorkspaceDatasetSql,
  type WorkspaceDatasetCatalog
} from '../api/workspace-dataset-query';

export const DEFAULT_CONNECTOR_URL = 'http://connector:8000';

/**
 * Connection metadata attached to a `ConnectorError` so the console can render
 * a "Connected to <db> (<dbType>)" hint when the connector returns 5xx. Built
 * from whatever `conn` the caller had on hand (which knows `id`, `db_type`,
 * and the per-dialect `config` bag — including `database` for any of the
 * network-protocol RDBMS connectors).
 *
 * `database` is intentionally optional: file/URI-based connectors and some
 * ClickHouse configs don't have a single "database" name to surface.
 */
export interface ConnectorErrorConnection {
  id: string;
  dbType: string;
  database?: string;
  host?: string;
}

/**
 * Thrown by `queryConnector` when the downstream connector returns a non-2xx
 * response. Carries the upstream `detail` verbatim plus the connection metadata
 * so `api/query.ts` can forward a structured 502 to the console instead of a
 * raw "Connector error (500): {detail}" string.
 *
 * Constructed via `createConnectorError(...)` so the gateway keeps one place
 * that decides which fields make it onto the wire (the `database` / `host`
 * scrubbing lives there — see comment above `queryConnector`).
 */
export class ConnectorError extends Error {
  readonly status: number;
  readonly detail: string;
  readonly connection: ConnectorErrorConnection;

  constructor(message: string, status: number, detail: string, connection: ConnectorErrorConnection) {
    super(message);
    this.name = 'ConnectorError';
    this.status = status;
    this.detail = detail;
    this.connection = connection;
  }
}

function connectionMetadataFrom(conn: Connection): ConnectorErrorConnection {
  // Don't leak credentials into the error envelope -- only the things a user
  // needs to understand "which data source was this query bound to".
  const cfg = conn.config ?? {};
  const database = typeof cfg.database === 'string' ? cfg.database : undefined;
  const host = typeof cfg.host === 'string' ? cfg.host : undefined;
  return { id: conn.id, dbType: conn.db_type, database, host };
}

interface ConnectorExecuteResponse {
  columns: string[];
  column_types?: string[];
  rows: unknown[][];
  row_count: number;
  stats?: { rows_read?: number; bytes_read?: number };
}

export interface Connection {
  /**
   * The `data_connections.id` row that was resolved. Surfaced so callers that
   * need to refer back to the data source as a foreign key (e.g. `define_model`
   * filling in `dataConnectionId` for a new semantic model) do not have to
   * re-run the same lookup. Always set by `getDefaultConnection`; tests that
   * mock the function must include it.
   */
  id: string;
  db_type: string;
  config: Record<string, unknown>;
  /** Server-only allowlist; never serialized to a Console response. */
  workspaceDatasetCatalog?: WorkspaceDatasetCatalog;
}

/**
 * A `data_connections` row, as returned by `listVisibleDataConnections`.
 * Shares the column shape of the list handler's row type so the two modules
 * can hand rows back and forth without mapping.
 */
export interface DataConnectionCandidate {
  id: string;
  name: string;
  db_type: string;
  config_json: string;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface VisibleDataConnectionsResult {
  /** Every candidate row in scope (org-matching or platform-scoped), before the visibility filter. */
  candidates: DataConnectionCandidate[];
  /** Rows the actor is allowed to see (canView + legacy fallback). */
  visible: DataConnectionCandidate[];
  /**
   * Pre-loaded `resource_permissions` for every candidate row, keyed by
   * `data_connections.id`. The list handler needs the permission record to
   * render scope / shared-with fields without re-querying.
   */
  resourcePermissions: Map<string, ResourcePermission>;
}

function safeParseJsonArray(value: string): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((v) => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * Shared visibility lookup for data sources. This is the single
 * implementation of "which data connections can this actor see" — both the
 * Settings list endpoint (`listConnectionsHandler`) and the default-connection
 * resolver (`getDefaultConnection`) go through here so the two paths cannot
 * drift apart.
 *
 * Candidate range (deliberately over-fetched, same as the original list
 * handler):
 *   - every `data_connections` row whose `org_id` matches, plus
 *   - any platform-scoped row from any org (universally visible demo set).
 *
 * For each candidate the actor's `resource_permissions` record is pre-loaded
 * and `canView` is run in-process; rows with no `resource_permissions` row yet
 * (legacy rows racing ahead of the backfill migration) fall back to the
 * historical rule: org-level rows are visible, project-flavored rows are not.
 */
export async function listVisibleDataConnections(
  env: Env,
  ctx: Identity,
): Promise<VisibleDataConnectionsResult> {
  // The actor's real organization is the source of truth for data-source
  // scoping, never the synthetic `user:<id>` personal namespace in
  // `ctx.orgId`. Derive it here so callers can never pass the wrong value —
  // this is exactly the field `createConnectionHandler` persists into
  // `data_connections.org_id`, so the candidate query and project-membership
  // lookup must agree with it.
  const orgId = ctx.organizationId ?? ctx.orgId;
  const rows = await env.DB.prepare(
    `SELECT dc.id, dc.name, dc.db_type, dc.config_json, dc.created_by, dc.created_at, dc.updated_at
       FROM data_connections dc
       LEFT JOIN resource_permissions rp
              ON rp.resource_type = 'data_source' AND rp.resource_id = dc.id
      WHERE dc.org_id = ? OR rp.scope = 'platform'
      ORDER BY dc.created_at DESC`
  )
    .bind(orgId)
    .all<DataConnectionCandidate>();

  // Pre-load resource_permissions for every candidate row in one query.
  const candidateIds = rows.results.map((r) => r.id);
  const rpById = new Map<string, ResourcePermission>();
  if (candidateIds.length > 0) {
    // Build a parameterised IN clause. D1/SQLite accept up to 999 binds in
    // a single statement; the realistic per-org connection count is well
    // under that.
    const placeholders = candidateIds.map(() => '?').join(',');
    const rpRows = await env.DB.prepare(
      `SELECT id, resource_type AS resourceType, resource_id AS resourceId, org_id AS orgId,
              owner_user_id AS ownerUserId,
              scope, shared_with_users AS sharedWithUsers,
              promoted_by AS promotedBy, promoted_at AS promotedAt,
              created_at AS createdAt, updated_at AS updatedAt
         FROM resource_permissions
        WHERE resource_type = 'data_source' AND resource_id IN (${placeholders})`
    )
      .bind(...candidateIds)
      .all<{
        id: string;
        resourceType: 'data_source';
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
    for (const rp of rpRows.results) {
      rpById.set(rp.resourceId, {
        id: rp.id,
        resourceType: rp.resourceType,
        resourceId: rp.resourceId,
        orgId: rp.orgId,
        ownerUserId: rp.ownerUserId,
        scope: rp.scope,
        sharedWithUsers: safeParseJsonArray(rp.sharedWithUsers),
        promotedBy: rp.promotedBy,
        promotedAt: rp.promotedAt,
        createdAt: rp.createdAt,
        updatedAt: rp.updatedAt
      });
    }
  }

  const view = {
    identity: { sub: ctx.sub, orgId, organizationRole: ctx.organizationRole, platformRole: ctx.platformRole }
  };

  const visible = rows.results.filter((row) => {
    const rp = rpById.get(row.id);
    if (rp) {
      return canView(view, rp);
    }
    // No resource_permissions row yet — the backfill migration 0017
    // guarantees every data_connection has one going forward, but legacy
    // rows created in the same deploy window might race ahead. Fall back
    // to visible (the only rows that can lack a permission record are
    // org-level; there is no narrower tier anymore).
    return true;
  });

  // Plan 011 (uploads as tables): synthetic "Files" connection backed
  // by the caller's own agent_uploads rows (plan 010 slug identity). It is
  // appended to `visible` ONLY — never to `candidates`, so permission
  // backfill/count logic never sees a row with no data_connections backing.
  // Uploads are per-user: every uploads branch below filters
  // org_id = ctx.orgId AND user_id = ctx.sub. Never org-wide.
  // created_at is pinned to the epoch (NOT now) as a second backstop so a
  // latest()-by-date pick can never prefer it; getDefaultConnection also
  // excludes it by id explicitly. Gated on the caller actually having
  // uploads: zero-upload actors see byte-identical visibility to before
  // (keeps "no data source" empty-states truthful). The EXISTS check is
  // wrapped: older test harnesses lack agent_uploads entirely.
  let hasUploads = false;
  try {
    const hit = await env.DB.prepare(
      'SELECT 1 AS one FROM agent_uploads WHERE org_id IN (?, ?) AND user_id = ? LIMIT 1'
    )
      .bind(...uploadOwnerOrgIds(ctx), ctx.sub)
      .first<{ one: number }>();
    hasUploads = !!hit;
  } catch {
    hasUploads = false;
  }
  if (hasUploads) {
    visible.push({
      id: '__uploads__',
      name: 'Files',
      db_type: 'uploads',
      config_json: '{}',
      created_by: null,
      created_at: '1970-01-01T00:00:00.000Z',
      updated_at: '1970-01-01T00:00:00.000Z'
    });
  }

  const datasetCatalog = await loadWorkspaceDatasetCatalog(env, ctx);
  if (datasetCatalog.versions.size > 0) {
    visible.push({
      id: WORKSPACE_DATASETS_CONNECTION_ID,
      name: 'Workspace datasets',
      db_type: 'duckdb',
      config_json: '{}',
      created_by: null,
      created_at: '1970-01-01T00:00:00.000Z',
      updated_at: '1970-01-01T00:00:00.000Z'
    });
  }

  return { candidates: rows.results, visible, resourcePermissions: rpById };
}

/**
 * Thrown by `getDefaultConnection` when the workspace has no data
 * connections at all (as opposed to `DataSourceAccessDeniedError`, where
 * connections exist but the caller can't see any of them). Exported as a
 * class + message constant + `isNoDataSourceConfiguredError` helper,
 * mirroring the access-denied pattern above, so callers (the agent stream
 * handler in particular) can distinguish "nothing configured yet" — a
 * normal, self-serviceable state — from a genuine failure and respond
 * accordingly instead of surfacing it as a hard error.
 */
export const NO_DATA_SOURCE_MESSAGE =
  'No data source is connected yet. Add one from Data Explorer to let me query your data.';

export class NoDataSourceConfiguredError extends Error {
  constructor() {
    super(NO_DATA_SOURCE_MESSAGE);
    this.name = 'NoDataSourceConfiguredError';
  }
}

export function isNoDataSourceConfiguredError(error: unknown): boolean {
  if (error instanceof NoDataSourceConfiguredError) return true;
  if (error instanceof Error) return error.message === NO_DATA_SOURCE_MESSAGE;
  return error === NO_DATA_SOURCE_MESSAGE;
}

/**
 * Thrown by `getDefaultConnection` when connections exist in scope but the
 * caller has no visibility over any of them. Distinct from the plain
 * "no data source configured" error so callers can present it as a permission
 * denial (HTTP 403, a `skipped` reason, an agent-facing permission message)
 * instead of a generic failure. The message is exported as a constant so
 * soft-failure paths that flatten the error to its string can still recognise
 * it via `isDataSourceAccessDeniedError`.
 */
export const DATA_SOURCE_ACCESS_DENIED_MESSAGE =
  'You do not have access to any data source configured in this workspace.';

export class DataSourceAccessDeniedError extends Error {
  constructor() {
    super(DATA_SOURCE_ACCESS_DENIED_MESSAGE);
    this.name = 'DataSourceAccessDeniedError';
  }
}

/**
 * True when `error` is the "no visible data source" denial. Accepts the Error
 * instance, another Error carrying the same message, or the already-flattened
 * message string (soft-failure paths such as `runMetricExecution` reduce the
 * error to `error.message` before it reaches callers).
 */
export function isDataSourceAccessDeniedError(error: unknown): boolean {
  if (error instanceof DataSourceAccessDeniedError) return true;
  if (error instanceof Error) return error.message === DATA_SOURCE_ACCESS_DENIED_MESSAGE;
  return error === DATA_SOURCE_ACCESS_DENIED_MESSAGE;
}

/**
 * Resolve the connection a request should execute against: the latest
 * *visible* `data_connections` row in the caller's org (newest wins).
 * Rows the caller cannot see are excluded before picking.
 *
 * When no visible row exists: throw. If the org has no connections at all
 * the error is the original "no data source configured" message; if
 * connections exist but the caller cannot see any of them a
 * `DataSourceAccessDeniedError` is thrown so the two situations are
 * distinguishable.
 *
 * The resolved row's `id` is included in the returned `Connection` so callers
 * that treat the connection as a foreign key (Batch 5 `define_model`)
 * don't have to re-query.
 */
export async function getDefaultConnection(env: Env, ctx: Identity): Promise<Connection> {
  // `listVisibleDataConnections` derives the real organization id internally
  // from `ctx.organizationId ?? ctx.orgId`, so callers can no longer pass the
  // synthetic `ctx.orgId` by mistake (the original bug).
  const { candidates, visible } = await listVisibleDataConnections(env, ctx);

  // All org candidates: used only to tell "no connections at all" apart
  // from "connections exist but none are visible".
  const inScope = candidates;

  const latest = (rows: DataConnectionCandidate[]): DataConnectionCandidate | null =>
    rows.length > 0 ? rows.reduce((a, b) => (a.created_at >= b.created_at ? a : b)) : null;

  // Synthetic sources are excluded from the real-connection timestamp pick.
  // Plan 011: the synthetic uploads connection is explicit-opt-in only
  // (via connectionId) — it must never become the default source, even for
  // actors whose only visible source is uploads.
  const defaultable = visible.filter((c) => c.id !== '__uploads__' && c.id !== WORKSPACE_DATASETS_CONNECTION_ID);
  const picked = latest(defaultable);

  if (picked) {
    return { id: picked.id, db_type: picked.db_type, config: JSON.parse(picked.config_json || '{}') };
  }

  // A published workspace dataset is a sole-source fallback, but never
  // outranks any real data connection.
  const workspaceDatasets = visible.find((c) => c.id === WORKSPACE_DATASETS_CONNECTION_ID);
  if (workspaceDatasets) {
    const catalog = await loadWorkspaceDatasetCatalog(env, ctx);
    return { id: workspaceDatasets.id, db_type: 'duckdb', config: {}, workspaceDatasetCatalog: catalog };
  }

  // Uploads-only actors: "Files" becomes the implicit default so tools like
  // list_databases work instead of reporting "no data source" while the
  // user plainly has upload tables. Real connections still win whenever
  // one is defaultable (epoch created_at is the backstop).
  const uploads = visible.find((c) => c.id === '__uploads__');
  if (uploads) {
    return { id: uploads.id, db_type: uploads.db_type, config: JSON.parse(uploads.config_json || '{}') };
  }

  if (inScope.length === 0) {
    throw new NoDataSourceConfiguredError();
  }
  // Connections exist in the org scope but the actor has no visibility
  // over any of them. A dedicated error class (rather than the plain
  // "not configured" error) lets each call path present it as a permission
  // denial instead of a generic failure.
  throw new DataSourceAccessDeniedError();
}

/**
 * Look up a specific data connection by `id`, with the same visibility filter
 * `getDefaultConnection` and `listConnections` use. The console uses this to
 * resolve the user-selected connection (multi-connection explorer support --
 * see `handleExplorer` in `src/api/explorer.ts`).
 *
 * Throws `DataSourceAccessDeniedError` whenever the row is not in the
 * caller's visible set -- whether because it doesn't exist, has been deleted,
 * or lives in a scope the caller can't see. We deliberately collapse
 * "not found" and "not visible" into the same denial so the API does not
 * leak the existence of connections the caller has no business knowing
 * about. Throws a plain `Error` for malformed ids.
 */
export async function getConnectionById(env: Env, ctx: Identity, connectionId: string): Promise<Connection> {
  if (!connectionId || typeof connectionId !== 'string') {
    throw new Error('connectionId is required.');
  }
  if (connectionId === WORKSPACE_DATASETS_CONNECTION_ID) {
    const catalog = await loadWorkspaceDatasetCatalog(env, ctx);
    if (catalog.versions.size > 0) {
      return { id: WORKSPACE_DATASETS_CONNECTION_ID, db_type: 'duckdb', config: {}, workspaceDatasetCatalog: catalog };
    }
    throw new DataSourceAccessDeniedError();
  }
  const { visible } = await listVisibleDataConnections(env, ctx);
  const picked = visible.find((c) => c.id === connectionId) ?? null;
  if (picked) {
    return { id: picked.id, db_type: picked.db_type, config: JSON.parse(picked.config_json || '{}') };
  }
  // Map "row not visible to caller" to the same dedicated class used by
  // getDefaultConnection's no-visibility branch, so handleExplorer can map
  // it to a 403.
  throw new DataSourceAccessDeniedError();
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryBudget(value: string | undefined): number {
  const parsed = Number.parseInt(value ?? '', 10);
  if (!Number.isInteger(parsed)) return 2;
  return Math.min(3, Math.max(1, parsed));
}

/**
 * Network-level fetch failures (reset / refused / DNS / timeout / abort).
 * Only these are safe to retry: HTTP error responses carry server meaning
 * (400 validation, 500 engine failure) and must surface, not repeat.
 */
export function isTransientConnectionError(error: unknown): boolean {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return /ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|socket connection was closed|Unable to connect|fetch failed|aborted|timeout/i.test(
    message
  );
}

/**
 * User/model-facing mapping for connection failures: raw socket text
 * (ECONNRESET, fetch internals) must never reach the chat. The model still
 * gets an actionable signal — the query did NOT run, so retrying later is
 * safe — without the internals.
 */
export function toUserFacingConnectionError(error: unknown, conn: Connection): ConnectorError {
  void error;
  return new ConnectorError(
    'Data source temporarily unavailable. The query was not executed — retry in a moment.',
    502,
    'transient connection failure',
    connectionMetadataFrom(conn)
  );
}

export const headersFn = (env: Env): Record<string, string> => {
  const h: Record<string, string> = { 'Content-Type': 'application/json' };
  if (env.CF_ACCESS_CLIENT_ID && env.CF_ACCESS_CLIENT_SECRET) {
    h['CF-Access-Client-Id'] = env.CF_ACCESS_CLIENT_ID;
    h['CF-Access-Client-Secret'] = env.CF_ACCESS_CLIENT_SECRET;
  }
  // connector has no auth of its own beyond this — see the
  // CONNECTOR_INTERNAL_TOKEN comment in chainlake-connector/main.py.
  // Same defensive posture as the CF-Access-* headers above: send it if
  // configured, don't hard-fail locally if it isn't set yet.
  if (env.CONNECTOR_INTERNAL_TOKEN) {
    h['X-Internal-Token'] = env.CONNECTOR_INTERNAL_TOKEN;
  }
  return h;
};

export async function queryConnector(
  env: Env,
  conn: Connection,
  sql: string,
  params?: readonly unknown[]
): Promise<QueryResult> {
  if (conn.id === WORKSPACE_DATASETS_CONNECTION_ID) {
    if (!conn.workspaceDatasetCatalog || conn.workspaceDatasetCatalog.versions.size === 0) {
      throw new DataSourceAccessDeniedError();
    }
    const rewrittenSql = rewriteWorkspaceDatasetSql(sql, conn.workspaceDatasetCatalog);
    const internal: Connection = {
      id: conn.id,
      db_type: 'duckdb',
      config: {
        s3_endpoint: env.MINIO_ENDPOINT,
        s3_access_key: env.MINIO_ACCESS_KEY,
        s3_secret_key: env.MINIO_SECRET_KEY
      }
    };
    if (!env.MINIO_ENDPOINT || !env.MINIO_ACCESS_KEY || !env.MINIO_SECRET_KEY) {
      throw new ConnectorError('Workspace dataset storage is not configured.', 500, 'storage is not configured', connectionMetadataFrom(internal));
    }
    try {
      return await executeConnector(env, internal, rewrittenSql, params);
    } catch (error) {
      // Connector/DuckDB exception text can echo the Gateway-rewritten S3 URI
      // and immutable object key. Keep its HTTP status and safe connection
      // identity, but never forward details, SQL, or storage paths.
      const status = error instanceof ConnectorError ? error.status : 502;
      throw new ConnectorError(
        'Workspace dataset query failed.',
        status,
        'Workspace dataset query failed.',
        connectionMetadataFrom(internal)
      );
    }
  }
  return executeConnector(env, conn, sql, params);
}

async function executeConnector(
  env: Env,
  conn: Connection,
  sql: string,
  params?: readonly unknown[]
): Promise<QueryResult> {
  const baseUrl = env.CONNECTOR_ORIGIN || DEFAULT_CONNECTOR_URL;

  // `params` carries pre-compiled bind-parameter values (e.g. metric filter
  // values). They are forwarded as a structured bag to the connector, so user
  // input is never concatenated into the SQL string at the gateway layer. The
  // connector is responsible for binding them safely (ClickHouse parameterized
  // query). The argument is optional and ignored by callers that build fully
  // inlined SQL (e.g. the explorer), keeping this change backward-compatible.
  const body: Record<string, unknown> = { type: conn.db_type, parameters: conn.config, sql };
  if (params && params.length > 0) body.query_params = params;

  // Depth defense for transient connection loss (the /execute POST is
  // read-only by server gate, so a single retry is safe): retry once with a
  // short jittered backoff when fetch itself throws (reset/refused/timeout).
  // HTTP error responses carry server meaning and are never retried.
  // CONNECTOR_RETRIES tunes the total attempts (default 2, clamped 1..3).
  const maxAttempts = retryBudget(env.CONNECTOR_RETRIES);
  let attempt = 0;
  let response: Response;
  for (;;) {
    try {
      response = await fetch(`${baseUrl}/connectors/execute`, {
        method: 'POST',
        headers: headersFn(env),
        body: JSON.stringify(body),
      });
      break;
    } catch (error) {
      attempt += 1;
      if (attempt >= maxAttempts || !isTransientConnectionError(error)) {
        throw toUserFacingConnectionError(error, conn);
      }
      await sleepMs(200 + Math.random() * 400);
    }
  }

  if (!response.ok) {
    const text = await response.text();
    // Try to lift `{"detail": "..."}` (FastAPI default) into a structured
    // ConnectorError so the gateway can hand the console an explicit
    // `error.connection` field. Falls back to the raw body when the
    // connector returned non-JSON (older deploys, network errors, etc.).
    let detail = text;
    try {
      const parsed = JSON.parse(text) as { detail?: unknown; connection?: unknown } | null;
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.detail === 'string') detail = parsed.detail;
      }
    } catch {
      // not JSON, keep the raw text as detail
    }
    throw new ConnectorError(
      `Connector error (${response.status}): ${detail}`,
      response.status,
      detail,
      connectionMetadataFrom(conn)
    );
  }

  const result = (await response.json()) as ConnectorExecuteResponse;

  return {
    data: result.rows.map((row) =>
      Object.fromEntries(result.columns.map((name, i) => [name, row[i] ?? null]))
    ),
    meta: result.columns.map((name, i) => ({
      name,
      type: result.column_types?.[i] ?? 'String'
    })),
    rows: result.row_count,
    stats: result.stats,
  };
}

/** Query connector metadata endpoints (functions, schemas, databases). */
export async function queryConnectorMetadata(
  env: Env,
  conn: Connection,
  endpoint: string,
  params?: Record<string, string>
): Promise<Record<string, unknown> | null> {
  if (conn.id === WORKSPACE_DATASETS_CONNECTION_ID) {
    const catalog = conn.workspaceDatasetCatalog;
    if (!catalog) return null;
    const parsed = new URL(endpoint, 'https://gateway.invalid');
    const database = params?.database;
    const tableName = params?.table;
    if (parsed.pathname.endsWith('/tree')) {
      return { databases: [{ name: WORKSPACE_DATASETS_DATABASE, has_schemas: false }] };
    }
    if (parsed.pathname.endsWith('/databases')) return { databases: [{ name: WORKSPACE_DATASETS_DATABASE, has_schemas: false }] };
    if (parsed.pathname.endsWith('/schemas')) return database && database !== WORKSPACE_DATASETS_DATABASE ? null : { schemas: [] };
    if (parsed.pathname.endsWith('/tables')) {
      if (database !== WORKSPACE_DATASETS_DATABASE) return { tables: [] };
      return { tables: [...catalog.versions.values()].filter((entry) => entry.current).map((entry) => ({ name: entry.table, type: 'table' })) };
    }
    const entry = tableName ? catalog.versions.get(tableName.toLowerCase()) : undefined;
    if (database && database !== WORKSPACE_DATASETS_DATABASE) return null;
    if (parsed.pathname.endsWith('/database_details')) return { details: { engine: 'duckdb' } };
    if (parsed.pathname.endsWith('/table_details')) {
      if (!entry) return null;
      if (!entry?.current) return null;
      return { details: { database: WORKSPACE_DATASETS_DATABASE, columns: entry.schema, total_rows: entry.rowCount, comment: entry.datasetName } };
    }
    if (parsed.pathname.endsWith('/table_preview')) {
      if (!entry?.current) return null;
      const requested = Number.parseInt(params?.limit ?? '10', 10);
      const limit = Number.isFinite(requested) ? Math.max(1, Math.min(WORKSPACE_DATASETS_MAX_SAMPLE_ROWS, requested)) : 10;
      try {
        const result = await queryConnector(env, conn, `SELECT * FROM ${WORKSPACE_DATASETS_DATABASE}.${entry.table} LIMIT ${limit}`);
        const meta = result.meta ?? [];
        const columns = meta.map((column) => column.name);
        const rows = (result.data ?? []).map((record) => columns.map((column) => record[column] ?? null));
        return { columns, column_types: meta.map((column) => column.type), rows, stats: result.stats };
      } catch {
        return null;
      }
    }
    if (parsed.pathname.endsWith('/functions')) return { functions: [] };
    return null;
  }
  const baseUrl = env.CONNECTOR_ORIGIN || DEFAULT_CONNECTOR_URL;

  const url = new URL(`${baseUrl}${endpoint}`);
  url.searchParams.set('type', conn.db_type);
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, value);
    }
  }
  // Pass connection config as query params
  if (conn.config) {
    for (const [key, value] of Object.entries(conn.config)) {
      if (!url.searchParams.has(key)) {
        url.searchParams.set(key, String(value));
      }
    }
  }

  try {
    const response = await fetch(url.toString(), {
      method: 'GET',
      headers: headersFn(env),
    });
    if (!response.ok) return null;
    return (await response.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}
