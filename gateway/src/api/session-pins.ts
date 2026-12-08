import { failure, json } from '../lib/http';
import type { Env, Identity } from '../types';
import { isUploadExpired } from './agent-files';
import { listVisibleDataConnections, queryConnectorMetadata } from '../connectors/connector';
import { upsertThreadItem, type ThreadItemType } from './thread-items';

/**
 * P3 pinned context: knowledge_doc + db_table thread items, @ mentions,
 * recent uploads, and expiry extension.
 *
 * Permission model (no new system — reuses existing gates):
 * - knowledge_doc: visible iff the caller owns it (same org+user row the
 *   Knowledge list query uses) and it is not expired. Revocation ==
 *   row gone/expired → item renders "unavailable", never content.
 * - db_table: visible iff its data_connection is in the caller's
 *   listVisibleDataConnections (same gate as resolveToolConnection).
 *   The pin stores a schema snapshot (meta_json) taken once via the
 *   connector; per-turn reads use the snapshot only. Actual data access
 *   still goes through the permission-checked data tools.
 */

export interface DbTableRef {
  dataConnectionId: string;
  database: string;
  schema?: string;
  table: string;
}

export type PinTarget =
  | { itemType: 'upload'; fileId: string }
  | { itemType: 'knowledge_doc'; fileId: string }
  | { itemType: 'db_table'; ref: DbTableRef };

export class PinError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export function parsePinBody(body: unknown): PinTarget {
  const b = (body ?? {}) as Record<string, unknown>;
  // Legacy P1 shape: { fileId } → ephemeral upload attach.
  if (typeof b.fileId === 'string' && !b.itemType) {
    return { itemType: 'upload', fileId: b.fileId.trim() };
  }
  const itemType = b.itemType;
  if (itemType === 'upload' || itemType === 'knowledge_doc') {
    const fileId = typeof b.ref === 'string' ? b.ref.trim() : typeof b.fileId === 'string' ? b.fileId.trim() : '';
    if (!fileId) throw new PinError('ref (file id) is required for upload/knowledge_doc pins.', 400);
    return { itemType, fileId };
  }
  if (itemType === 'db_table') {
    const ref = (b.ref ?? {}) as Record<string, unknown>;
    const dataConnectionId = typeof ref.dataConnectionId === 'string' ? ref.dataConnectionId.trim() : '';
    const database = typeof ref.database === 'string' ? ref.database.trim() : '';
    const table = typeof ref.table === 'string' ? ref.table.trim() : '';
    const schema = typeof ref.schema === 'string' && ref.schema.trim() ? ref.schema.trim() : undefined;
    if (!dataConnectionId || !database || !table) {
      throw new PinError('ref must be { dataConnectionId, database, table } with optional schema.', 400);
    }
    return { itemType, ref: { dataConnectionId, database, schema, table } };
  }
  throw new PinError('itemType must be upload, knowledge_doc, or db_table.', 400);
}

export function dbTableRefId(ref: DbTableRef): string {
  return `conn:${ref.dataConnectionId}/${ref.database}/${ref.schema ?? ''}/${ref.table}`;
}

/** Knowledge doc access = owner row, live (same filter as the Knowledge list). */
export async function checkKnowledgeDocAccess(
  env: Env,
  ctx: Identity,
  fileId: string
): Promise<{ id: string; name: string; mime: string; kind: string } | null> {
  const row = await env.DB.prepare(
    'SELECT id, name, mime, kind, expires_at AS expiresAt, is_ephemeral AS isEphemeral FROM agent_uploads WHERE id = ? AND org_id = ? AND user_id = ?'
  )
    .bind(fileId, ctx.orgId, ctx.sub)
    .first<{ id: string; name: string; mime: string; kind: string; expiresAt: string; isEphemeral: number | null }>();
  if (!row) return null;
  if ((row.isEphemeral ?? 0) !== 0 && isUploadExpired(row.expiresAt)) return null;
  return { id: row.id, name: row.name, mime: row.mime, kind: row.kind };
}

/** DB table access = connection visible to the caller (no connector call). */
export async function checkDbTableAccess(
  env: Env,
  ctx: Identity,
  ref: DbTableRef
): Promise<{ ok: boolean; connectionName?: string }> {
  let visible: { id: string; name: string }[];
  try {
    visible = (await listVisibleDataConnections(env, ctx)).visible;
  } catch {
    return { ok: false };
  }
  const match = visible.find((c) => c.id === ref.dataConnectionId);
  return match ? { ok: true, connectionName: match.name } : { ok: false };
}

/** One pin-time connector query for the schema snapshot (never per-turn). */
export async function fetchTableSchemaSnapshot(
  env: Env,
  ctx: Identity,
  ref: DbTableRef
): Promise<{ columns: { name: string; type: string }[]; engine: string }> {
  const visible = (await listVisibleDataConnections(env, ctx)).visible;
  const conn = visible.find((c) => c.id === ref.dataConnectionId) as
    | { id: string; config?: unknown; db_type?: string }
    | undefined;
  if (!conn) throw new PinError('No access to that data source.', 403);
  const meta = await queryConnectorMetadata(env, conn as never, '/connectors/metadata/table_details', {
    database: ref.database,
    schema: ref.schema ?? ref.database,
    table: ref.table
  });
  const details = (meta?.details ?? {}) as Record<string, unknown>;
  const columns = Array.isArray(details.columns)
    ? (details.columns as Record<string, unknown>[]).slice(0, 64).map((c) => ({
        name: String(c.name ?? ''),
        type: String(c.type ?? c.data_type ?? 'unknown')
      }))
    : [];
  return { columns, engine: typeof details.engine === 'string' ? details.engine : '' };
}

/**
 * Validate + pin. Returns the thread item id. Throws PinError (mapped to
 * its status) on any permission/validation failure — never silent.
 */
export async function pinSessionItem(
  env: Env,
  ctx: Identity,
  threadId: string,
  target: PinTarget,
  addedVia: 'user_pin' | 'agent_generated' = 'user_pin',
  addedInMessageId?: string | null,
  keepInContext = false
): Promise<{ itemId: string; itemType: ThreadItemType; refId: string }> {
  if (target.itemType === 'upload') {
    const { isUploadExpired: expired } = await import('./agent-files');
    const upload = await env.DB.prepare(
      'SELECT id, is_ephemeral AS isEphemeral, expires_at AS expiresAt FROM agent_uploads WHERE id = ? AND org_id = ? AND user_id = ?'
    )
      .bind(target.fileId, ctx.orgId, ctx.sub)
      .first<{ id: string; isEphemeral: number | null; expiresAt: string }>();
    if (!upload) throw new PinError('File not found.', 404);
    if ((upload.isEphemeral ?? 0) !== 0 && expired(upload.expiresAt)) {
      throw new PinError('File expired — re-upload it first.', 410);
    }
    const itemId = await upsertThreadItem(env, ctx, threadId, {
      itemType: 'upload',
      refId: target.fileId,
      addedVia,
      addedInMessageId,
      keepInContext
    });
    // Reuse slides on pin (same 30/90d rule as any other touch).
    const { slideEphemeralExpiry } = await import('./agent-files');
    try {
      const row = await env.DB.prepare('SELECT created_at AS createdAt FROM agent_uploads WHERE id = ?')
        .bind(target.fileId)
        .first<{ createdAt: string }>();
      if (row) {
        await env.DB.prepare('UPDATE agent_uploads SET expires_at = ? WHERE id = ? AND is_ephemeral = 1')
          .bind(slideEphemeralExpiry(row.createdAt), target.fileId)
          .run();
      }
    } catch {
      // Sliding is best-effort; the pin itself succeeded.
    }
    return { itemId, itemType: 'upload', refId: target.fileId };
  }
  if (target.itemType === 'knowledge_doc') {
    const doc = await checkKnowledgeDocAccess(env, ctx, target.fileId);
    if (!doc) throw new PinError('Document not found or no longer available.', 404);
    const meta = JSON.stringify({ name: doc.name, mime: doc.mime, kind: doc.kind });
    const itemId = await upsertThreadItem(env, ctx, threadId, {
      itemType: 'knowledge_doc',
      refId: target.fileId,
      addedVia,
      addedInMessageId,
      metaJson: meta,
      keepInContext
    });
    return { itemId, itemType: 'knowledge_doc', refId: target.fileId };
  }
  const access = await checkDbTableAccess(env, ctx, target.ref);
  if (!access.ok) throw new PinError('No access to that table.', 403);
  let snapshot: { columns: { name: string; type: string }[]; engine: string };
  try {
    snapshot = await fetchTableSchemaSnapshot(env, ctx, target.ref);
  } catch (error) {
    if (error instanceof PinError) throw error;
    throw new PinError('Could not read that table right now — try again shortly.', 502);
  }
  if (!snapshot.columns.length) throw new PinError('Table not found or has no readable columns.', 404);
  const refId = dbTableRefId(target.ref);
  const meta = JSON.stringify({
    connectionId: target.ref.dataConnectionId,
    connectionName: access.connectionName,
    database: target.ref.database,
    schema: target.ref.schema ?? null,
    table: target.ref.table,
    engine: snapshot.engine,
    columns: snapshot.columns
  });
  const itemId = await upsertThreadItem(env, ctx, threadId, {
    itemType: 'db_table',
    refId,
    addedVia,
    addedInMessageId,
    metaJson: meta,
    keepInContext
  });
  return { itemId, itemType: 'db_table', refId };
}

/** Recent uploads: caller's live ephemeral files not yet in this thread. */
export async function listRecentUploads(
  env: Env,
  ctx: Identity,
  threadId: string,
  limit = 20
): Promise<{ files: { fileId: string; name: string; mime: string; kind: string; sizeBytes: number; expiresAt: string }[] }> {
  const safeLimit = Math.max(1, Math.min(50, Math.floor(limit) || 20));
  const nowIso = new Date().toISOString();
  const rows = await env.DB.prepare(
    `SELECT u.id AS fileId, u.name, u.mime, u.kind, u.size_bytes AS sizeBytes, u.expires_at AS expiresAt
     FROM agent_uploads u
     WHERE u.org_id = ? AND u.user_id = ? AND u.is_ephemeral = 1 AND u.expires_at > ?
       AND NOT EXISTS (
         SELECT 1 FROM thread_items ti
         WHERE ti.thread_id = ? AND ti.item_type = ? AND ti.ref_id = u.id AND ti.removed_at IS NULL
       )
     ORDER BY u.created_at DESC LIMIT ?`
  )
    .bind(ctx.orgId, ctx.sub, nowIso, threadId, 'upload', safeLimit)
    .all<{ fileId: string; name: string; mime: string; kind: string; sizeBytes: number; expiresAt: string }>();
  return { files: rows.results };
}

/**
 * Manual "延长": recompute min(now+30d, created+90d). Returns atCap when
 * the recompute cannot move expiry forward (absolute cap reached) — the
 * frontend then renders "已达上限，请保存到知识库".
 */
export async function extendUploadExpiry(
  env: Env,
  ctx: Identity,
  fileId: string
): Promise<{ extended: boolean; expiresAt: string; atCap: boolean }> {
  const { slideEphemeralExpiry } = await import('./agent-files');
  const row = await env.DB.prepare(
    'SELECT expires_at AS expiresAt, created_at AS createdAt FROM agent_uploads WHERE id = ? AND org_id = ? AND user_id = ? AND is_ephemeral = 1'
  )
    .bind(fileId, ctx.orgId, ctx.sub)
    .first<{ expiresAt: string; createdAt: string }>();
  if (!row) throw new PinError('File not found.', 404);
  const next = slideEphemeralExpiry(row.createdAt);
  if (Date.parse(next) <= Date.parse(row.expiresAt)) {
    return { extended: false, expiresAt: row.expiresAt, atCap: true };
  }
  await env.DB.prepare('UPDATE agent_uploads SET expires_at = ? WHERE id = ?').bind(next, fileId).run();
  return { extended: true, expiresAt: next, atCap: false };
}

import { requireMfaComplianceForActiveOrg } from '../auth/mfa-enforcement';

export async function handleRecentUploads(env: Env, ctx: Identity, request: Request, url: URL) {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;
  const threadId = (url.searchParams.get('threadId') ?? '').trim();
  if (!threadId) return failure('threadId is required.', 400);
  const limit = Number(url.searchParams.get('limit') ?? '20');
  return json({ success: true, data: await listRecentUploads(env, ctx, threadId, limit) });
}
