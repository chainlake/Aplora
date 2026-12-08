import type {
  ExplorerConnection,
  ExplorerDatabaseDetails,
  ExplorerDatabaseNode,
  ExplorerDatabasesResponse,
  ExplorerErrorConnection,
  ExplorerIntellisense,
  ExplorerQueryError,
  ExplorerSchemaNode,
  ExplorerTable,
  ExplorerTableDetails,
  ExplorerTableSample,
  QueryColumn,
  QueryHistoryEntry,
  QueryStatistics,
  QueryStreamCallbacks
} from './types';
import { gatewayApiPath, gatewayFetch } from '@/lib/gateway-client';

/** Append an optional `?schema=` query param to an explorer API path. */
function withSchema(path: string, schema?: string): string {
  if (!schema) return path;
  const separator = path.includes('?') ? '&' : '?';
  return `${path}${separator}schema=${encodeURIComponent(schema)}`;
}

/**
 * Append an optional `connectionId` query param to an explorer API path.
 * Multi-connection support: when the caller has switched the active
 * connection in the sidebar, every lazy fetch (schemas / tables / table
 * details / sample / database details) needs to be scoped to that same
 * connection -- otherwise clicking a database inside connection X's tree
 * would have its schemas/tables silently resolved against connection Y
 * (the latest), which would 404. Workspace flattening: no projectId --
 * the gateway scopes by the caller's org (X-Org-Id header).
 */
function withConnection(path: string, connectionId?: string | null): string {
  if (!connectionId) return path;
  const separator = path.includes('?') ? '&' : '?';
  return `${path}${separator}connectionId=${encodeURIComponent(connectionId)}`;
}

/**
 * Type guard for the structured error thrown by `executeExplorerQuery`
 * on a non-2xx response. The gateway's `ConnectorError` envelope
 * produces a plain object (not an `Error`) so `instanceof Error` would
 * miss it; checking the shape is the only reliable way to tell the
 * two apart, and the call sites need that distinction to decide
 * whether the error banner can offer a "jump to data source" link.
 */
export function isExplorerQueryError(value: unknown): value is ExplorerQueryError {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.header === 'string' &&
    typeof candidate.detail === 'string' &&
    'connection' in candidate
  );
}

export interface ApiEnvelope<T> {
  success: boolean;
  data?: T;
  error?: { message?: string };
}

export function errorMessage(payload: unknown, fallback: string): string {
  if (
    payload &&
    typeof payload === 'object' &&
    'error' in payload &&
    payload.error &&
    typeof payload.error === 'object' &&
    'message' in payload.error &&
    typeof payload.error.message === 'string'
  ) {
    return payload.error.message;
  }

  return fallback;
}

/**
 * List every data connection the current actor can see. Reuses the
 * Settings-list endpoint (`/api/data-connections`) -- same visibility
 * filter (`listVisibleDataConnections` on the gateway), same row shape;
 * the explorer sidebar only needs a slim summary so we project down
 * here rather than introducing a parallel endpoint.
 */
export async function getExplorerConnections(): Promise<ExplorerConnection[]> {
  const path = gatewayApiPath('/api/data-connections', '/api/data-explorer/connections');
  const response = await gatewayFetch(path);
  const payload = (await response.json().catch(() => null)) as ApiEnvelope<
    Array<{
      id: string;
      name: string;
      dbType?: string;
      db_type?: string;
      config?: Record<string, unknown>;
    }>
  > | null;
  if (!response.ok || !payload?.success) {
    throw new Error(
      errorMessage(payload, `Unable to load data connections (HTTP ${response.status}).`)
    );
  }
  return (payload.data ?? []).map((row) => ({
    id: row.id,
    name: row.name,
    dbType: row.dbType ?? row.db_type ?? '',
    database:
      row.config && typeof row.config.database === 'string'
        ? (row.config.database as string)
        : undefined
  }));
}

/**
 * Fetch the database tree for a specific connection (or the default
 * connection if `connectionId` is omitted). Multi-connection support:
 * the sidebar calls this once per visible connection so every group
 * shows its own tree instead of only the latest connection's.
 */
export async function getExplorerDatabases(
  connectionId?: string | null
): Promise<ExplorerDatabasesResponse> {
  const path = gatewayApiPath('/api/explorer/databases', '/api/data-explorer/databases');
  const query = connectionId ? `?connectionId=${encodeURIComponent(connectionId)}` : '';
  const response = await gatewayFetch(`${path}${query}`);
  const payload = (await response.json().catch(() => null)) as ApiEnvelope<
    | ExplorerDatabasesResponse
    | ExplorerDatabaseNode[]
    | { databases?: ExplorerDatabaseNode[]; connection?: ExplorerConnection }
  > | null;

  if (!response.ok || !payload?.success) {
    throw new Error(errorMessage(payload, `Unable to load databases (HTTP ${response.status}).`));
  }

  // The older gateway returned a flat array (`payload.data === ExplorerDatabaseNode[]`).
  // Detect that shape and synthesize an empty connection summary so callers
  // built against this method don't crash on legacy responses.
  const raw = payload.data;
  if (Array.isArray(raw)) {
    return {
      connection: { id: connectionId ?? '', name: '', dbType: '' },
      databases: raw
    };
  }
  if (raw && typeof raw === 'object' && Array.isArray(raw.databases)) {
    return {
      connection: raw.connection ?? { id: connectionId ?? '', name: '', dbType: '' },
      databases: raw.databases
    };
  }
  return { connection: { id: connectionId ?? '', name: '', dbType: '' }, databases: [] };
}

/** Schemas of one database (PostgreSQL). Empty for dialects without a schema layer. */
export async function getExplorerSchemas(
  database: string,
  connectionId?: string | null
): Promise<ExplorerSchemaNode[]> {
  const path = gatewayApiPath(
    `/api/explorer/databases/${encodeURIComponent(database)}/schemas`,
    `/api/data-explorer/databases/${encodeURIComponent(database)}/schemas`
  );
  return getExplorerResource(withConnection(path, connectionId), 'Unable to load schemas');
}

/** Typed tables of one database (optionally narrowed to a schema). */
export async function getExplorerTables(
  database: string,
  schema?: string,
  connectionId?: string | null
): Promise<ExplorerTable[]> {
  const path = gatewayApiPath(
    withSchema(`/api/explorer/databases/${encodeURIComponent(database)}/tables`, schema),
    `/api/data-explorer/databases/${encodeURIComponent(database)}/tables`
  );
  return getExplorerResource(withConnection(path, connectionId), 'Unable to load tables');
}

export async function getExplorerIntellisense(): Promise<ExplorerIntellisense> {
  const path = gatewayApiPath('/api/query/intellisense', '/api/data-explorer/intellisense');
  return getExplorerResource(path, 'Unable to load SQL completions');
}

export async function getQueryHistory(limit = 200): Promise<QueryHistoryEntry[]> {
  const path = gatewayApiPath('/api/queries', '/api/data-explorer/queries');
  const url = `${path}?limit=${limit}`;
  return getExplorerResource(url, 'Unable to load query history');
}

async function getExplorerResource<T>(path: string, fallback: string): Promise<T> {
  const response = await gatewayFetch(path);
  const payload = (await response.json().catch(() => null)) as ApiEnvelope<T> | null;

  if (!response.ok || !payload?.success || !payload.data) {
    throw new Error(errorMessage(payload, `${fallback} (HTTP ${response.status}).`));
  }

  return payload.data;
}

export async function getExplorerTableDetails(
  database: string,
  table: string,
  schema?: string,
  connectionId?: string | null
): Promise<ExplorerTableDetails> {
  return getExplorerResource(
    withConnection(
      withSchema(
        gatewayApiPath(
          `/api/explorer/table/${encodeURIComponent(database)}/${encodeURIComponent(table)}`,
          `/api/data-explorer/tables/${encodeURIComponent(database)}/${encodeURIComponent(table)}`
        ),
        schema
      ),
      connectionId
    ),
    'Unable to load table details'
  );
}

export async function getExplorerDatabaseDetails(
  database: string,
  connectionId?: string | null
): Promise<ExplorerDatabaseDetails> {
  return getExplorerResource(
    withConnection(
      gatewayApiPath(
        `/api/explorer/database/${encodeURIComponent(database)}`,
        `/api/data-explorer/databases/${encodeURIComponent(database)}`
      ),
      connectionId
    ),
    'Unable to load database details'
  );
}

export async function getExplorerTableSample(
  database: string,
  table: string,
  limit = 100,
  schema?: string,
  connectionId?: string | null
): Promise<ExplorerTableSample> {
  return getExplorerResource(
    withConnection(
      withSchema(
        gatewayApiPath(
          `/api/explorer/table/${encodeURIComponent(database)}/${encodeURIComponent(table)}/sample?limit=${limit}`,
          `/api/data-explorer/tables/${encodeURIComponent(database)}/${encodeURIComponent(table)}/sample?limit=${limit}`
        ),
        schema
      ),
      connectionId
    ),
    'Unable to load table sample'
  );
}

function parseStatistics(value: unknown): QueryStatistics {
  if (!value || typeof value !== 'object') {
    return { elapsed: 0, rows_read: 0, bytes_read: 0 };
  }

  const stats = value as Partial<QueryStatistics>;
  return {
    elapsed: typeof stats.elapsed === 'number' ? stats.elapsed : 0,
    response_time: typeof stats.response_time === 'number' ? stats.response_time : undefined,
    rows_read: typeof stats.rows_read === 'number' ? stats.rows_read : 0,
    bytes_read: typeof stats.bytes_read === 'number' ? stats.bytes_read : 0
  };
}

export async function executeExplorerQuery(
  query: string,
  queryId: string,
  maxResultRows: number,
  signal: AbortSignal,
  callbacks: QueryStreamCallbacks,
  /** Optional data-source id; threads through to the gateway's
   *  getConnectionById so the run targets the user's currently-selected
   *  connection (sidebar active indicator). Without it the gateway
   *  falls back to getDefaultConnection -- pre-multi-connection behavior,
   *  still used by the AI Agent tools. */
  connectionId?: string | null
): Promise<void> {
  const response = await gatewayFetch(
    gatewayApiPath('/api/query/execute-stream', '/api/data-explorer/query'),
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query,
        queryId,
        maxResultRows,
        ...(connectionId ? { connectionId } : {})
      }),
      signal
    }
  );

  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    // The gateway returns a structured error envelope when the connector
    // reports 5xx (`{ success: false, error: { message, detail, connection } }`).
    // Surface the connection metadata as a typed `ExplorerQueryError` so the
    // workspace can render "Connected to <db> (<dbType>) @ <host>" with the
    // host as a clickable link to the matching Data Source. Pre-structured
    // failures (network drop, parse error, older gateway) still come through
    // here -- we synthesize a headerless `ExplorerQueryError` with a plain
    // detail body, so the alert's two-zone layout is consistent regardless
    // of which branch we hit.
    const errorPayload =
      payload && typeof payload === 'object' && 'error' in payload
        ? (payload as { error?: { message?: unknown; detail?: unknown; connection?: unknown } })
            .error
        : undefined;
    const detail =
      typeof errorPayload?.detail === 'string'
        ? errorPayload.detail
        : typeof errorPayload?.message === 'string'
          ? errorPayload.message
          : null;
    const fallback = errorMessage(payload, `Query failed (HTTP ${response.status}).`);
    const connection = errorPayload?.connection;
    if (connection && typeof connection === 'object') {
      const conn = connection as {
        id?: unknown;
        dbType?: unknown;
        database?: unknown;
        host?: unknown;
      };
      const id = typeof conn.id === 'string' ? conn.id : '';
      const dbType = typeof conn.dbType === 'string' ? conn.dbType : '?';
      const database = typeof conn.database === 'string' ? conn.database : undefined;
      const host = typeof conn.host === 'string' ? conn.host : undefined;
      const dbPart = database ? `"${database}" ` : '';
      const hostPart = host ? ` @ ${host}` : '';
      const header = `Connected to ${dbPart}(${dbType})${hostPart}`;
      const typedConnection: ExplorerErrorConnection | null = id
        ? { id, dbType, database, host }
        : null;
      const explorerError: ExplorerQueryError = {
        header,
        detail: detail ?? fallback,
        connection: typedConnection
      };
      throw explorerError;
    }
    throw {
      header: 'Query failed',
      detail: detail ?? fallback,
      connection: null
    } satisfies ExplorerQueryError;
  }
  if (!response.body) {
    throw new Error('Query stream was empty.');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let names: string[] = [];
  let types: string[] = [];
  let compactHeaderLines = 0;
  let rowsReceived = 0;

  const processLine = (line: string, rows: Record<string, unknown>[]): boolean => {
    if (!line.trim()) return false;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return false;
    }

    if (Array.isArray(parsed)) {
      if (compactHeaderLines === 0) {
        names = parsed.filter((name): name is string => typeof name === 'string');
        compactHeaderLines += 1;
        return false;
      }

      if (compactHeaderLines === 1) {
        types = parsed.filter((type): type is string => typeof type === 'string');
        compactHeaderLines += 1;
        callbacks.onMeta(
          names.map((name, index) => ({ name, type: types[index] ?? 'String' })),
          queryId
        );
        return false;
      }

      if (rowsReceived < maxResultRows) {
        const row: Record<string, unknown> = {};
        names.forEach((name, index) => {
          row[name] = parsed[index] ?? null;
        });
        rows.push(row);
        rowsReceived += 1;
      }
      return false;
    }

    if (!parsed || typeof parsed !== 'object') return false;
    const event = parsed as Record<string, unknown>;
    if (event.t === 'm') {
      names = Array.isArray(event.names)
        ? event.names.filter((name): name is string => typeof name === 'string')
        : [];
      const types = Array.isArray(event.types) ? event.types : [];
      const columns: QueryColumn[] = names.map((name, index) => ({
        name,
        type: typeof types[index] === 'string' ? types[index] : 'String'
      }));
      callbacks.onMeta(columns, typeof event.qid === 'string' ? event.qid : queryId);
      return false;
    }
    if (event.t === 'q') {
      callbacks.onTiming?.(typeof event.elapsed === 'number' ? event.elapsed : 0);
      return false;
    }
    if (event.t === 'e') {
      callbacks.onEnd(
        parseStatistics(event.stats),
        typeof event.rows === 'number' ? event.rows : rowsReceived
      );
      return true;
    }
    if (event.t === 'err') {
      callbacks.onError(typeof event.message === 'string' ? event.message : 'Query stream failed.');
      return true;
    }

    return false;
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const rows: Record<string, unknown>[] = [];
      let completed = false;
      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        completed = processLine(buffer.slice(0, newline).trim(), rows) || completed;
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
      }
      if (rows.length) callbacks.onRows(rows);
      if (completed) return;
    }

    if (buffer.trim()) {
      const rows: Record<string, unknown>[] = [];
      const completed = processLine(buffer.trim(), rows);
      if (rows.length) callbacks.onRows(rows);
      if (completed) return;
    }
    callbacks.onEnd({ elapsed: 0, rows_read: 0, bytes_read: 0 }, rowsReceived);
  } finally {
    reader.releaseLock();
  }
}

export async function formatExplorerSql(sql: string, dialect = 'clickhouse'): Promise<string> {
  const response = await gatewayFetch(
    gatewayApiPath('/api/query/format', '/api/data-explorer/format'),
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql, dialect })
    }
  );
  const payload = (await response.json().catch(() => null)) as ApiEnvelope<{ sql: string }> | null;
  if (!response.ok || !payload?.success || !payload.data) {
    throw new Error(errorMessage(payload, `Unable to format SQL (HTTP ${response.status}).`));
  }
  return payload.data.sql;
}
