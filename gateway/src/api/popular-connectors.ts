import { json } from '../lib/http';
import { DEFAULT_CONNECTOR_URL, headersFn } from '../connectors/connector';
import type { Env, Identity } from '../types';

const POPULAR_LIMIT = 8;
const UPSTREAM_TIMEOUT_MS = 4000;

// Built-in snapshot of the global database popularity ranking (DB-Engines-style),
// used as the "global ranking" source for the Popular list. Entries whose names
// don't resolve to a connector-supported db_type are dropped during merging, so
// unsupported databases simply never surface here.
const GLOBAL_RANKING: Array<{ name: string; score: number }> = [
  { name: 'PostgreSQL', score: 100 },
  { name: 'MySQL', score: 97 },
  { name: 'Microsoft SQL Server', score: 90 },
  { name: 'MongoDB', score: 87 },
  { name: 'SQLite', score: 83 },
  { name: 'Oracle', score: 79 },
  { name: 'Redis', score: 76 },
  { name: 'Snowflake', score: 72 },
  { name: 'Elasticsearch', score: 69 },
  { name: 'MariaDB', score: 65 },
  { name: 'ClickHouse', score: 59 },
  { name: 'BigQuery', score: 54 },
  { name: 'DuckDB', score: 49 },
  { name: 'IBM Db2', score: 44 }
];

// External ranking names / common aliases → connector registry db_type keys.
// Unknown names are skipped — the connector simply doesn't support them.
const RANKING_ALIAS_TO_DB_TYPE: Record<string, string> = {
  postgresql: 'postgresql',
  PostgreSQL: 'postgresql',
  postgres: 'postgresql',
  mysql: 'mysql',
  MySQL: 'mysql',
  mariadb: 'mariadb',
  MariaDB: 'mariadb',
  sqlite: 'sqlite',
  SQLite: 'sqlite',
  duckdb: 'duckdb',
  DuckDB: 'duckdb',
  mssql: 'mssql',
  sqlserver: 'mssql',
  'sql server': 'mssql',
  'Microsoft SQL Server': 'mssql',
  oracle: 'oracle',
  Oracle: 'oracle',
  snowflake: 'snowflake',
  Snowflake: 'snowflake',
  bigquery: 'bigquery',
  BigQuery: 'bigquery',
  redshift: 'redshift',
  Redshift: 'redshift',
  databricks: 'databricks',
  Databricks: 'databricks',
  elasticsearch: 'elasticsearch',
  Elasticsearch: 'elasticsearch',
  opensearch: 'opensearch',
  OpenSearch: 'opensearch',
  clickhouse: 'clickhouse',
  ClickHouse: 'clickhouse',
  cockroachdb: 'cockroachdb',
  CockroachDB: 'cockroachdb',
  timescaledb: 'timescaledb',
  TimescaleDB: 'timescaledb',
  mongodb: 'mongodb',
  MongoDB: 'mongodb',
  redis: 'redis',
  Redis: 'redis'
};

interface ConnectorTypeDef {
  name: string;
  label: string;
  parameters: unknown[];
  supports_schemas?: boolean;
  import_error?: string | null;
}

export interface PopularConnectorItem extends ConnectorTypeDef {
  /** Number of platform data connections using this type (source: 'platform'). */
  popularity?: number;
  /** Ranking score from the global popularity ranking (source: 'global_ranking'). */
  rankScore?: number;
  source: 'platform' | 'global_ranking' | 'alphabetical';
}

/**
 * FIXED bug found live (same session as connector-proxy.ts's own
 * fix): this file had its OWN, third independent copy of the
 * connector-auth-header logic -- Content-Type + CF-Access-* only, same
 * as connector-proxy.ts's now-fixed bug, missing the X-Internal-Token
 * header chainlake-connector's own middleware actually checks. Unlike
 * that fix (a visible 401 in the browser console, since that's a
 * browser-to-gateway call), THIS failure was invisible from the browser
 * entirely -- the upstream fetchConnectorTypes() call below is
 * gateway-to-connector, and its own try/catch deliberately swallows any
 * failure and falls back to an empty list (`catch { connectorTypes = [];
 * }`, so a genuinely-down connector service doesn't take out the whole
 * "Add data source" dialog) -- which is exactly why this manifested as a
 * silently empty "Popular" list with no error anywhere, rather than a
 * second visible 401.
 *
 * Now reuses connector.ts's own exported `headersFn` instead of this
 * file's own now-removed local copy -- one correct implementation, not
 * three that can (and did) drift apart.
 */

async function fetchWithTimeout(url: string, timeoutMs: number, init: RequestInit = {}): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchConnectorTypes(env: Env): Promise<ConnectorTypeDef[]> {
  const baseUrl = env.CONNECTOR_ORIGIN || DEFAULT_CONNECTOR_URL;
  const res = await fetchWithTimeout(`${baseUrl}/connectors/types`, UPSTREAM_TIMEOUT_MS, {
    headers: headersFn(env)
  });
  if (!res.ok) throw new Error(`Connector types request failed (${res.status})`);
  const data = (await res.json()) as unknown;
  if (!Array.isArray(data)) throw new Error('Connector types response is not an array');
  return data as ConnectorTypeDef[];
}

/**
 * GET /api/connectors/popular
 *
 * The Add Data Source dialog's "Popular" list. Two sources are merged:
 *   1. Platform connections — db_types actually in use across the platform,
 *      ranked by connection count (most relevant to this deployment).
 *   2. Global ranking — the built-in DB-Engines-style snapshot, filling the
 *      remaining slots in ranking order.
 * Deduped, then padded alphabetically so a sparse data set still fills the list.
 */
export async function handlePopularConnectors(env: Env, _ctx: Identity): Promise<Response> {
  let connectorTypes: ConnectorTypeDef[];
  try {
    connectorTypes = await fetchConnectorTypes(env);
  } catch {
    connectorTypes = [];
  }
  const typeByName = new Map(connectorTypes.map((t) => [t.name, t]));
  const supported = new Set(typeByName.keys());

  // 1) Platform usage: count live connections per db_type (platform-wide).
  const platformCounts = new Map<string, number>();
  try {
    const rows = await env.DB.prepare(
      'SELECT db_type AS dbType, COUNT(*) AS cnt FROM data_connections GROUP BY db_type'
    ).all<{ dbType: string; cnt: number }>();
    for (const row of rows.results) {
      platformCounts.set(row.dbType, (platformCounts.get(row.dbType) ?? 0) + row.cnt);
    }
  } catch {
    // DB failure shouldn't break the whole list — fall through to ranking-only.
  }

  const ranked: PopularConnectorItem[] = [];
  const seen = new Set<string>();

  // Platform-connected types first, by connection count desc.
  const platformTypes = [...platformCounts.entries()]
    .filter(([dbType]) => supported.has(dbType))
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  for (const [dbType, count] of platformTypes) {
    ranked.push({ ...typeByName.get(dbType)!, popularity: count, source: 'platform' });
    seen.add(dbType);
  }

  // Then fill with the global ranking (skip types already included).
  for (const entry of GLOBAL_RANKING) {
    if (ranked.length >= POPULAR_LIMIT) break;
    const dbType = RANKING_ALIAS_TO_DB_TYPE[entry.name] ?? (typeByName.has(entry.name) ? entry.name : undefined);
    if (!dbType || !supported.has(dbType) || seen.has(dbType)) continue;
    ranked.push({ ...typeByName.get(dbType)!, rankScore: entry.score, source: 'global_ranking' });
    seen.add(dbType);
  }

  // Finally pad alphabetically so a sparse data set still shows a full list.
  if (ranked.length < POPULAR_LIMIT) {
    const remaining = [...supported].filter((dbType) => !seen.has(dbType)).sort((a, b) => a.localeCompare(b));
    for (const dbType of remaining) {
      if (ranked.length >= POPULAR_LIMIT) break;
      ranked.push({ ...typeByName.get(dbType)!, source: 'alphabetical' });
    }
  }

  return json({ success: true, data: ranked.slice(0, POPULAR_LIMIT) });
}
