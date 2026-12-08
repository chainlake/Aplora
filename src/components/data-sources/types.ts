export interface ConnectorParameter {
  name: string;
  type: 'string' | 'int';
  label: string;
  required: boolean;
  default?: string | number;
  tags?: string[];
  valid_values?: string[];
}

export interface ConnectorType {
  name: string;
  label: string;
  parameters: ConnectorParameter[];
  import_error?: string;
}

/** A connector type enriched with popularity metadata from GET /api/connectors/popular. */
export interface PopularConnectorType extends ConnectorType {
  /** Number of platform data connections using this type (source: 'platform'). */
  popularity?: number;
  /** Ranking score from the global popularity API (source: 'global_ranking'). */
  rankScore?: number;
  source?: 'platform' | 'global_ranking' | 'alphabetical';
}

export interface DataConnection {
  id: string;
  name: string;
  db_type: string;
  config: {
    host: string;
    port: number;
    user: string;
    password: string;
    database: string;
  };
  /** Resource-permission scope. Connections are created at org scope. */
  scope?: 'personal' | 'org' | 'platform';
  /** Users this connection is shared with point-to-point (Batch 2 / Part 2.4). */
  shared_with_users?: string[];
  /** User id that created the connection. 'unknown' for backfilled rows. */
  created_by?: string | null;
}

export interface TestResult {
  ok: boolean;
  error?: string;
}
