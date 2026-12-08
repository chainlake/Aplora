import { requireMfaComplianceForActiveOrg } from '../auth/mfa-enforcement';
import { failure, json } from '../lib/http';
import type { Env, Identity } from '../types';
import { bucketFor } from './agent-files';
import { runQueryFile } from '../agents/service';
import { queryFileSheetsOf } from '../agents/system-prompt';
import { resolveWorkspaceItems, slideUploadExpiry, upsertThreadItem, type WorkspaceItem } from './thread-items';
import { DIGEST_GET_ENQUEUE_CAP, DIGEST_MAX_AUTO_ATTEMPTS, enqueueFileDigest } from '../agents/file-digest';
import { PinError, pinSessionItem, parsePinBody, type PinTarget } from './session-pins';

/**
 * Session workspace endpoints (P1):
 *   GET    /api/agent/threads/:id/workspace
 *   POST   /api/agent/threads/:id/items            { fileId }
 *   PATCH  /api/agent/threads/:id/items/:itemId    { inContext }
 *   DELETE /api/agent/threads/:id/items/:itemId
 * Threads are owner-scoped (org + user, same rule as handleAgentStream);
 * unknown or foreign threads 404 (never 403 — no existence leak).
 */
async function requireThreadOwner(
  env: Env,
  ctx: Identity,
  threadId: string
): Promise<{ id: string } | null> {
  const thread = await env.DB.prepare(
    'SELECT id FROM agent_threads WHERE id = ? AND org_id = ? AND user_id = ?'
  )
    .bind(threadId, ctx.orgId, ctx.sub)
    .first<{ id: string }>();
  return thread;
}

/** GET /api/agent/threads/:id/workspace — live workspace items. */
export async function handleWorkspaceGet(
  env: Env,
  ctx: Identity,
  threadId: string,
  request: Request,
  url: URL
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;
  const thread = await requireThreadOwner(env, ctx, threadId);
  if (!thread) return failure('Thread not found.', 404);
  const items = await resolveWorkspaceItems(env, ctx, threadId);
  // P2 sweeper-lite + F4 backoff: re-drive digests that never landed
  // (upload-time fire-and-forget lost to a deploy). `failed` rows retry
  // only while under the attempts cap AND past next_retry_at; capped rows
  // wait for a manual retry. At most DIGEST_GET_ENQUEUE_CAP per request —
  // no list-storm on broken files. Never blocks the list.
  for (const refId of selectDigestRetries(items)) {
    enqueueFileDigest(env, { orgId: ctx.orgId, userId: ctx.sub }, refId);
  }
  return json({ success: true, data: { items } });
}

/** POST /api/agent/threads/:id/items — attach an existing owned file to the thread. */
export async function handleWorkspaceAttach(
  env: Env,
  ctx: Identity,
  threadId: string,
  request: Request
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;
  const body = await request.json().catch(() => null);
  const thread = await requireThreadOwner(env, ctx, threadId);
  if (!thread) return failure('Thread not found.', 404);
  // P3: legacy { fileId } shape keeps the upload-attach path; the new
  // { itemType, ref } shape pins knowledge docs / db tables (validated,
  // permission-checked in session-pins; never silent).
  let target: PinTarget;
  try {
    target = parsePinBody(body);
  } catch (error) {
    return error instanceof PinError
      ? failure(error.message, error.status)
      : failure('Invalid pin request.', 400);
  }
  if (target.itemType === 'upload' && !(body as Record<string, unknown> | null)?.itemType) {
    // Legacy path preserves exact P1 behavior (messages + status codes).
    const fileId = target.fileId;
    const upload = await env.DB.prepare(
      'SELECT id, kind, created_at AS createdAt, is_ephemeral AS isEphemeral, expires_at AS expiresAt FROM agent_uploads WHERE id = ? AND org_id = ? AND user_id = ?'
    )
      .bind(fileId, ctx.orgId, ctx.sub)
      .first<{ id: string; kind: string; createdAt: string; isEphemeral: number | null; expiresAt: string }>();
    if (!upload) return failure('File not found.', 404);
    if ((upload.isEphemeral ?? 0) !== 0) {
      const { isUploadExpired } = await import('./agent-files');
      if (isUploadExpired(upload.expiresAt)) {
        const expired = failure('File expired.', 410);
        expired.headers.set('X-File-Expired', '1');
        return expired;
      }
      await slideUploadExpiry(env, ctx, upload.id, upload.createdAt);
    }
    const itemId = await upsertThreadItem(env, ctx, threadId, {
      itemType: 'upload',
      refId: upload.id,
      addedVia: 'user_upload'
    });
    const items = await resolveWorkspaceItems(env, ctx, threadId);
    return json({ success: true, data: { itemId, items } }, 201);
  }
  try {
    const pinned = await pinSessionItem(env, ctx, threadId, target, 'user_pin');
    const items = await resolveWorkspaceItems(env, ctx, threadId);
    return json({ success: true, data: { itemId: pinned.itemId, items } }, 201);
  } catch (error) {
    return error instanceof PinError
      ? failure(error.message, error.status)
      : failure('Could not pin that item.', 500);
  }
}

/** POST /api/agent/threads/:id/items/:itemId/extend — manual expiry slide. */
export async function handleWorkspaceExtendItem(
  env: Env,
  ctx: Identity,
  threadId: string,
  itemId: string,
  request: Request
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;
  const thread = await requireThreadOwner(env, ctx, threadId);
  if (!thread) return failure('Thread not found.', 404);
  const item = await env.DB.prepare(
    'SELECT ref_id AS refId, item_type AS itemType FROM thread_items WHERE id = ? AND thread_id = ? AND org_id = ? AND user_id = ? AND removed_at IS NULL'
  )
    .bind(itemId, threadId, ctx.orgId, ctx.sub)
    .first<{ refId: string; itemType: string }>();
  if (!item || item.itemType !== 'upload') return failure('Item not found.', 404);
  try {
    const { extendUploadExpiry } = await import('./session-pins');
    const out = await extendUploadExpiry(env, ctx, item.refId);
    const items = await resolveWorkspaceItems(env, ctx, threadId);
    return json({ success: true, data: { ...out, items } });
  } catch (error) {
    return error instanceof PinError
      ? failure(error.message, error.status)
      : failure('Could not extend expiry.', 500);
  }
}

/** PATCH /api/agent/threads/:id/items/:itemId — toggle in_context. */
export async function handleWorkspacePatchItem(
  env: Env,
  ctx: Identity,
  threadId: string,
  itemId: string,
  request: Request
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;
  const thread = await requireThreadOwner(env, ctx, threadId);
  if (!thread) return failure('Thread not found.', 404);
  const body = (await request.json().catch(() => null)) as { inContext?: unknown } | null;
  if (typeof body?.inContext !== 'boolean') return failure('inContext must be a boolean.', 400);
  const updated = await env.DB.prepare(
    'UPDATE thread_items SET in_context = ? WHERE id = ? AND thread_id = ? AND org_id = ? AND user_id = ? AND removed_at IS NULL'
  )
    .bind(body.inContext ? 1 : 0, itemId, threadId, ctx.orgId, ctx.sub)
    .run();
  const changes = (updated as unknown as { meta?: { changes?: number } }).meta?.changes ?? 0;
  if (changes === 0) return failure('Item not found.', 404);
  const items = await resolveWorkspaceItems(env, ctx, threadId);
  return json({ success: true, data: { itemId, inContext: body.inContext, items } });
}

/** F4: which upload items deserve an auto digest attempt this turn.
 * Pure (testable): pending always; failed only under the attempts cap and
 * past next_retry_at; capped/ready/hydrated items never. Capped at
 * DIGEST_GET_ENQUEUE_CAP refIds per call. */
export function selectDigestRetries(items: WorkspaceItem[], nowMs = Date.now()): string[] {
  const out: string[] = [];
  for (const item of items) {
    if (item.itemType !== 'upload') continue;
    if (item.digestJson || item.digestStatus === 'ready') continue;
    if (out.length >= DIGEST_GET_ENQUEUE_CAP) break;
    if (item.digestStatus === 'failed') {
      if ((item.digestAttempts ?? 0) >= DIGEST_MAX_AUTO_ATTEMPTS) continue;
      const next = item.digestNextRetryAt ? Date.parse(item.digestNextRetryAt) : NaN;
      if (Number.isFinite(next) && next > nowMs) continue;
    }
    out.push(item.refId);
  }
  return out;
}

/** POST /api/agent/threads/:id/items/:itemId/retry-digest — F4 manual retry.
 * Resets the failure streak and re-runs the digest immediately (forced
 * rebuild). Thread-owned, upload-type, unremoved items with a live file
 * row only — anything else is 404 (never leaks which check failed). */
export async function handleWorkspaceRetryDigest(
  env: Env,
  ctx: Identity,
  threadId: string,
  itemId: string,
  request: Request
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;
  const thread = await requireThreadOwner(env, ctx, threadId);
  if (!thread) return failure('Thread not found.', 404);
  const item = await env.DB.prepare(
    'SELECT item_type AS itemType, ref_id AS refId FROM thread_items WHERE id = ? AND thread_id = ? AND org_id = ? AND user_id = ? AND removed_at IS NULL'
  )
    .bind(itemId, threadId, ctx.orgId, ctx.sub)
    .first<{ itemType: string; refId: string }>();
  if (!item || item.itemType !== 'upload') return failure('Item not found.', 404);
  const file = await env.DB.prepare('SELECT id FROM agent_uploads WHERE id = ? AND org_id = ? AND user_id = ?')
    .bind(item.refId, ctx.orgId, ctx.sub)
    .first<{ id: string }>();
  if (!file) return failure('Item not found.', 404);
  try {
    await env.DB.prepare(
      'UPDATE agent_uploads SET digest_attempts = 0, digest_next_retry_at = NULL, digest_status = ? WHERE id = ?'
    )
      .bind('pending', item.refId)
      .run();
  } catch {
    // Legacy databases predate the attempts columns — status reset only.
    await env.DB.prepare('UPDATE agent_uploads SET digest_status = ? WHERE id = ?').bind('pending', item.refId).run();
  }
  enqueueFileDigest(env, { orgId: ctx.orgId, userId: ctx.sub }, item.refId, { force: true });
  const items = await resolveWorkspaceItems(env, ctx, threadId);
  return json({ success: true, data: { itemId, refId: item.refId, items } });
}

/** DELETE /api/agent/threads/:id/items/:itemId — soft-remove (files stay). */
export async function handleWorkspaceDeleteItem(
  env: Env,
  ctx: Identity,
  threadId: string,
  itemId: string,
  request: Request
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;
  const thread = await requireThreadOwner(env, ctx, threadId);
  if (!thread) return failure('Thread not found.', 404);
  const updated = await env.DB.prepare(
    'UPDATE thread_items SET removed_at = ? WHERE id = ? AND thread_id = ? AND org_id = ? AND user_id = ? AND removed_at IS NULL'
  )
    .bind(new Date().toISOString(), itemId, threadId, ctx.orgId, ctx.sub)
    .run();
  const changes = (updated as unknown as { meta?: { changes?: number } }).meta?.changes ?? 0;
  if (changes === 0) return failure('Item not found.', 404);
  return json({ success: true, data: { itemId, removed: true } });
}

/** Cap: preview tables are a peek, not an export. Documented in the response. */
const PREVIEW_DEFAULT_LIMIT = 50;
const PREVIEW_MAX_LIMIT = 100;
const PREVIEW_TEXT_CHARS = 4000;

function parsePositiveInt(raw: string | null, fallback: number, max: number): number {
  const n = Number.parseInt(raw ?? '', 10);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(n, max);
}

/**
 * GET /api/ai-chat/files/:id/preview — bounded preview for the workspace.
 * Tables: live sample rows via query_file (limit/offset capped, totals from
 * the upload schema). Documents: extracted text head (when indexed) and/or
 * the PDF content URL for in-browser rendering. Images/audio: content URL.
 * Sliding expiry applies on preview (use); saved rows never expire.
 */
export async function handleFilePreview(
  env: Env,
  ctx: Identity,
  id: string,
  request: Request,
  url: URL
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;
  const row = await env.DB.prepare(
    'SELECT id, name, mime, kind, size_bytes AS sizeBytes, storage_key AS storageKey, schema_json AS schemaJson, expires_at AS expiresAt, is_ephemeral AS isEphemeral, created_at AS createdAt FROM agent_uploads WHERE id = ? AND org_id = ? AND user_id = ?'
  )
    .bind(id, ctx.orgId, ctx.sub)
    .first<{
      id: string;
      name: string;
      mime: string;
      kind: string;
      sizeBytes: number;
      storageKey: string;
      schemaJson: string | null;
      expiresAt: string;
      isEphemeral: number | null;
      createdAt: string;
    }>();
  if (!row) return failure('File not found.', 404);
  const expired =
    (row.isEphemeral ?? 1) !== 0 &&
    Number.isFinite(Date.parse(row.expiresAt)) &&
    Date.parse(row.expiresAt) <= Date.now();
  if (expired) {
    const gone = failure('File expired.', 410);
    gone.headers.set('X-File-Expired', '1');
    return gone;
  }
  if ((row.isEphemeral ?? 1) !== 0) {
    await slideUploadExpiry(env, ctx, row.id, row.createdAt);
  }
  const base = {
    fileId: row.id,
    name: row.name,
    mime: row.mime,
    kind: row.kind,
    sizeBytes: row.sizeBytes
  };
  if (row.kind === 'image' || row.kind === 'audio') {
    return json({
      success: true,
      data: { ...base, url: `/api/ai-chat/files/${encodeURIComponent(row.id)}/content` }
    });
  }
  if (row.kind === 'table') {
    const sheets = queryFileSheetsOf(row.schemaJson);
    const sheetParam = (url.searchParams.get('sheet') ?? '').trim();
    const sheet = sheetParam
      ? sheets.find((s) => s.name === sheetParam)
      : (sheets[0] ?? null);
    if (sheetParam && !sheet) {
      return failure(
        `Unknown sheet "${sheetParam}". Available: ${sheets.map((s) => s.name).join(', ') || 'none'}.`,
        400
      );
    }
    const limit = parsePositiveInt(url.searchParams.get('limit'), PREVIEW_DEFAULT_LIMIT, PREVIEW_MAX_LIMIT);
    const offsetParam = url.searchParams.get('offset');
    const offset = offsetParam === null ? 0 : Math.max(0, Number.parseInt(offsetParam, 10) || 0);
    const key = sheet?.derivedKey ?? row.storageKey;
    const reader = /\.parquet$/i.test(key) ? 'read_parquet' : 'read_csv_auto';
    const uri = `s3://${bucketFor(env)}/${key}`;
    const result = await runQueryFile(env, ctx, {
      fileId: row.id,
      ...(sheet ? { sheet: sheet.name } : {}),
      sql: `SELECT * FROM ${reader}('${uri}') LIMIT ${limit} OFFSET ${offset}`
    });
    if (result.error) return json({ success: false, error: { message: result.error } }, 502);
    const columns = Array.isArray(result.columns)
      ? (result.columns as Array<{ name?: unknown }>).map((c) => String(c?.name ?? ''))
      : [];
    const rows = Array.isArray(result.rows) ? (result.rows as unknown[][]) : [];
    const totalRows = typeof sheet?.rowCount === 'number' && sheet.rowCount > 0 ? sheet.rowCount : rows.length;
    return json({
      success: true,
      data: {
        ...base,
        sheet: sheet?.name ?? null,
        columns,
        rows: rows.map((r) => columns.map((_, i) => (Array.isArray(r) ? r[i] ?? null : null))),
        totalRows,
        truncated: offset + rows.length < totalRows,
        limit,
        offset,
        note: 'Preview sample — query the full table with query_file.'
      }
    });
  }
  if (row.kind === 'document') {
    const doc = await env.DB.prepare('SELECT id, status FROM documents WHERE org_id = ? AND file_id = ?')
      .bind(ctx.orgId, row.id)
      .first<{ id: string; status: string }>();
    if (!doc || doc.status !== 'ready') {
      const isPdf = row.mime === 'application/pdf';
      return json({
        success: true,
        data: {
          ...base,
          status: doc ? doc.status : 'unindexed',
          text: null,
          truncated: false,
          totalChars: 0,
          previewUrl: isPdf ? `/api/ai-chat/files/${encodeURIComponent(row.id)}/content` : null,
          note: isPdf
            ? 'Open the PDF preview; save to Knowledge to enable text search.'
            : 'Save to Knowledge to index this document, then text preview becomes available.'
        }
      });
    }
    const chunks = await env.DB.prepare(
      'SELECT content, LENGTH(content) AS len FROM document_chunks WHERE document_id = ? ORDER BY chunk_index ASC LIMIT 20'
    )
      .bind(doc.id)
      .all<{ content: string; len: number }>();
    let text = '';
    for (const chunk of chunks.results) {
      if (text.length >= PREVIEW_TEXT_CHARS) break;
      text += (typeof chunk.content === 'string' ? chunk.content : '') + '\n';
    }
    const truncated = text.length > PREVIEW_TEXT_CHARS;
    if (truncated) text = text.slice(0, PREVIEW_TEXT_CHARS);
    const total = await env.DB.prepare('SELECT COALESCE(SUM(LENGTH(content)), 0) AS total FROM document_chunks WHERE document_id = ?')
      .bind(doc.id)
      .first<{ total: number }>();
    return json({
      success: true,
      data: {
        ...base,
        status: 'ready',
        text,
        truncated,
        totalChars: total?.total ?? text.length,
        previewUrl:
          row.mime === 'application/pdf' ? `/api/ai-chat/files/${encodeURIComponent(row.id)}/content` : null
      }
    });
  }
  return failure('Preview is not supported for this file kind.', 400);
}
