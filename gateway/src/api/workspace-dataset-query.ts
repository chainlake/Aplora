import { canView } from '../permissions';
import type { ResourcePermission, ViewContext } from '../permissions/types';
import { datasetVersionStorageKey } from '../lib/workspace-dataset-keys';
import type { Env, Identity } from '../types';

export const WORKSPACE_DATASETS_CONNECTION_ID = '__workspace_datasets__';
export const WORKSPACE_DATASETS_DATABASE = 'datasets';
export const WORKSPACE_DATASETS_MAX_SAMPLE_ROWS = 100;

export interface WorkspaceDatasetVersion {
  table: string;
  datasetId: string;
  versionId: string;
  versionNumber: number;
  storageKey: string;
  schema: unknown[];
  rowCount: number;
  datasetName: string;
  current: boolean;
}

export interface WorkspaceDatasetCatalog {
  orgId: string;
  bucket: string;
  versions: Map<string, WorkspaceDatasetVersion>;
}

export interface WorkspaceDatasetCatalogRow {
  org_id: string;
  dataset_id: string;
  dataset_name: string;
  current_version_id: string | null;
  dataset_status: string;
  version_id: string;
  version_number: number;
  storage_key: string;
  schema_json: string;
  row_count: number;
  version_status: string;
}

function canonicalTable(datasetId: string, versionNumber: number): string | null {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(datasetId)) return null;
  if (!Number.isSafeInteger(versionNumber) || versionNumber < 1) return null;
  return `ds_${datasetId.replaceAll('-', '').toLowerCase()}_v${versionNumber}`;
}

function validUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function schemaFields(value: string): unknown[] {
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed)) return parsed;
    if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { fields?: unknown }).fields)) {
      return (parsed as { fields: unknown[] }).fields;
    }
  } catch {
    // Invalid persisted schema is omitted rather than exposed as trusted metadata.
  }
  return [];
}

/** Pure allowlist builder; rows must already be limited to caller-visible permissions. */
export function buildWorkspaceDatasetCatalog(
  orgId: string,
  rows: readonly WorkspaceDatasetCatalogRow[],
  bucket = ''
): WorkspaceDatasetCatalog {
  const versions = new Map<string, WorkspaceDatasetVersion>();
  for (const row of rows) {
    if (row.org_id !== orgId || row.dataset_status !== 'ready' || row.version_status !== 'ready') continue;
    if (!validUuid(row.version_id)) continue;
    if (row.storage_key !== datasetVersionStorageKey(orgId, row.dataset_id, row.version_id)) continue;
    const table = canonicalTable(row.dataset_id, row.version_number);
    if (!table || versions.has(table)) continue;
    versions.set(table, {
      table,
      datasetId: row.dataset_id,
      versionId: row.version_id,
      versionNumber: row.version_number,
      storageKey: row.storage_key,
      schema: schemaFields(row.schema_json),
      rowCount: row.row_count,
      datasetName: row.dataset_name,
      current: row.current_version_id === row.version_id
    });
  }
  return { orgId, bucket, versions };
}

function parseSharedUsers(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

interface PermissionRow {
  resource_id: string;
  id: string;
  org_id: string;
  owner_user_id: string;
  scope: ResourcePermission['scope'];
  shared_with_users: string;
  promoted_by: string | null;
  promoted_at: string | null;
  created_at: string;
  updated_at: string;
}

/** Load ready versions from the active org, filtering every dataset through canView. */
export async function loadWorkspaceDatasetCatalog(env: Env, ctx: Identity): Promise<WorkspaceDatasetCatalog> {
  const orgId = ctx.organizationId ?? ctx.orgId;
  let rows: { results: Array<WorkspaceDatasetCatalogRow & PermissionRow & {
    permission_id: string; permission_created_at: string; permission_updated_at: string;
  }> };
  try {
    rows = await env.DB.prepare(
      `SELECT d.org_id, d.id AS dataset_id, d.name AS dataset_name, d.current_version_id,
              d.status AS dataset_status, v.id AS version_id, v.version_number, v.storage_key,
              v.schema_json, v.row_count, v.status AS version_status,
              rp.id AS permission_id, rp.owner_user_id, rp.scope, rp.shared_with_users,
              rp.promoted_by, rp.promoted_at, rp.created_at AS permission_created_at,
              rp.updated_at AS permission_updated_at
         FROM workspace_datasets d
         JOIN workspace_dataset_versions v ON v.dataset_id = d.id AND v.org_id = d.org_id
         JOIN resource_permissions rp ON rp.resource_type = 'dataset' AND rp.resource_id = d.id AND rp.org_id = d.org_id
        WHERE d.org_id = ? AND d.status = 'ready' AND v.status = 'ready'
        ORDER BY d.name, v.version_number DESC`
    ).bind(orgId).all<WorkspaceDatasetCatalogRow & PermissionRow & {
      permission_id: string; permission_created_at: string; permission_updated_at: string;
    }>();
  } catch {
    // Older/incomplete test fixtures (and a partially applied deployment) may
    // not have Plan 002's catalog yet. Fail closed: never invent a source.
    return buildWorkspaceDatasetCatalog(orgId, [], env.MINIO_BUCKET || 'chainlake-agent-files');
  }

  const view: ViewContext = {
    identity: { sub: ctx.sub, orgId, organizationRole: ctx.organizationRole, platformRole: ctx.platformRole }
  };
  const visibleRows: WorkspaceDatasetCatalogRow[] = [];
  for (const row of rows.results) {
    const permission: ResourcePermission = {
      id: row.permission_id,
      resourceType: 'dataset',
      resourceId: row.dataset_id,
      orgId: row.org_id,
      ownerUserId: row.owner_user_id,
      scope: row.scope,
      sharedWithUsers: parseSharedUsers(row.shared_with_users),
      promotedBy: row.promoted_by,
      promotedAt: row.promoted_at,
      createdAt: row.permission_created_at,
      updatedAt: row.permission_updated_at
    };
    if (canView(view, permission)) visibleRows.push(row);
  }
  // Match agent-files.ts bucketFor fallback without importing it (that module
  // depends on connector.ts, which owns this resolver).
  return buildWorkspaceDatasetCatalog(orgId, visibleRows, env.MINIO_BUCKET || 'chainlake-agent-files');
}

type SqlToken = { kind: 'word' | 'quoted' | 'string' | 'comment' | 'punct'; value: string; start: number; end: number };

function tokenize(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  for (let i = 0; i < sql.length;) {
    const start = i;
    const c = sql[i]!;
    if (/\s/.test(c)) { i++; continue; }
    if (c === '-' && sql[i + 1] === '-') {
      i += 2; while (i < sql.length && sql[i] !== '\n') i++;
      tokens.push({ kind: 'comment', value: sql.slice(start, i), start, end: i }); continue;
    }
    if (c === '/' && sql[i + 1] === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i = Math.min(sql.length, i + 2);
      tokens.push({ kind: 'comment', value: sql.slice(start, i), start, end: i }); continue;
    }
    if (c === '\'') {
      i++;
      while (i < sql.length) {
        if (sql[i] === '\'' && sql[i + 1] === '\'') { i += 2; continue; }
        if (sql[i++] === '\'') break;
      }
      tokens.push({ kind: 'string', value: sql.slice(start, i), start, end: i }); continue;
    }
    if (c === '"' || c === '`') {
      i++;
      while (i < sql.length) {
        if (sql[i] === c && sql[i + 1] === c) { i += 2; continue; }
        if (sql[i++] === c) break;
      }
      tokens.push({ kind: 'quoted', value: sql.slice(start, i), start, end: i }); continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      i++; while (i < sql.length && /[A-Za-z0-9_$]/.test(sql[i]!)) i++;
      tokens.push({ kind: 'word', value: sql.slice(start, i), start, end: i }); continue;
    }
    i++;
    tokens.push({ kind: 'punct', value: c, start, end: i });
  }
  return tokens;
}

function identifier(token: SqlToken | undefined): string | null {
  if (!token || (token.kind !== 'word' && token.kind !== 'quoted')) return null;
  if (token.kind === 'word') return token.value.toLowerCase();
  const quote = token.value[0];
  if (quote !== '"' && quote !== '`') return null;
  return token.value.slice(1, -1).replaceAll(quote + quote, quote).toLowerCase();
}

// DuckDB 0.10.3's httpfs-enabled runtime includes file/network readers and
// supports scalar/table functions that can open ungoverned paths, execute
// dynamic SQL, inspect secrets, or mutate storage. Block function-call tokens
// (not argument text) so URLs composed from literals or supplied as binds do
// not evade the tenant boundary. The prefix/suffix groups cover format-specific
// readers/writers and scan functions; the explicit names cover non-I/O-shaped
// side effects and sensitive catalog functions.
const BLOCKED_WORKSPACE_FUNCTIONS: readonly RegExp[] = [
  /^http[a-z0-9_]*$/,
  /^read_[a-z0-9_]+$/,
  /^write_[a-z0-9_]+$/,
  /^[a-z0-9_]*_scan$/,
  /^scan_[a-z0-9_]+$/,
  /^pragma_[a-z0-9_]+$/,
  /^parquet_[a-z0-9_]+$/,
  /^csv_[a-z0-9_]+$/,
  /^duckdb_[a-z0-9_]+$/,
  /^(?:aws|azure|gcs|s3|file|fs|export|import|shell|system|postgres|mysql|sqlite|iceberg|delta|arrow|sqlserver)_[a-z0-9_]+$/,
  /^(?:glob|query|query_table|load_extension|install_extension|nextval|setval|currval|checkpoint|force_checkpoint|copy_file|remove_file|export_database|import_database|duckdb_execute|httpfs|getenv|get_environment_variable|readfile|writefile|getvariable|setvariable|current_setting)$/
];

function hasBlockedWorkspaceFunctionCall(tokens: readonly SqlToken[]): boolean {
  return tokens.some((token, index) => {
    const name = identifier(token);
    return name !== null && tokens[index + 1]?.value === '(' &&
      BLOCKED_WORKSPACE_FUNCTIONS.some((pattern) => pattern.test(name));
  });
}

/** Rewrite only canonical catalog table refs; all other table access fails closed. */
export function rewriteWorkspaceDatasetSql(sql: string, catalog: WorkspaceDatasetCatalog): string {
  const tokens = tokenize(sql);
  const significant = tokens.filter((token) => token.kind !== 'comment');
  const code = significant.filter((token) => token.kind !== 'string');
  if (!/^\s*(SELECT|WITH)\b/i.test(sql) || /;/.test(code.map((token) => token.value).join(''))) {
    throw new Error('Workspace dataset SQL must be one read-only SELECT or WITH statement.');
  }
  if (hasBlockedWorkspaceFunctionCall(code)) {
    throw new Error('External, mutating, and sensitive functions are not allowed for workspace datasets.');
  }
  if (tokens.some((token) => token.kind === 'string' && /(?:s3:\/\/|https?:\/\/)/i.test(token.value))) {
    throw new Error('Raw storage URIs are not allowed for workspace datasets.');
  }

  const replacements: Array<{ start: number; end: number; value: string }> = [];
  const localNames = new Set<string>();
  for (let i = 0; i < code.length - 2; i++) {
    const name = identifier(code[i]);
    if (name && identifier(code[i + 1]) === 'as' && code[i + 2]?.value === '(') localNames.add(name);
  }
  let tableReferences = 0;
  let expectTable = false;
  let fromDepth = 0;
  let activeFrom = false;
  for (let i = 0; i < code.length; i++) {
    const token = code[i]!;
    if (token.value === '(') fromDepth++;
    if (token.value === ')') fromDepth = Math.max(0, fromDepth - 1);
    const word = identifier(token);
    if (token.kind === 'word' && ['on', 'using', 'where', 'group', 'order', 'having', 'limit', 'qualify', 'union', 'except', 'intersect', 'window', 'returning'].includes(word ?? '') && fromDepth === 0) {
      activeFrom = false;
      expectTable = false;
    }
    if (token.kind === 'word' && (word === 'from' || word === 'join')) {
      activeFrom = true;
      expectTable = true;
      continue;
    }
    if (activeFrom && token.value === ',' && fromDepth === 0) { expectTable = true; continue; }
    if (!expectTable || token.kind === 'comment') continue;
    if (token.value === '(') {
      // A derived table is safe only insofar as every nested FROM/JOIN is
      // independently checked below against this same allowlist.
      expectTable = false;
      activeFrom = false;
      continue;
    }
    const firstName = identifier(token);
    if (!firstName) throw new Error('Every workspace dataset table must use its canonical generated name.');
    let start = token.start;
    let end = token.end;
    let tableName = firstName;
    let next = code[i + 1];
    if (next?.value === '.') {
      const second = code[i + 2];
      if (firstName !== WORKSPACE_DATASETS_DATABASE || !second) throw new Error('Only the fixed datasets database qualifier is allowed.');
      const secondName = identifier(second);
      if (!secondName) throw new Error('Every workspace dataset table must use its canonical generated name.');
      tableName = secondName;
      end = second.end;
      i += 2;
      next = code[i + 1];
    }
    const entry = catalog.versions.get(tableName);
    if (!entry) {
      if (localNames.has(tableName)) {
        expectTable = false;
        continue;
      }
      throw new Error(`Unknown or unavailable workspace dataset table: ${tableName}.`);
    }
    if (next?.value === '(') throw new Error('Table functions are not allowed for workspace datasets.');
    if (!/^[A-Za-z0-9.-]+$/.test(catalog.bucket)) throw new Error('Workspace dataset storage bucket is invalid.');
    const uri = `s3://${catalog.bucket}/${entry.storageKey}`.replaceAll("'", "''");
    replacements.push({ start, end, value: `read_parquet('${uri}')` });
    tableReferences++;
    expectTable = false;
  }
  if (expectTable) throw new Error('Incomplete workspace dataset table reference.');
  if (tableReferences === 0) throw new Error('Workspace dataset queries must reference an authorized dataset table.');
  // URLs outside quoted literals/comments are never valid table syntax here.
  const scrubbed = tokens.filter((token) => token.kind !== 'string' && token.kind !== 'comment').map((token) => token.value).join('');
  if (/(?:s3:\/\/|https?:\/\/)/i.test(scrubbed)) throw new Error('Raw storage URIs are not allowed for workspace datasets.');
  let rewritten = sql;
  for (const replacement of replacements.sort((a, b) => b.start - a.start)) {
    rewritten = rewritten.slice(0, replacement.start) + replacement.value + rewritten.slice(replacement.end);
  }
  return rewritten;
}

export function generatedDatasetTableName(datasetId: string, versionNumber: number): string | null {
  return canonicalTable(datasetId, versionNumber);
}
