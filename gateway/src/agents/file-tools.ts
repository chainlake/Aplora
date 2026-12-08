import type { Env, Identity } from '../types';
import { uploadOwnerOrgIds } from '../api/upload-scope';
import { readAttachmentBytes } from './attachment-docs';
import {
  DIGEST_SUMMARY_MAX_CHARS,
  enqueueFileDigest,
  ensureDigestSummary,
  parseDigest,
  readDigestText,
  scoreLexicalPages,
  type UploadRowLike
} from './file-digest';

/**
 * P2 session file tools (list_session_files / describe_file / read_file /
 * view_image). All dispatch through runAgentTool (audit + observer +
 * quota) and never throw — errors return `{ error }` results.
 *
 * Authorization (uniform, no existence leak): the file must belong to the
 * caller's org+user AND (be an unremoved item of THIS thread, or be a
 * non-ephemeral saved/Knowledge file). Anything else is "not found".
 */

export const READ_FILE_MAX_CHARS = 12000;
export const READ_FILE_MAX_PAGES = 10;
export const DESCRIBE_SAMPLE_ROWS = 20;
export const VIEW_IMAGE_MAX_BYTES = 10 * 1024 * 1024;

/** P2 session file tools — exempt from exploration narrowing (see service). */
export const FILE_TOOL_NAMES = ['list_session_files', 'describe_file', 'read_file', 'view_image'];

export interface SessionFileRow extends UploadRowLike {
  size_bytes: number | null;
  expires_at: string | null;
  is_ephemeral: number | null;
}

/** Owner check + thread-or-saved gate. Null = "not found" (never 403). */
export async function resolveSessionFile(
  env: Env,
  ctx: Identity,
  threadId: string | undefined,
  fileId: string
): Promise<SessionFileRow | null> {
  const row = await env.DB.prepare(
    'SELECT id, org_id, user_id, name, mime, kind, size_bytes, schema_json, digest_json, digest_status, storage_key, expires_at, is_ephemeral FROM agent_uploads WHERE id = ? AND org_id IN (?, ?) AND user_id = ?'
  )
    .bind(fileId, ...uploadOwnerOrgIds(ctx), ctx.sub)
    .first<SessionFileRow>();
  if (!row) return null;
  const saved = (row.is_ephemeral ?? 1) === 0;
  if (saved && !threadId) return row;
  if (!threadId) return null;
  // Thread gate: a live upload/knowledge_doc row carries the in_context
  // toggle. in_context = 0 refuses — unless the row was (re-)pinned by
  // this turn's user message (@ mention, keepInContext), which is the
  // "explicit @ temporarily works" rule. No row: saved files stay
  // readable (Knowledge semantics); ephemeral files require the row.
  try {
    const item = await env.DB.prepare(
      "SELECT in_context AS inContext, added_in_message_id AS addedInMessageId FROM thread_items WHERE thread_id = ? AND org_id = ? AND user_id = ? AND item_type IN ('upload', 'knowledge_doc') AND ref_id = ? AND removed_at IS NULL"
    )
      .bind(threadId, ctx.orgId, ctx.sub, fileId)
      .first<{ inContext: number | null; addedInMessageId: string | null }>();
    if (!item) return saved ? row : null;
    if ((item.inContext ?? 1) === 1) return row;
    const latest = await env.DB.prepare(
      "SELECT id FROM agent_messages WHERE thread_id = ? AND role = 'user' ORDER BY created_at DESC LIMIT 1"
    )
      .bind(threadId)
      .first<{ id: string }>();
    if (latest && item.addedInMessageId && item.addedInMessageId === latest.id) return row;
    return null;
  } catch {
    // Legacy databases (or a mid-migration read): fall back to the P2
    // presence rule rather than failing reads.
    const legacy = await env.DB.prepare(
      'SELECT id FROM thread_items WHERE thread_id = ? AND org_id = ? AND user_id = ? AND item_type = ? AND ref_id = ? AND removed_at IS NULL'
    )
      .bind(threadId, ctx.orgId, ctx.sub, 'upload', fileId)
      .first<{ id: string }>();
    return legacy || saved ? row : null;
  }
}

function notFound(fileId: string): Record<string, unknown> {
  return { error: `File not found: ${fileId}. It may have been removed, expired, or belong to another conversation.` };
}

function kindLabel(kind: string | null): string {
  if (kind === 'table') return 'table';
  if (kind === 'image') return 'image';
  if (kind === 'audio') return 'audio';
  return 'document';
}

export async function runListSessionFiles(
  env: Env,
  ctx: Identity,
  threadId: string | undefined,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const kind = typeof args.kind === 'string' ? args.kind : undefined;
  const includeOut = args.includeNotInContext === true;
  if (!threadId) return { files: [] };
  const rows = await env.DB.prepare(
    'SELECT ti.ref_id AS refId, ti.in_context AS inContext, u.name, u.mime, u.kind, u.size_bytes AS sizeBytes, u.digest_json AS digestJson, u.digest_status AS digestStatus, u.expires_at AS expiresAt, u.is_ephemeral AS isEphemeral FROM thread_items ti JOIN agent_uploads u ON u.id = ti.ref_id AND u.org_id = ti.org_id AND u.user_id = ti.user_id WHERE ti.thread_id = ? AND ti.org_id = ? AND ti.user_id = ? AND ti.item_type = ? AND ti.removed_at IS NULL ORDER BY ti.added_at ASC'
  )
    .bind(threadId, ctx.orgId, ctx.sub, 'upload')
    .all<{
      refId: string;
      inContext: number | null;
      name: string;
      mime: string;
      kind: string;
      sizeBytes: number;
      digestJson: string | null;
      digestStatus: string | null;
      expiresAt: string;
      isEphemeral: number | null;
    }>();
  const files = [];
  for (const r of rows.results) {
    if (!includeOut && (r.inContext ?? 1) === 0) continue;
    if (kind && r.kind !== kind) continue;
    const digest = parseDigest({ digest_json: r.digestJson });
    files.push({
      fileId: r.refId,
      name: r.name,
      mime: r.mime,
      kind: kindLabel(r.kind),
      sizeBytes: r.sizeBytes,
      inContext: (r.inContext ?? 1) === 1,
      ephemeral: (r.isEphemeral ?? 1) === 1,
      digestStatus: r.digestStatus ?? 'pending',
      summary: digest?.summary ?? null,
      needsOcr: digest?.needsOcr === true
    });
  }
  return { files };
}

function tableSchemaFromRow(row: SessionFileRow): { sheets: { name: string; columns: string[]; rowCount: number; previewRows: Record<string, unknown>[] }[] } | null {
  if (!row.schema_json) return null;
  try {
    const parsed = JSON.parse(row.schema_json) as {
      sheets?: { name?: unknown; columns?: unknown; rowCount?: unknown; previewRows?: unknown }[];
    };
    if (!Array.isArray(parsed.sheets)) return null;
    return {
      sheets: parsed.sheets.map((s) => ({
        name: String(s.name ?? 'Sheet1'),
        columns: Array.isArray(s.columns) ? s.columns.map((c) => String(c)) : [],
        rowCount: typeof s.rowCount === 'number' ? s.rowCount : 0,
        previewRows: Array.isArray(s.previewRows) ? (s.previewRows as Record<string, unknown>[]).slice(0, DESCRIBE_SAMPLE_ROWS) : []
      }))
    };
  } catch {
    return null;
  }
}

export async function runDescribeFile(
  env: Env,
  ctx: Identity,
  threadId: string | undefined,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const fileId = typeof args.fileId === 'string' ? args.fileId : '';
  if (!fileId) return { error: 'describe_file needs { fileId }.' };
  const row = await resolveSessionFile(env, ctx, threadId, fileId);
  if (!row) return notFound(fileId);
  // P2 sweeper-lite: describing a digest-less file re-drives generation.
  if (!row.digest_json) enqueueFileDigest(env, { orgId: ctx.orgId, userId: ctx.sub }, fileId);
  const kind = kindLabel(row.kind);
  const digest = parseDigest(row);
  if (kind === 'table') {
    // Served from the stored digest/schema — no connector call, so this
    // works even when the connector is down (acceptance: 结构仍可回答).
    const schema = tableSchemaFromRow(row);
    const sheetArg = typeof args.sheet === 'string' ? args.sheet : undefined;
    const sheets = schema?.sheets.filter((s) => !sheetArg || s.name === sheetArg) ?? [];
    return {
      file: { fileId: row.id, name: row.name, kind, mime: row.mime, sizeBytes: row.size_bytes },
      sheets: sheets.map((s) => ({ name: s.name, columns: s.columns, rowCount: s.rowCount, sampleRows: s.previewRows })),
      sheetsTruncated: schema ? schema.sheets.length : 0,
      digestStatus: row.digest_status ?? 'pending',
      announcement: `Table "${row.name}": ${sheets.map((s) => `${s.name} (${s.rowCount} rows)`).join(', ') || 'schema unavailable'}. Query with query_file.`
    };
  }
  if (kind === 'image') {
    return {
      file: { fileId: row.id, name: row.name, kind, mime: row.mime, sizeBytes: row.size_bytes },
      caption: digest?.caption ?? null,
      digestStatus: row.digest_status ?? 'pending',
      announcement: digest?.caption
        ? `Image "${row.name}": ${digest.caption}`
        : `Image "${row.name}" has no caption yet — call view_image to see it.`
    };
  }
  // Documents (+ audio stub): pages/outline/summary/needs_ocr from digest.
  return {
    file: { fileId: row.id, name: row.name, kind, mime: row.mime, sizeBytes: row.size_bytes },
    pages: digest?.pages ?? null,
    chars: digest?.chars ?? null,
    title: digest?.title ?? null,
    outline: digest?.outline ?? [],
    summary: digest?.summary ?? null,
    needsOcr: digest?.needsOcr === true,
    language: digest?.language ?? null,
    digestStatus: row.digest_status ?? 'pending',
    announcement: digest?.needsOcr
      ? `"${row.name}" looks scanned with no readable text (needs_ocr).`
      : digest?.summary ?? `Document "${row.name}": ${digest?.pages ?? '?'} pages. Read with read_file.`
  };
}

export async function runReadFile(
  env: Env,
  ctx: Identity,
  threadId: string | undefined,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const fileId = typeof args.fileId === 'string' ? args.fileId : '';
  if (!fileId) return { error: 'read_file needs { fileId }.' };
  const row = await resolveSessionFile(env, ctx, threadId, fileId);
  if (!row) return notFound(fileId);
  const kind = kindLabel(row.kind);
  if (kind === 'table') {
    return {
      error: `"${row.name}" is a table — read structure with describe_file and query rows with query_file, not read_file.`,
      guidance: 'Call describe_file { fileId } for schema/samples, then query_file { fileId, sql }.'
    };
  }
  if (kind === 'image') {
    return {
      error: `"${row.name}" is an image — use view_image for pixels, not read_file.`,
      guidance: 'Call describe_file { fileId } for the caption, or view_image { fileId } to see it.'
    };
  }
  if (kind === 'audio') {
    return { error: `"${row.name}" is audio — transcripts are not readable in this turn.` };
  }
  const digest = parseDigest(row);
  if (digest?.needsOcr) {
    return {
      needsOcr: true,
      file: { fileId: row.id, name: row.name },
      message: `"${row.name}" appears to be a scanned document with no machine-readable text. Tell the user this in their own language, and point them at the "extract text" action on the message/file card (the button label follows the UI language) — OCR takes a few minutes, afterwards they can keep asking. Do not retry reading on your own.`
    };
  }
  const stored = await readDigestText(env, ctx.orgId, fileId);
  if (!stored || !stored.pages.length) {
    // Text not stored yet — re-drive the digest, then say so honestly.
    enqueueFileDigest(env, { orgId: ctx.orgId, userId: ctx.sub }, fileId);
    return {
      error: `"${row.name}" has no readable text yet (digest ${row.digest_status ?? 'pending'}). Say what the file is from its name and offer to retry shortly.`,
      digestStatus: row.digest_status ?? 'pending'
    };
  }
  const maxChars = Math.min(
    typeof args.maxChars === 'number' && args.maxChars > 0 ? Math.floor(args.maxChars) : READ_FILE_MAX_CHARS,
    READ_FILE_MAX_CHARS
  );
  const query = typeof args.query === 'string' && args.query.trim() ? args.query.trim() : null;

  const fullRange =
    args.pages !== undefined && args.pages !== null
      ? (() => {
          const p = args.pages as { from?: unknown; to?: unknown };
          const from = Math.max(1, Math.floor(Number(p.from ?? 1)) || 1);
          const to = Math.min(stored.pages.length, Math.floor(Number(p.to ?? stored.pages.length)) || stored.pages.length);
          return { from, to };
        })()
      : { from: 1, to: stored.pages.length };

  let picked = stored.pages.filter((p) => p.page >= fullRange.from && p.page <= fullRange.to).slice(0, READ_FILE_MAX_PAGES);
  let viaQuery: string | null = null;
  if (query) {
    const hits = scoreLexicalPages(query, stored.pages, 5);
    if (!hits.length) {
      return {
        file: { fileId: row.id, name: row.name, pages: stored.pages.length },
        query,
        passages: [],
        truncated: false,
        announcement: `No passage in "${row.name}" matches "${query}". Answer from the manifest summary or say it is not covered.`
      };
    }
    picked = hits.map((h) => ({ page: h.page, kind: stored.pages.find((p) => p.page === h.page)?.kind ?? 'page', text: h.text }));
    viaQuery = query;
  }

  let text = picked.map((p) => `[p.${p.page}] ${p.text}`).join('\n\n');
  let truncated = false;
  if (text.length > maxChars) {
    text = `${text.slice(0, maxChars)}…[truncated ${text.length - maxChars} chars]`;
    truncated = true;
  }

  // Lazy LLM summary on first FULL read (no query, whole range): at most
  // one success per file, bounded attempts, capped concurrency. Never
  // blocks or fails the read.
  if (!query && fullRange.from === 1 && fullRange.to === stored.pages.length && threadId) {
    const all = stored.pages.map((p) => p.text).join('\n\n');
    void ensureDigestSummary(env, { orgId: ctx.orgId, userId: ctx.sub }, fileId, all);
  }

  return {
    file: { fileId: row.id, name: row.name, pages: stored.pages.length, totalChars: stored.totalChars },
    ...(viaQuery ? { query: viaQuery } : { from: fullRange.from, to: fullRange.to }),
    text,
    truncated,
    digestSummaryCap: DIGEST_SUMMARY_MAX_CHARS,
    announcement: `Read "${row.name}" (p.${picked.map((p) => p.page).join(',')}${truncated ? ', truncated' : ''}) — answer from this text.`
  };
}

export interface ViewImageResult {
  viewed: boolean;
  file: { fileId: string; name: string };
  caption: string | null;
  /** Stripped by the agent loop before history/audit; pixels ride along. */
  __viewImage?: { dataUrl: string; name: string };
  note?: string;
  error?: string;
}

export async function runViewImage(
  env: Env,
  ctx: Identity,
  threadId: string | undefined,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const fileId = typeof args.fileId === 'string' ? args.fileId : '';
  if (!fileId) return { error: 'view_image needs { fileId }.' };
  const row = await resolveSessionFile(env, ctx, threadId, fileId);
  if (!row) return notFound(fileId);
  if (kindLabel(row.kind) !== 'image') {
    return { error: `"${row.name}" is not an image — use read_file (documents) or describe_file (tables).` };
  }
  const digest = parseDigest(row);
  let bytes: Uint8Array;
  try {
    bytes = await readAttachmentBytes(env, row.storage_key);
  } catch {
    return {
      viewed: false,
      file: { fileId: row.id, name: row.name },
      caption: digest?.caption ?? null,
      note: 'Image bytes are unavailable; answer from the caption only and say the pixels could not load.'
    };
  }
  if (bytes.length > VIEW_IMAGE_MAX_BYTES) {
    return {
      viewed: false,
      file: { fileId: row.id, name: row.name },
      caption: digest?.caption ?? null,
      note: 'Image exceeds the 10MB pixel budget; answer from the caption only.'
    };
  }
  const mime = row.mime || 'image/png';
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  const base64 = btoa(binary);
  return {
    viewed: true,
    file: { fileId: row.id, name: row.name },
    caption: digest?.caption ?? null,
    __viewImage: { dataUrl: `data:${mime};base64,${base64}`, name: row.name },
    announcement: `Viewing "${row.name}" — pixels attached below; the caption ("${(digest?.caption ?? '').slice(0, 120)}") is fallback only, pixels win.`
  };
}
