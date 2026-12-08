import { DeleteObjectCommand } from '@aws-sdk/client-s3';
import { requireMfaComplianceForActiveOrg } from '../auth/mfa-enforcement';
import { checkQuotaExceeded } from './org-billing';
import { sheetsFromSchemaJson } from './agent-files';
import { canMutateResource, canView, getResourcePermission, upsertResourcePermission } from '../permissions';
import type { ResourcePermission, ViewContext } from '../permissions/types';
import { DEFAULT_CONNECTOR_URL, headersFn } from '../connectors/connector';
import { bucketFor, s3For } from './agent-files';
import { failure, json } from '../lib/http';
import { uploadOwnerOrgIds } from './upload-scope';
import { datasetVersionStorageKey, workspaceStorageSegment } from '../lib/workspace-dataset-keys';
import type { Env, Identity } from '../types';

const PURGE_CONFIRMATION_TTL_MS = 5 * 60 * 1000;
const MAX_SOURCES = 8;
const MAX_SQL_LENGTH = 100_000;
const MAX_ERROR_SUMMARY = 240;
let datasetFetchForTests: typeof fetch | undefined;
let datasetS3ForTests: { send(command: unknown): Promise<unknown> } | undefined;

export function __setDatasetFetchForTests(fetcher: typeof fetch | undefined): void {
  datasetFetchForTests = fetcher;
}

export function __setDatasetS3ClientForTests(client: { send(command: unknown): Promise<unknown> } | undefined): void {
  datasetS3ForTests = client;
}

export type SourceRef =
  | { id: string; kind: 'upload'; fileId: string; sheet?: string }
  | { id: string; kind: 'dataset_version'; datasetId: string; versionId: string };

interface ConnectorInput {
  source_id: string;
  bucket: string;
  key: string;
  mime: 'text/csv' | 'application/parquet';
}

export interface DatasetRow {
  id: string;
  org_id: string;
  name: string;
  description: string | null;
  current_version_id: string | null;
  status: 'draft' | 'ready' | 'deleting' | 'deleted';
  created_by: string;
  created_at: string;
  updated_at: string;
}

interface VersionRow {
  id: string;
  dataset_id: string;
  org_id: string;
  version_number: number;
  storage_key: string;
  transform_sql: string;
  source_refs_json: string;
  schema_json: string;
  row_count: number;
  size_bytes: number;
  sha256: string;
  status: 'building' | 'ready' | 'failed' | 'purging' | 'purged';
  created_by: string;
  created_at: string;
  /** Notebook lineage (0070): null/empty when published without a notebook. */
  notebook_id: string | null;
  notebook_cell_hashes_json: string;
  metric_id: string | null;
}

interface RunRow {
  id: string;
  dataset_id: string | null;
  version_id: string | null;
  operation: string;
  status: string;
  error_summary: string | null;
  started_at: string;
  ended_at: string | null;
}

function activeOrg(ctx: Identity): string {
  return ctx.organizationId ?? ctx.orgId;
}

function viewContext(ctx: Identity, orgId: string): ViewContext {
  return {
    identity: {
      sub: ctx.sub,
      orgId,
      organizationRole: ctx.organizationRole,
      platformRole: ctx.platformRole
    }
  };
}

function parseObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/** Shared source-ref parser for data-prep payloads (datasets + notebooks). */
export function parseSources(value: unknown): SourceRef[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_SOURCES) return null;
  const out: SourceRef[] = [];
  const aliases = new Set<string>();
  for (const item of value) {
    const source = parseObject(item);
    if (!source || typeof source.id !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(source.id) || aliases.has(source.id)) return null;
    aliases.add(source.id);
    if (source.kind === 'upload' && typeof source.fileId === 'string' && source.fileId && (source.sheet === undefined || typeof source.sheet === 'string')) {
      out.push({ id: source.id, kind: 'upload', fileId: source.fileId, ...(source.sheet ? { sheet: source.sheet } : {}) });
    } else if (
      source.kind === 'dataset_version' &&
      typeof source.datasetId === 'string' && source.datasetId &&
      typeof source.versionId === 'string' && source.versionId
    ) {
      out.push({ id: source.id, kind: 'dataset_version', datasetId: source.datasetId, versionId: source.versionId });
    } else {
      return null;
    }
  }
  return out;
}

function parseSql(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= MAX_SQL_LENGTH ? value : null;
}

/** Optional notebook lineage inputs on publish. Unknown/oversized values
 *  are rejected; absent values stay null (non-notebook publish flows). */
function parseNotebookId(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : undefined;
}

function parseCellHashes(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 200) return undefined;
  if (!value.every((h) => typeof h === 'string' && /^[0-9a-f]{1,16}$/.test(h))) return undefined;
  return value as string[];
}

function parseMetricId(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  return typeof value === 'string' && value.length > 0 && value.length <= 64 ? value : undefined;
}

function safeErrorSummary(_error: unknown): string {
  // Never persist upstream exception text; it may contain SQL, source values,
  // object keys, or connector details. This fixed summary is bounded by design.
  return 'Dataset operation failed.';
}

export { workspaceStorageSegment };
const datasetKey = datasetVersionStorageKey;

async function loadVisiblePermission(env: Env, ctx: Identity, datasetId: string, orgId: string): Promise<ResourcePermission | null> {
  const permission = await getResourcePermission(env, 'dataset', datasetId);
  if (!permission || permission.orgId !== orgId || !canView(viewContext(ctx, orgId), permission)) return null;
  return permission;
}

/** Visible ready dataset row or null (never throws for invisible/missing —
 *  the caller maps null to 404 so existence is not probeable). */
export async function loadVisibleDataset(
  env: Env,
  ctx: Identity,
  datasetId: string
): Promise<DatasetRow | null> {
  const orgId = activeOrg(ctx);
  if (!(await loadVisiblePermission(env, ctx, datasetId, orgId))) return null;
  return env.DB.prepare(
    "SELECT * FROM workspace_datasets WHERE id = ? AND org_id = ? AND status = 'ready' LIMIT 1"
  ).bind(datasetId, orgId).first<DatasetRow>();
}

async function loadMutablePermission(env: Env, ctx: Identity, datasetId: string, orgId: string): Promise<ResourcePermission | null> {
  const permission = await loadVisiblePermission(env, ctx, datasetId, orgId);
  if (!permission || !(await canMutateResource(ctx, permission))) return null;
  return permission;
}

async function resolveSources(env: Env, ctx: Identity, orgId: string, refs: SourceRef[]): Promise<ConnectorInput[] | null> {
  const inputs: ConnectorInput[] = [];
  const bucket = bucketFor(env);
  for (const ref of refs) {
    if (ref.kind === 'upload') {
      const row = await env.DB.prepare(
        `SELECT id, mime, storage_key, schema_json
           FROM agent_uploads
          WHERE id = ? AND org_id IN (?, ?) AND user_id = ? AND kind = 'table'
            AND status = 'ready' AND is_ephemeral = 0 AND expires_at > ? AND superseded_by IS NULL
          LIMIT 1`
      ).bind(ref.fileId, ...uploadOwnerOrgIds(ctx), ctx.sub, new Date().toISOString()).first<{
        id: string;
        mime: string;
        storage_key: string;
        schema_json: string | null;
      }>();
      if (!row) return null;
      if (row.mime === 'text/csv') {
        if (ref.sheet) return null;
        inputs.push({ source_id: ref.id, bucket, key: row.storage_key, mime: 'text/csv' });
        continue;
      }
      const selectedSheet = ref.sheet;
      if (!selectedSheet) return null;
      const sheet = sheetsFromSchemaJson(row.schema_json).find((entry) => entry.name === selectedSheet);
      if (!sheet?.derivedKey || !sheet.derivedKey.endsWith('.parquet')) return null;
      inputs.push({ source_id: ref.id, bucket, key: sheet.derivedKey, mime: 'application/parquet' });
      continue;
    }

    const permission = await loadVisiblePermission(env, ctx, ref.datasetId, orgId);
    if (!permission) return null;
    const dataset = await env.DB.prepare(
      "SELECT id FROM workspace_datasets WHERE id = ? AND org_id = ? AND status = 'ready' LIMIT 1"
    ).bind(ref.datasetId, orgId).first<{ id: string }>();
    if (!dataset) return null;
    const version = await env.DB.prepare(
      "SELECT id, storage_key FROM workspace_dataset_versions WHERE id = ? AND dataset_id = ? AND org_id = ? AND status = 'ready' LIMIT 1"
    ).bind(ref.versionId, ref.datasetId, orgId).first<{ id: string; storage_key: string }>();
    if (!version || version.storage_key !== datasetKey(orgId, ref.datasetId, version.id)) return null;
    inputs.push({ source_id: ref.id, bucket, key: version.storage_key, mime: 'application/parquet' });
  }
  return inputs;
}

async function callConnector(env: Env, endpoint: 'profile' | 'preview' | 'materialize', payload: Record<string, unknown>, idempotencyKey?: string): Promise<Record<string, unknown> | null> {
  const origin = (env.CONNECTOR_ORIGIN || DEFAULT_CONNECTOR_URL).replace(/\/$/, '');
  const headers = headersFn(env);
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  let response: Response;
  try {
    response = await (datasetFetchForTests ?? fetch)(`${origin}/data-prep/${endpoint}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(45_000)
    });
  } catch {
    return null;
  }
  if (!response.ok) return null;
  try {
    return parseObject(await response.json());
  } catch {
    return null;
  }
}

function validMaterializeResult(value: Record<string, unknown> | null): value is Record<string, unknown> & {
  schema: unknown[]; schema_truncated: boolean; row_count: number; byte_size: number; checksum_sha256: string;
} {
  return !!value && Array.isArray(value.schema) && value.schema.length <= 1000 &&
    value.schema.every((field) => !!parseObject(field)) && typeof value.schema_truncated === 'boolean' &&
    Number.isSafeInteger(value.row_count) && (value.row_count as number) >= 0 &&
    Number.isSafeInteger(value.byte_size) && (value.byte_size as number) >= 0 &&
    typeof value.checksum_sha256 === 'string' && /^[a-fA-F0-9]{64}$/.test(value.checksum_sha256);
}

function publicVersion(version: VersionRow): Record<string, unknown> {
  const storedSchema = parseObject(safeJson(version.schema_json));
  const schema = Array.isArray(storedSchema?.fields) ? storedSchema.fields : safeJson(version.schema_json);
  let cellHashes: string[] = [];
  try {
    const parsed: unknown = JSON.parse(version.notebook_cell_hashes_json ?? '[]');
    if (Array.isArray(parsed)) cellHashes = parsed.filter((h): h is string => typeof h === 'string');
  } catch {
    cellHashes = [];
  }
  return {
    id: version.id,
    datasetId: version.dataset_id,
    versionNumber: version.version_number,
    schema,
    schemaTruncated: storedSchema?.truncated === true,
    rowCount: version.row_count,
    sizeBytes: version.size_bytes,
    sha256: version.sha256,
    status: version.status,
    createdBy: version.created_by,
    createdAt: version.created_at,
    notebookId: version.notebook_id,
    cellHashes,
    metricId: version.metric_id,
    transformSql: version.transform_sql
  };
}

/** Display-only source lineage for the catalog ("built from"). Mirrors the
 *  executable visibility of resolveSources (owner-scoped uploads,
 *  permission-gated datasets) but returns names only — never bucket, key,
 *  storage_key, or credentials. Anything unresolvable (purged source,
 *  revoked access) degrades to {available:false} without a name, so a
 *  deleted source neither breaks version history nor leaks through it. */
interface DisplaySource {
  kind: 'upload' | 'dataset_version';
  id: string;
  fileId?: string;
  name?: string;
  mime?: string;
  sheet?: string;
  datasetId?: string;
  versionId?: string;
  versionNumber?: number;
  available: boolean;
}

async function resolveVersionSources(
  env: Env, ctx: Identity, orgId: string, version: VersionRow
): Promise<DisplaySource[]> {
  const refs = parseSources(safeJson(version.source_refs_json));
  if (!refs) return [];
  const out: DisplaySource[] = [];
  for (const ref of refs) {
    if (ref.kind === 'upload') {
      const row = await env.DB.prepare(
        `SELECT name, mime FROM agent_uploads WHERE id = ? AND org_id IN (?, ?) AND user_id = ? LIMIT 1`
      ).bind(ref.fileId, ...uploadOwnerOrgIds(ctx), ctx.sub).first<{ name: string; mime: string }>();
      if (!row) {
        out.push({ kind: 'upload', id: ref.id, fileId: ref.fileId, available: false });
        continue;
      }
      out.push({
        kind: 'upload', id: ref.id, fileId: ref.fileId, name: row.name, mime: row.mime,
        ...(ref.sheet ? { sheet: ref.sheet } : {}), available: true
      });
      continue;
    }
    const permission = await loadVisiblePermission(env, ctx, ref.datasetId, orgId);
    if (!permission) {
      out.push({ kind: 'dataset_version', id: ref.id, datasetId: ref.datasetId, versionId: ref.versionId, available: false });
      continue;
    }
    const dataset = await env.DB.prepare(
      'SELECT name FROM workspace_datasets WHERE id = ? AND org_id = ? LIMIT 1'
    ).bind(ref.datasetId, orgId).first<{ name: string }>();
    const sourceVersion = await env.DB.prepare(
      'SELECT version_number, status FROM workspace_dataset_versions WHERE id = ? AND dataset_id = ? AND org_id = ? LIMIT 1'
    ).bind(ref.versionId, ref.datasetId, orgId).first<{ version_number: number; status: string }>();
    out.push({
      kind: 'dataset_version', id: ref.id, datasetId: ref.datasetId, versionId: ref.versionId,
      ...(dataset ? { name: dataset.name } : {}),
      ...(sourceVersion ? { versionNumber: sourceVersion.version_number } : {}),
      available: !!dataset && !!sourceVersion && sourceVersion.status === 'ready'
    });
  }
  return out;
}

async function publicVersionDetailed(
  env: Env, ctx: Identity, orgId: string, version: VersionRow
): Promise<Record<string, unknown>> {
  return { ...publicVersion(version), sources: await resolveVersionSources(env, ctx, orgId, version) };
}

function safeJson(value: string): unknown {
  try { return JSON.parse(value); } catch { return null; }
}

async function publicDataset(env: Env, ctx: Identity, orgId: string, dataset: DatasetRow, versions: VersionRow[]): Promise<Record<string, unknown>> {
  return {
    id: dataset.id,
    orgId: dataset.org_id,
    name: dataset.name,
    description: dataset.description,
    currentVersionId: dataset.current_version_id,
    status: dataset.status,
    createdBy: dataset.created_by,
    createdAt: dataset.created_at,
    updatedAt: dataset.updated_at,
    versions: await Promise.all(versions.map((version) => publicVersionDetailed(env, ctx, orgId, version)))
  };
}

async function handleProfile(env: Env, ctx: Identity, request: Request, preview: boolean): Promise<Response> {
  const body = parseObject(await request.json().catch(() => null));
  const refs = parseSources(body?.sources);
  if (!refs) return failure('Invalid dataset sources.', 400);
  const sql = preview ? parseSql(body?.sql) : null;
  if (preview && !sql) return failure('Invalid transformation SQL.', 400);
  const inputs = await resolveSources(env, ctx, activeOrg(ctx), refs);
  if (!inputs) return failure('One or more sources are unavailable.', 404);
  const result = await callConnector(env, preview ? 'preview' : 'profile', {
    inputs,
    ...(preview ? { sql } : {})
  });
  if (!result) return failure('Dataset preparation is temporarily unavailable.', 502);
  return json({ success: true, data: result });
}

async function existingRun(env: Env, orgId: string, actorId: string, idempotencyKey: string): Promise<RunRow | null> {
  return env.DB.prepare(
    `SELECT id, dataset_id, version_id, operation, status, error_summary, started_at, ended_at
       FROM workspace_dataset_runs WHERE org_id = ? AND actor_id = ? AND idempotency_key = ? LIMIT 1`
  ).bind(orgId, actorId, idempotencyKey).first<RunRow>();
}

function runResponse(run: RunRow, replayed: boolean): Response {
  return json({ success: true, data: { runId: run.id, datasetId: run.dataset_id, versionId: run.version_id, status: run.status, replayed } });
}

async function publish(env: Env, ctx: Identity, request: Request, datasetId?: string): Promise<Response> {
  const orgId = activeOrg(ctx);
  const idempotencyKey = request.headers.get('Idempotency-Key')?.trim();
  if (!idempotencyKey || idempotencyKey.length > 200) return failure('A valid Idempotency-Key header is required.', 400);
  const previous = await existingRun(env, orgId, ctx.sub, idempotencyKey);
  if (previous) return runResponse(previous, true);

  // Usage-based billing: block new materializations while the workspace
  // is over its storage allowance (output size unknown upfront, so this
  // is a fence on already-exceeded orgs rather than a precise charge).
  const quotaBlock = await checkQuotaExceeded(env, orgId, 'storage');
  if (quotaBlock) return quotaBlock;

  const body = parseObject(await request.json().catch(() => null));
  const refs = parseSources(body?.sources);
  const sql = parseSql(body?.sql);
  if (!refs || !sql) return failure('Invalid dataset publish request.', 400);
  // Notebook lineage (optional): the publishing notebook snapshots its id
  // + compiled cell hashes so the version records its own provenance.
  const notebookId = parseNotebookId(body?.notebookId);
  const cellHashes = parseCellHashes(body?.cellHashes);
  const metricId = parseMetricId(body?.metricId);
  if (notebookId === undefined || cellHashes === undefined || metricId === undefined) {
    return failure('Invalid dataset publish request.', 400);
  }
  if (notebookId) {
    const notebook = await env.DB.prepare(
      'SELECT id FROM workspace_notebooks WHERE id = ? AND org_id = ? LIMIT 1'
    ).bind(notebookId, orgId).first<{ id: string }>();
    if (!notebook) return failure('Notebook not found.', 404);
  }
  let dataset: DatasetRow | null = null;
  let newDataset: { name: string; description: string | null } | null = null;
  if (datasetId) {
    if (!(await loadMutablePermission(env, ctx, datasetId, orgId))) return failure('Dataset not found.', 404);
    dataset = await env.DB.prepare(
      "SELECT * FROM workspace_datasets WHERE id = ? AND org_id = ? AND status = 'ready' LIMIT 1"
    ).bind(datasetId, orgId).first<DatasetRow>();
    if (!dataset) return failure('Dataset not found.', 404);
  } else {
    if (typeof body?.name !== 'string' || !body.name.trim() || body.name.trim().length > 160 ||
        (body.description !== undefined && body.description !== null && typeof body.description !== 'string')) {
      return failure('Invalid dataset name or description.', 400);
    }
    newDataset = {
      name: body.name.trim(),
      description: typeof body.description === 'string' ? body.description.slice(0, 2000) : null
    };
  }

  // Resolve authorization before reserving a new dataset name or writing
  // permission metadata. Invalid/private sources must leave no draft behind.
  const inputs = await resolveSources(env, ctx, orgId, refs);
  if (!inputs) return failure('One or more sources are unavailable.', 404);

  let created = false;
  if (newDataset) {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    try {
      await env.DB.prepare(
        `INSERT INTO workspace_datasets (id, org_id, name, description, current_version_id, status, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, 'draft', ?, ?, ?)`
      ).bind(id, orgId, newDataset.name, newDataset.description, ctx.sub, now, now).run();
    } catch {
      return failure('A dataset with this name already exists in the workspace.', 409);
    }
    dataset = {
      id, org_id: orgId, name: newDataset.name, description: newDataset.description,
      current_version_id: null, status: 'draft', created_by: ctx.sub, created_at: now, updated_at: now
    };
    try {
      await upsertResourcePermission(env, { resourceType: 'dataset', resourceId: id, orgId, ownerUserId: ctx.sub, scope: 'org' });
    } catch {
      await env.DB.prepare("UPDATE workspace_datasets SET status = 'deleted', updated_at = ? WHERE id = ? AND org_id = ?")
        .bind(new Date().toISOString(), id, orgId).run();
      return failure('Dataset publish could not be started.', 500);
    }
    created = true;
  }
  if (!dataset) return failure('Dataset not found.', 404);

  const createdDatasetId = created ? dataset.id : null;
  const tombstoneDraft = async (): Promise<void> => {
    if (!createdDatasetId) return;
    await env.DB.prepare("UPDATE workspace_datasets SET status = 'deleted', updated_at = ? WHERE id = ? AND org_id = ? AND status = 'draft'")
      .bind(new Date().toISOString(), createdDatasetId, orgId).run();
  };

  const runId = crypto.randomUUID();
  const versionId = crypto.randomUUID();
  const now = new Date().toISOString();
  let versionNumberRow: { next_version: number } | null;
  try {
    versionNumberRow = await env.DB.prepare(
      'SELECT COALESCE(MAX(version_number), 0) + 1 AS next_version FROM workspace_dataset_versions WHERE dataset_id = ?'
    ).bind(dataset.id).first<{ next_version: number }>();
  } catch {
    await tombstoneDraft();
    return failure('Dataset publish could not be started.', 500);
  }
  const versionNumber = versionNumberRow?.next_version ?? 1;
  const storageKey = datasetKey(orgId, dataset.id, versionId);
  const sourceRefsJson = JSON.stringify(refs);

  try {
    await env.DB.prepare(
      `INSERT INTO workspace_dataset_runs (id, dataset_id, version_id, org_id, operation, status, error_summary, started_at, ended_at, actor_id, idempotency_key)
       VALUES (?, ?, ?, ?, ?, 'building', NULL, ?, NULL, ?, ?)`
    ).bind(runId, dataset.id, versionId, orgId, dataset.current_version_id ? 'publish_version' : 'publish', now, ctx.sub, idempotencyKey).run();
  } catch {
    await tombstoneDraft();
    const prior = await existingRun(env, orgId, ctx.sub, idempotencyKey);
    if (prior) return runResponse(prior, true);
    return failure('Dataset publish could not be started.', 409);
  }
  try {
    await env.DB.prepare(
      `INSERT INTO workspace_dataset_versions
         (id, dataset_id, org_id, version_number, storage_key, transform_sql, source_refs_json, schema_json, row_count, size_bytes, sha256, status, created_by, created_at, notebook_id, notebook_cell_hashes_json, metric_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, '[]', 0, 0, '', 'building', ?, ?, ?, ?, ?)`
    ).bind(versionId, dataset.id, orgId, versionNumber, storageKey, sql, sourceRefsJson, ctx.sub, now, notebookId, JSON.stringify(cellHashes), metricId).run();
  } catch {
    await env.DB.prepare("UPDATE workspace_dataset_runs SET status = 'failed', error_summary = ?, ended_at = ? WHERE id = ?")
      .bind('Dataset operation failed.', new Date().toISOString(), runId).run();
    await tombstoneDraft();
    return failure('Dataset publish could not be started.', 409);
  }

  try {
    const result = await callConnector(env, 'materialize', { inputs, sql, destination_key: storageKey }, idempotencyKey);
    if (!validMaterializeResult(result)) throw new Error('invalid connector result');
    const completeAt = new Date().toISOString();
    const expectedDatasetStatus = created ? 'draft' : 'ready';
    const updateDataset = env.DB.prepare(
      `UPDATE workspace_datasets SET current_version_id = ?, status = 'ready', updated_at = ?
        WHERE id = ? AND org_id = ? AND status = ?
          AND EXISTS (SELECT 1 FROM workspace_dataset_versions WHERE id = ? AND dataset_id = ? AND status = 'building')`
    ).bind(versionId, completeAt, dataset.id, orgId, expectedDatasetStatus, versionId, dataset.id);
    const updateVersion = env.DB.prepare(
      `UPDATE workspace_dataset_versions SET schema_json = ?, row_count = ?, size_bytes = ?, sha256 = ?, status = 'ready'
       WHERE id = ? AND dataset_id = ? AND org_id = ? AND status = 'building'
         AND EXISTS (SELECT 1 FROM workspace_datasets WHERE id = ? AND org_id = ? AND current_version_id = ? AND status = 'ready')`
    ).bind(JSON.stringify({ fields: result.schema, truncated: result.schema_truncated }), result.row_count, result.byte_size,
      result.checksum_sha256, versionId, dataset.id, orgId, dataset.id, orgId, versionId);
    const updateRun = env.DB.prepare(
      "UPDATE workspace_dataset_runs SET status = 'ready', ended_at = ? WHERE id = ? AND status = 'building' AND EXISTS (SELECT 1 FROM workspace_dataset_versions WHERE id = ? AND status = 'ready')"
    ).bind(completeAt, runId, versionId);
    const results = await env.DB.batch([updateDataset, updateVersion, updateRun]);
    if (results[0]?.meta.changes !== 1 || results[1]?.meta.changes !== 1) throw new Error('dataset state changed during publish');
    // Link the publishing notebook to its output so the pipeline list can
    // show Draft/Published state from the server (replaces the console's
    // follow-up PATCH; the PATCH stays valid and idempotent).
    if (notebookId) {
      await env.DB.prepare(
        'UPDATE workspace_notebooks SET dataset_id = ?, updated_at = ? WHERE id = ? AND org_id = ?'
      ).bind(dataset.id, completeAt, notebookId, orgId).run();
    }
    return json({ success: true, data: { runId, datasetId: dataset.id, versionId, versionNumber, status: 'ready', replayed: false } }, created ? 201 : 200);
  } catch (error) {
    const endedAt = new Date().toISOString();
    try {
      // Connector may have written the object before returning a malformed
      // response or timing out. Exact-key deletion is safe in either case.
      await (datasetS3ForTests ?? s3For(env)).send(new DeleteObjectCommand({ Bucket: bucketFor(env), Key: storageKey }));
    } catch {
      // The key is Gateway-generated and exact; leave failed metadata hidden.
    }
    await env.DB.batch([
      env.DB.prepare("UPDATE workspace_dataset_versions SET status = 'failed' WHERE id = ? AND dataset_id = ?").bind(versionId, dataset.id),
      env.DB.prepare("UPDATE workspace_dataset_runs SET status = 'failed', error_summary = ?, ended_at = ? WHERE id = ?")
        .bind(safeErrorSummary(error), endedAt, runId),
      ...(createdDatasetId ? [env.DB.prepare("UPDATE workspace_datasets SET status = 'deleted', updated_at = ? WHERE id = ? AND org_id = ? AND status = 'draft'")
        .bind(endedAt, createdDatasetId, orgId)] : [])
    ]);
    return failure('Dataset publish failed; no version was published.', 502);
  }
}

async function getDataset(env: Env, ctx: Identity, datasetId: string): Promise<Response> {
  const orgId = activeOrg(ctx);
  if (!(await loadVisiblePermission(env, ctx, datasetId, orgId))) return failure('Dataset not found.', 404);
  const dataset = await env.DB.prepare(
    "SELECT * FROM workspace_datasets WHERE id = ? AND org_id = ? AND status = 'ready' LIMIT 1"
  ).bind(datasetId, orgId).first<DatasetRow>();
  if (!dataset) return failure('Dataset not found.', 404);
  const versions = await env.DB.prepare(
    "SELECT * FROM workspace_dataset_versions WHERE dataset_id = ? AND org_id = ? AND status = 'ready' ORDER BY version_number DESC"
  ).bind(datasetId, orgId).all<VersionRow>();
  return json({ success: true, data: await publicDataset(env, ctx, orgId, dataset, versions.results) });
}

/** Org-visible ready datasets (permission-filtered rows, no envelope).
 *  Shared with the unified catalog search so both surfaces apply the same
 *  `resource_permissions` visibility rule. */
export async function listVisibleDatasets(env: Env, ctx: Identity): Promise<DatasetRow[]> {
  const orgId = activeOrg(ctx);
  const permissionRows = await env.DB.prepare(
    "SELECT resource_id FROM resource_permissions WHERE resource_type = 'dataset' AND org_id = ? ORDER BY updated_at DESC"
  ).bind(orgId).all<{ resource_id: string }>();
  const visible: DatasetRow[] = [];
  for (const row of permissionRows.results) {
    const permission = await getResourcePermission(env, 'dataset', row.resource_id);
    if (!permission || permission.orgId !== orgId || !canView(viewContext(ctx, orgId), permission)) continue;
    const dataset = await env.DB.prepare(
      "SELECT * FROM workspace_datasets WHERE id = ? AND org_id = ? AND status = 'ready' LIMIT 1"
    ).bind(row.resource_id, orgId).first<DatasetRow>();
    if (dataset) visible.push(dataset);
  }
  return visible;
}

async function listDatasets(env: Env, ctx: Identity): Promise<Response> {
  const orgId = activeOrg(ctx);
  const visible = await listVisibleDatasets(env, ctx);
  return json({ success: true, data: await Promise.all(visible.map((dataset) => publicDataset(env, ctx, orgId, dataset, []))) });
}

async function getVersion(env: Env, ctx: Identity, datasetId: string, versionId: string): Promise<Response> {
  const orgId = activeOrg(ctx);
  if (!(await loadVisiblePermission(env, ctx, datasetId, orgId))) return failure('Dataset version not found.', 404);
  const version = await env.DB.prepare(
    "SELECT v.* FROM workspace_dataset_versions v JOIN workspace_datasets d ON d.id = v.dataset_id WHERE v.id = ? AND v.dataset_id = ? AND v.org_id = ? AND v.status = 'ready' AND d.status = 'ready' LIMIT 1"
  ).bind(versionId, datasetId, orgId).first<VersionRow>();
  if (!version || version.storage_key !== datasetKey(orgId, datasetId, version.id)) return failure('Dataset version not found.', 404);
  return json({ success: true, data: await publicVersionDetailed(env, ctx, orgId, version) });
}

async function createPurgeRequest(env: Env, ctx: Identity, request: Request, datasetId: string): Promise<Response> {
  const orgId = activeOrg(ctx);
  if (!(await loadMutablePermission(env, ctx, datasetId, orgId))) return failure('Dataset not found.', 404);
  const dataset = await env.DB.prepare(
    "SELECT id FROM workspace_datasets WHERE id = ? AND org_id = ? AND status IN ('ready', 'draft', 'deleting') LIMIT 1"
  ).bind(datasetId, orgId).first<{ id: string }>();
  if (!dataset) return failure('Dataset not found.', 404);
  const body = parseObject(await request.json().catch(() => ({})));
  const versionId = body?.versionId === undefined || body.versionId === null ? null : typeof body.versionId === 'string' ? body.versionId : undefined;
  if (versionId === undefined) return failure('Invalid purge target.', 400);
  if (versionId) {
    const version = await env.DB.prepare(
      "SELECT id, version_number FROM workspace_dataset_versions WHERE id = ? AND dataset_id = ? AND org_id = ? AND status IN ('ready', 'failed', 'purging')"
    ).bind(versionId, datasetId, orgId).first<{ id: string }>();
    if (!version) return failure('Dataset version not found.', 404);
    if (await hasSemanticModelReference(env, datasetId, versionId)) return failure('This dataset version is referenced by a semantic model and cannot be purged.', 409);
  } else if (await hasSemanticModelReference(env, datasetId)) {
    return failure('This dataset is referenced by a semantic model and cannot be purged.', 409);
  }
  const id = crypto.randomUUID();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + PURGE_CONFIRMATION_TTL_MS).toISOString();
  await env.DB.prepare(
    `INSERT INTO workspace_dataset_purge_requests (id, org_id, dataset_id, version_id, actor_id, expires_at, consumed_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`
  ).bind(id, orgId, datasetId, versionId, ctx.sub, expiresAt, now.toISOString()).run();
  return json({ success: true, data: { confirmationId: id, expiresAt } }, 201);
}

async function hasSemanticModelReference(env: Env, datasetId: string, versionId?: string): Promise<boolean> {
  const versionFilter = versionId ? ' AND v.id = ?' : '';
  const query = `SELECT 1 AS referenced
                   FROM semantic_models sm
                  WHERE sm.data_connection_id = '__workspace_datasets__'
                    AND sm.base_table IN (
                      SELECT 'ds_' || REPLACE(v.dataset_id, '-', '') || '_v' || CAST(v.version_number AS TEXT)
                        FROM workspace_dataset_versions v
                       WHERE v.dataset_id = ?${versionFilter}
                    )
                  LIMIT 1`;
  const statement = env.DB.prepare(query);
  const row = versionId
    ? await statement.bind(datasetId, versionId).first<{ referenced: number }>()
    : await statement.bind(datasetId).first<{ referenced: number }>();
  return !!row;
}

async function consumePurgeRequest(env: Env, id: unknown, orgId: string, actorId: string, datasetId: string, versionId: string | null): Promise<boolean> {
  if (typeof id !== 'string' || !id) return false;
  const result = await env.DB.prepare(
    `UPDATE workspace_dataset_purge_requests SET consumed_at = ?
      WHERE id = ? AND org_id = ? AND actor_id = ? AND dataset_id = ?
        AND version_id IS ? AND consumed_at IS NULL AND expires_at > ?`
  ).bind(new Date().toISOString(), id, orgId, actorId, datasetId, versionId, new Date().toISOString()).run();
  return result.meta.changes === 1;
}

async function purgeVersion(env: Env, orgId: string, datasetId: string, version: VersionRow): Promise<boolean> {
  const expectedKey = datasetKey(orgId, datasetId, version.id);
  if (version.storage_key !== expectedKey) return false;
  try {
    await (datasetS3ForTests ?? s3For(env)).send(new DeleteObjectCommand({ Bucket: bucketFor(env), Key: expectedKey }));
  } catch {
    return false;
  }
  await env.DB.prepare("UPDATE workspace_dataset_versions SET status = 'purged' WHERE id = ? AND dataset_id = ? AND status = 'purging'")
    .bind(version.id, datasetId).run();
  return true;
}

async function finishPurge(env: Env, ctx: Identity, request: Request, datasetId: string, versionId: string | null): Promise<Response> {
  const orgId = activeOrg(ctx);
  if (!(await loadMutablePermission(env, ctx, datasetId, orgId))) return failure('Dataset not found.', 404);
  const dataset = await env.DB.prepare(
    "SELECT * FROM workspace_datasets WHERE id = ? AND org_id = ? AND status IN ('ready', 'draft', 'deleting') LIMIT 1"
  ).bind(datasetId, orgId).first<DatasetRow>();
  if (!dataset) return failure('Dataset not found.', 404);
  if (versionId && dataset.current_version_id === versionId) return failure('The current dataset version cannot be purged.', 409);

  // Validate the exact target before consuming its confirmation or creating
  // an audit run. Failed versions are purgeable; purged/missing versions are
  // stable 404s and do not strand confirmation state.
  let targetVersion: VersionRow | null = null;
  if (versionId) {
    targetVersion = await env.DB.prepare(
      "SELECT * FROM workspace_dataset_versions WHERE id = ? AND dataset_id = ? AND org_id = ? AND status IN ('ready', 'failed', 'purging') LIMIT 1"
    ).bind(versionId, datasetId, orgId).first<VersionRow>();
    if (!targetVersion) return failure('Dataset version not found.', 404);
  }
  if (await hasSemanticModelReference(env, datasetId, versionId ?? undefined)) {
    return failure(versionId
      ? 'This dataset version is referenced by a semantic model and cannot be purged.'
      : 'This dataset is referenced by a semantic model and cannot be purged.', 409);
  }
  const body = parseObject(await request.json().catch(() => null));
  if (!(await consumePurgeRequest(env, body?.confirmationId, orgId, ctx.sub, datasetId, versionId))) {
    return failure('Purge confirmation is invalid, expired, or already used.', 400);
  }

  const startedAt = new Date().toISOString();
  const runId = crypto.randomUUID();
  const operation = versionId ? 'purge_version' : 'purge_dataset';
  await env.DB.prepare(
    `INSERT INTO workspace_dataset_runs (id, dataset_id, version_id, org_id, operation, status, error_summary, started_at, ended_at, actor_id, idempotency_key)
     VALUES (?, ?, ?, ?, ?, 'purging', NULL, ?, NULL, ?, NULL)`
  ).bind(runId, datasetId, versionId, orgId, operation, startedAt, ctx.sub).run();

  if (versionId) {
    await env.DB.prepare("UPDATE workspace_dataset_versions SET status = 'purging' WHERE id = ? AND dataset_id = ? AND status IN ('ready', 'failed', 'purging')")
      .bind(versionId, datasetId).run();
    const purged = await purgeVersion(env, orgId, datasetId, { ...targetVersion!, status: 'purging' });
    const end = new Date().toISOString();
    await env.DB.prepare("UPDATE workspace_dataset_runs SET status = ?, error_summary = ?, ended_at = ? WHERE id = ?")
      .bind(purged ? 'purged' : 'failed', purged ? null : 'Dataset purge failed.', end, runId).run();
    if (!purged) return failure('Dataset purge failed and can be retried.', 502);
    return json({ success: true, data: { datasetId, versionId, status: 'purged' } });
  }

  await env.DB.prepare("UPDATE workspace_datasets SET status = 'deleting', updated_at = ? WHERE id = ? AND org_id = ?")
    .bind(startedAt, datasetId, orgId).run();
  const versions = await env.DB.prepare(
    "SELECT * FROM workspace_dataset_versions WHERE dataset_id = ? AND org_id = ? AND status IN ('ready', 'purging', 'failed') ORDER BY version_number"
  ).bind(datasetId, orgId).all<VersionRow>();
  await env.DB.prepare("UPDATE workspace_dataset_versions SET status = 'purging' WHERE dataset_id = ? AND org_id = ? AND status IN ('ready', 'failed')")
    .bind(datasetId, orgId).run();
  let success = true;
  for (const version of versions.results) {
    if (!await purgeVersion(env, orgId, datasetId, { ...version, status: 'purging' })) success = false;
  }
  const endedAt = new Date().toISOString();
  if (success) {
    await env.DB.batch([
      env.DB.prepare("UPDATE workspace_datasets SET status = 'deleted', updated_at = ? WHERE id = ? AND org_id = ?").bind(endedAt, datasetId, orgId),
      env.DB.prepare("UPDATE workspace_dataset_runs SET status = 'purged', ended_at = ? WHERE id = ?").bind(endedAt, runId)
    ]);
    return json({ success: true, data: { datasetId, status: 'deleted' } });
  }
  await env.DB.prepare("UPDATE workspace_dataset_runs SET status = 'failed', error_summary = ?, ended_at = ? WHERE id = ?")
    .bind('Dataset purge failed.', endedAt, runId).run();
  return failure('Dataset purge failed and can be retried.', 502);
}

export async function handleDatasets(env: Env, ctx: Identity, request: Request, url: URL): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  if (url.pathname === '/api/datasets' && request.method === 'GET') return listDatasets(env, ctx);
  if (url.pathname === '/api/datasets' && request.method === 'POST') return publish(env, ctx, request);
  if (url.pathname === '/api/datasets/profile' && request.method === 'POST') return handleProfile(env, ctx, request, false);
  if (url.pathname === '/api/datasets/preview' && request.method === 'POST') return handleProfile(env, ctx, request, true);

  const versionPurge = url.pathname.match(/^\/api\/datasets\/([^/]+)\/versions\/([^/]+)$/);
  if (versionPurge && request.method === 'DELETE') {
    return finishPurge(env, ctx, request, decodeURIComponent(versionPurge[1]), decodeURIComponent(versionPurge[2]));
  }
  const versionDetail = url.pathname.match(/^\/api\/datasets\/([^/]+)\/versions\/([^/]+)$/);
  if (versionDetail && request.method === 'GET') return getVersion(env, ctx, decodeURIComponent(versionDetail[1]), decodeURIComponent(versionDetail[2]));
  const versionsRoute = url.pathname.match(/^\/api\/datasets\/([^/]+)\/versions$/);
  if (versionsRoute && request.method === 'POST') return publish(env, ctx, request, decodeURIComponent(versionsRoute[1]));
  const purgeRequestRoute = url.pathname.match(/^\/api\/datasets\/([^/]+)\/purge-request$/);
  if (purgeRequestRoute && request.method === 'POST') return createPurgeRequest(env, ctx, request, decodeURIComponent(purgeRequestRoute[1]));
  const datasetRoute = url.pathname.match(/^\/api\/datasets\/([^/]+)$/);
  if (datasetRoute && request.method === 'GET') return getDataset(env, ctx, decodeURIComponent(datasetRoute[1]));
  if (datasetRoute && request.method === 'DELETE') return finishPurge(env, ctx, request, decodeURIComponent(datasetRoute[1]), null);
  return failure('Dataset endpoint not found.', 404);
}
