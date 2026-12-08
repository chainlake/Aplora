export interface ExplorerTable {
  name: string;
  type: 'table' | 'view';
}

/** Top-level database node in the lazy explorer sidebar tree. */
export interface ExplorerDatabaseNode {
  name: string;
  /** True when expanding this database reveals a schema level (PostgreSQL). */
  has_schemas: boolean;
}

/**
 * Slim connection summary the explorer sidebar needs to render one tree
 * group per data source. Built on the gateway's
 * `connectionSummary()` (`src/api/explorer.ts`); `database` comes from the
 * connector's DSN binding (`config.database`), not the connection's display
 * name -- this is what the cross-database check in connector.ts raises
 * against, so it's the value the user needs to see.
 */
export interface ExplorerConnection {
  id: string;
  name: string;
  dbType: string;
  database?: string;
}

/**
 * Multi-connection explorer response. The gateway always echoes the
 * resolved connection back so the sidebar can label the tree ("this
 * group belongs to <name>") and so the active indicator has a stable id
 * to compare against without a second round trip.
 */
export interface ExplorerDatabasesResponse {
  connection: ExplorerConnection;
  databases: ExplorerDatabaseNode[];
}

/** Schema node shown below a database (PostgreSQL only). */
export interface ExplorerSchemaNode {
  name: string;
}

export interface QueryColumn {
  name: string;
  type: string;
}

export interface QueryStatistics {
  elapsed: number;
  response_time?: number;
  rows_read: number;
  bytes_read: number;
}

export interface ExplorerColumnDefinition {
  name: string;
  type: string;
  default_kind?: string;
  default_expression?: string;
  comment?: string;
}

export interface ExplorerTableDetails {
  database: string;
  table: string;
  engine?: string;
  comment?: string;
  total_rows?: string | number;
  total_bytes?: string | number;
  partition_key?: string;
  sorting_key?: string;
  primary_key?: string;
  columns: ExplorerColumnDefinition[];
  create_table_query?: string;
}

export interface ExplorerDatabaseDetails {
  database: string;
  engine?: string;
  comment?: string;
  table_count?: string | number;
  total_bytes?: string | number;
}

export interface ExplorerTableSample {
  meta: QueryColumn[];
  data: Record<string, unknown>[];
  rows?: number;
  statistics?: QueryStatistics;
}

export interface ExplorerIntellisense {
  functions: Array<{
    name: string;
    is_aggregate: boolean;
    description: string;
    syntax: string;
  }>;
  keywords: string[];
}

export interface QueryStreamCallbacks {
  onMeta: (columns: QueryColumn[], queryId: string) => void;
  onRows: (rows: Record<string, unknown>[]) => void;
  onEnd: (statistics: QueryStatistics, totalRows: number) => void;
  onError: (message: string) => void;
  onTiming?: (elapsedSeconds: number) => void;
}

export type QueryHistoryStatus = 'running' | 'success' | 'failed' | 'timeout' | 'cancelled';

export interface QueryHistoryEntry {
  id: string;
  sql: string;
  database?: string | null;
  status: QueryHistoryStatus;
  rowCount?: number | null;
  durationMs?: number | null;
  error?: string | null;
  createdAt: string;
}

/**
 * Connection metadata attached to a structured error envelope from the
 * gateway (Batch 3). The `host` field is sourced from the DSN at
 * `getConnectionById` time on the gateway; it's the same string the
 * user sees in the Data Sources dialog ("host: db.example.com") and
 * what the explorer's error banner deep-links to.
 */
export interface ExplorerErrorConnection {
  id: string;
  dbType: string;
  database?: string;
  host?: string;
}

/**
 * Structured error surfaced to the explorer when a query fails. The
 * workspace renders `header` as a clickable line (host jumps to Data
 * Sources) and `detail` as the underlying error body. `connection` is
 * `null` for pre-structured failures (network drop, parse error,
 * legacy gateway) -- in that case the workspace falls back to a plain
 * `header` + `detail` layout with no deep-link.
 */
export interface ExplorerQueryError {
  header: string;
  detail: string;
  connection: ExplorerErrorConnection | null;
}

/** Plain-text rendering of an `ExplorerQueryError` (history, logs, toasts). */
export function formatExplorerQueryError(error: ExplorerQueryError): string {
  return error.detail ? `${error.header}\n\n${error.detail}` : error.header;
}
