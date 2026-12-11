import { streamAgentReply } from '../agents/service';
import { gatewayAgentModels } from '../agents/models';
import { createQueryAsset, finishQueryAsset } from '../assets';
import {
  DATA_SOURCE_ACCESS_DENIED_MESSAGE,
  getConnectionById,
  getDefaultConnection,
  isDataSourceAccessDeniedError,
  queryConnector
} from '../connectors/connector';
import { pagesFromSchemaJson, slideEphemeralExpiry } from './agent-files';
import { upsertThreadItem } from './thread-items';
import { failure, json } from '../lib/http';
import { billingOrgId, checkQuotaExceeded } from './org-billing';
import { requireMfaComplianceForActiveOrg } from '../auth/mfa-enforcement';
import { governedReadOnlySql } from '../sql/policy';
import type { Env, Identity } from '../types';
import { uploadOwnerOrgIds } from './upload-scope';

function parseChartSpecs(value: unknown): unknown[] | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function parseToolCalls(value: unknown): unknown[] | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Per-step thinking rounds ({step, text, summary?}) for the thread's trace
 * timeline. Rows predate the column (NULL) or may hold garbage — return
 * undefined so the console renders tools only, never 500ing history.
 */
function parseThinkings(value: unknown): unknown[] | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Public commentary persisted per tool step (`commentary_json`, 0056). Always
 * returns an array so the console never has to null-guard a run's entries.
 */
export function parseCommentary(value: unknown): { step: number; text: string }[] {
  if (typeof value !== 'string' || !value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    const out: { step: number; text: string }[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object') continue;
      const record = entry as Record<string, unknown>;
      if (typeof record.text !== 'string' || !record.text.trim()) continue;
      out.push({ step: typeof record.step === 'number' ? record.step : 0, text: record.text });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Plan 008 (agent attachments P2): verified attachment metadata persisted on
 * the user message row as `attachments_json`. Old rows predate the column
 * (NULL) or may hold garbage — always return an array, never throw, so
 * thread history loads can never 500 on attachment data.
 */
export interface VerifiedAttachment {
  fileId: string;
  name: string;
  mime: string;
  kind: string;
  sizeBytes: number;
  storageKey: string;
  schemaJson: string | null;
  /** P2: document page count from schema_json (null when unknown). */
  pages: number | null;
  /** Plan 009: console-selected sheet name (optional, passed through when present). */
  sheet?: string;
}

export function parseAttachments(value: unknown): VerifiedAttachment[] {
  if (typeof value !== 'string' || !value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    const out: VerifiedAttachment[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object') continue;
      const record = entry as Record<string, unknown>;
      if (typeof record.fileId !== 'string' || !record.fileId) continue;
      out.push({
        fileId: record.fileId,
        name: typeof record.name === 'string' ? record.name : '',
        mime: typeof record.mime === 'string' ? record.mime : 'application/octet-stream',
        kind: typeof record.kind === 'string' ? record.kind : 'other',
        sizeBytes: typeof record.sizeBytes === 'number' ? record.sizeBytes : 0,
        storageKey: typeof record.storageKey === 'string' ? record.storageKey : '',
        schemaJson: typeof record.schemaJson === 'string' ? record.schemaJson : null,
        pages:
          typeof record.pages === 'number'
            ? record.pages
            : pagesFromSchemaJson(typeof record.schemaJson === 'string' ? record.schemaJson : null),
        ...(typeof record.sheet === 'string' && record.sheet ? { sheet: record.sheet } : {})
      });
    }
    return out;
  } catch {
    return [];
  }
}

export const ATTACHMENT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Plan 008: images above this are rejected (413) — vision payload cap, mirrored in agents/service.ts. */
const ATTACHMENT_VISION_MAX_BYTES = 10 * 1024 * 1024;

export interface AgentUploadRef {
  id: string;
  name: string;
  mime: string;
  kind: string;
  size_bytes: number;
  storage_key: string;
  schema_json: string | null;
  expires_at: string;
  is_ephemeral: number | null;
}

/** Row → verified attachment (shared by the current-turn verifier below and
 * the follow-up history-image loader; single mapping, no drift). */
export function toVerifiedAttachment(row: AgentUploadRef, sheet?: string): VerifiedAttachment {
  return {
    fileId: row.id,
    name: row.name,
    mime: row.mime,
    kind: row.kind,
    sizeBytes: row.size_bytes,
    storageKey: row.storage_key,
    schemaJson: row.schema_json,
    pages: pagesFromSchemaJson(row.schema_json),
    ...(sheet ? { sheet } : {})
  };
}

/** True when the upload row is past its expiry. Saved (is_ephemeral=0)
 * uploads never expire. */
export function isUploadExpired(row: AgentUploadRef): boolean {
  if ((row.is_ephemeral ?? 0) === 0) return false;
  return Number.isFinite(Date.parse(row.expires_at)) && Date.parse(row.expires_at) <= Date.now();
}

/** Follow-up turns re-include this many of the thread's most recent images
 * (ChatGPT behavior: no re-upload needed). Bounded — each image rides every
 * later turn's context until it ages out of the window. */
const HISTORY_IMAGE_MAX = 2;
/** How many past user messages to scan for images (covers re-sends). */
const HISTORY_IMAGE_SCAN = 5;

/**
 * Opaque keyset cursor for the paged thread list: base64url of
 * `[pinned(0|1), updatedAt(ISO), id]`. Legacy databases without the `pinned`
 * column use the 2-tuple `[updatedAt, id]`.
 */
export function encodeThreadCursor(pinned: number, updatedAt: string, id: string): string {
  const raw = JSON.stringify([pinned, updatedAt, id]);
  return btoa(raw).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

export function decodeThreadCursor(
  cursor: string
):
  | { pinned: number; updatedAt: string; id: string }
  | { pinned: null; updatedAt: string; id: string }
  | null {
  try {
    const padded = cursor.replaceAll('-', '+').replaceAll('_', '/');
    const raw = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
    const tuple = JSON.parse(raw) as unknown;
    if (
      Array.isArray(tuple) &&
      tuple.length === 3 &&
      (tuple[0] === 0 || tuple[0] === 1) &&
      typeof tuple[1] === 'string' &&
      typeof tuple[2] === 'string'
    ) {
      return { pinned: tuple[0], updatedAt: tuple[1], id: tuple[2] };
    }
    if (
      Array.isArray(tuple) &&
      tuple.length === 2 &&
      typeof tuple[0] === 'string' &&
      typeof tuple[1] === 'string'
    ) {
      return { pinned: null, updatedAt: tuple[0], id: tuple[1] };
    }
    return null;
  } catch {
    return null;
  }
}

const THREAD_PAGE_DEFAULT_LIMIT = 50;
const THREAD_PAGE_MAX_LIMIT = 100;

interface ThreadListRow {
  id: string;
  title: string;
  pinned: number | null;
  createdAt: string;
  updatedAt: string;
  /** Latest user message snippet (120 chars) for list previews. Null when the thread has no messages yet. */
  preview: string | null;
  /** Total message rows in the thread. */
  messageCount: number;
}

function mapThreadRow({
  pinned,
  ...rest
}: ThreadListRow): Omit<ThreadListRow, 'pinned'> & { pinned: boolean } {
  return { ...rest, pinned: Number(pinned) === 1 };
}

/**
 * Paged thread list (`limit` / `cursor` / `q` present): keyset pagination
 * over `pinned DESC, updated_at DESC, id DESC` plus case-insensitive title
 * search. Returns `{ threads, nextCursor }` where `nextCursor` is null on the
 * last page. The plain legacy array response (no paging params) is kept for
 * backward compatibility.
 */
async function listAgentThreadPage(
  env: Env,
  ctx: Identity,
  limitParam: string | null,
  cursorParam: string | null,
  qParam: string | null
): Promise<Response> {
  const parsedLimit = limitParam === null ? Number.NaN : Number.parseInt(limitParam, 10);
  const limit = Number.isNaN(parsedLimit)
    ? THREAD_PAGE_DEFAULT_LIMIT
    : Math.min(Math.max(parsedLimit, 1), THREAD_PAGE_MAX_LIMIT);
  if (limitParam !== null && (!Number.isInteger(parsedLimit) || parsedLimit < 1)) {
    return failure('limit must be a positive integer.', 400);
  }
  const query = (qParam ?? '').trim();
  const scope = '';
  const scopeBinds: (string | number)[] = [];

  // `instr(lower())` instead of LIKE so `%` / `_` in the query are literal.
  const searchSql = query ? ' AND instr(lower(title), lower(?)) > 0' : '';
  const searchBinds: (string | number)[] = query ? [query] : [];

  const toPage = (rows: ThreadListRow[]): Response => {
    const mapped = rows.map(mapThreadRow);
    const page = mapped.slice(0, limit);
    const last = page[page.length - 1];
    return json({
      success: true,
      data: {
        threads: page,
        nextCursor:
          mapped.length > limit && last
            ? encodeThreadCursor(Number(last.pinned), last.updatedAt, last.id)
            : null
      }
    });
  };

  if (cursorParam !== null) {
    const cursor = decodeThreadCursor(cursorParam);
    if (!cursor) return failure('Invalid cursor.', 400);
    // Legacy 2-tuple cursors predate the `pinned` column — stay on the
    // legacy path so ordering stays consistent within the walk.
    if (cursor.pinned === null) {
      return listAgentThreadPageLegacy(env, ctx, limit, query, cursor);
    }
    try {
      const items = await env.DB.prepare(
        `SELECT id, title, pinned, created_at AS createdAt, updated_at AS updatedAt, COALESCE((SELECT substr(content, 1, 120) FROM agent_messages WHERE thread_id = agent_threads.id AND role = 'user' ORDER BY created_at DESC, id DESC LIMIT 1), (SELECT substr(content, 1, 120) FROM agent_messages WHERE thread_id = agent_threads.id ORDER BY created_at DESC, id DESC LIMIT 1)) AS preview, (SELECT COUNT(*) FROM agent_messages WHERE thread_id = agent_threads.id) AS messageCount FROM agent_threads WHERE org_id = ? AND user_id = ?${scope}${searchSql} AND ((pinned < ?) OR (pinned = ? AND updated_at < ?) OR (pinned = ? AND updated_at = ? AND id < ?)) ORDER BY pinned DESC, updated_at DESC, id DESC LIMIT ?`
      )
        .bind(
          ctx.orgId,
          ctx.sub,
          ...scopeBinds,
          ...searchBinds,
          cursor.pinned,
          cursor.pinned,
          cursor.updatedAt,
          cursor.pinned,
          cursor.updatedAt,
          cursor.id,
          limit + 1
        )
        .all<ThreadListRow>();
      return toPage(items.results);
    } catch {
      // Legacy databases predate the `pinned` column — retry without it.
      return listAgentThreadPageLegacy(env, ctx, limit, query, null);
    }
  }

  try {
    const items = await env.DB.prepare(
      `SELECT id, title, pinned, created_at AS createdAt, updated_at AS updatedAt, COALESCE((SELECT substr(content, 1, 120) FROM agent_messages WHERE thread_id = agent_threads.id AND role = 'user' ORDER BY created_at DESC, id DESC LIMIT 1), (SELECT substr(content, 1, 120) FROM agent_messages WHERE thread_id = agent_threads.id ORDER BY created_at DESC, id DESC LIMIT 1)) AS preview, (SELECT COUNT(*) FROM agent_messages WHERE thread_id = agent_threads.id) AS messageCount FROM agent_threads WHERE org_id = ? AND user_id = ?${scope}${searchSql} ORDER BY pinned DESC, updated_at DESC, id DESC LIMIT ?`
    )
      .bind(ctx.orgId, ctx.sub, ...scopeBinds, ...searchBinds, limit + 1)
      .all<ThreadListRow>();
    return toPage(items.results);
  } catch {
    // Legacy databases predate the `pinned` column — degrade to unpinned
    // rather than 500ing the thread list.
    return listAgentThreadPageLegacy(env, ctx, limit, query, null);
  }
}

async function listAgentThreadPageLegacy(
  env: Env,
  ctx: Identity,
  limit: number,
  query: string,
  cursor: { updatedAt: string; id: string } | null
): Promise<Response> {
  const scope = '';
  const scopeBinds: (string | number)[] = [];
  const searchSql = query ? ' AND instr(lower(title), lower(?)) > 0' : '';
  const searchBinds: (string | number)[] = query ? [query] : [];
  const keysetSql = cursor ? ' AND ((updated_at < ?) OR (updated_at = ? AND id < ?))' : '';
  const keysetBinds: (string | number)[] = cursor
    ? [cursor.updatedAt, cursor.updatedAt, cursor.id]
    : [];
  const items = await env.DB.prepare(
    `SELECT id, title, created_at AS createdAt, updated_at AS updatedAt, COALESCE((SELECT substr(content, 1, 120) FROM agent_messages WHERE thread_id = agent_threads.id AND role = 'user' ORDER BY created_at DESC, id DESC LIMIT 1), (SELECT substr(content, 1, 120) FROM agent_messages WHERE thread_id = agent_threads.id ORDER BY created_at DESC, id DESC LIMIT 1)) AS preview, (SELECT COUNT(*) FROM agent_messages WHERE thread_id = agent_threads.id) AS messageCount FROM agent_threads WHERE org_id = ? AND user_id = ?${scope}${searchSql}${keysetSql} ORDER BY updated_at DESC, id DESC LIMIT ?`
  )
    .bind(ctx.orgId, ctx.sub, ...scopeBinds, ...searchBinds, ...keysetBinds, limit + 1)
    .all<{ id: string; title: string; createdAt: string; updatedAt: string }>();
  const rows = items.results.map((row) => ({ ...row, pinned: false }));
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return json({
    success: true,
    data: {
      threads: page,
      nextCursor: rows.length > limit && last ? legacyCursor(last.updatedAt, last.id) : null
    }
  });
}

/** Legacy 2-tuple cursor (no pin slot): base64url of `[updatedAt, id]`. */
function legacyCursor(updatedAt: string, id: string): string {
  const raw = JSON.stringify([updatedAt, id]);
  return btoa(raw).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

export async function handleAgentThreads(
  env: Env,
  ctx: Identity,
  request: Request,
  url: URL
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  if (request.method === 'GET') {
    const limitParam = url.searchParams.get('limit');
    const cursorParam = url.searchParams.get('cursor');
    const qParam = url.searchParams.get('q');
    if (limitParam !== null || cursorParam !== null || qParam !== null) {
      return listAgentThreadPage(env, ctx, limitParam, cursorParam, qParam);
    }
    const params: (string | number)[] = [ctx.orgId, ctx.sub];
    const scope = '';
    try {
      const items = await env.DB.prepare(
        `SELECT id, title, pinned, created_at AS createdAt, updated_at AS updatedAt, COALESCE((SELECT substr(content, 1, 120) FROM agent_messages WHERE thread_id = agent_threads.id AND role = 'user' ORDER BY created_at DESC, id DESC LIMIT 1), (SELECT substr(content, 1, 120) FROM agent_messages WHERE thread_id = agent_threads.id ORDER BY created_at DESC, id DESC LIMIT 1)) AS preview, (SELECT COUNT(*) FROM agent_messages WHERE thread_id = agent_threads.id) AS messageCount FROM agent_threads WHERE org_id = ? AND user_id = ?${scope} ORDER BY pinned DESC, updated_at DESC`
      )
        .bind(...params)
        .all<{
          id: string;
          title: string;
          pinned: number | null;
          createdAt: string;
          updatedAt: string;
        }>();
      return json({
        success: true,
        data: items.results.map(({ pinned, ...rest }) => ({
          ...rest,
          pinned: Number(pinned) === 1
        }))
      });
    } catch {
      // Legacy databases predate the `pinned` column — degrade to unpinned
      // rather than 500ing the thread list.
      const legacy = await env.DB.prepare(
        `SELECT id, title, created_at AS createdAt, updated_at AS updatedAt, COALESCE((SELECT substr(content, 1, 120) FROM agent_messages WHERE thread_id = agent_threads.id AND role = 'user' ORDER BY created_at DESC, id DESC LIMIT 1), (SELECT substr(content, 1, 120) FROM agent_messages WHERE thread_id = agent_threads.id ORDER BY created_at DESC, id DESC LIMIT 1)) AS preview, (SELECT COUNT(*) FROM agent_messages WHERE thread_id = agent_threads.id) AS messageCount FROM agent_threads WHERE org_id = ? AND user_id = ?${scope} ORDER BY updated_at DESC`
      )
        .bind(...params)
        .all<{ id: string; title: string; createdAt: string; updatedAt: string }>();
      return json({
        success: true,
        data: legacy.results.map((row) => ({ ...row, pinned: false }))
      });
    }
  }
  const body = (await request.json()) as { title?: string };
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  await env.DB.prepare(
    'INSERT INTO agent_threads (id, org_id, user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
  )
    .bind(id, ctx.orgId, ctx.sub, body.title?.trim() || '', now, now)
    .run();
  return json(
    {
      success: true,
      data: { id, title: body.title?.trim() || '', pinned: false, createdAt: now, updatedAt: now }
    },
    201
  );
}

export async function handleAgentThread(
  env: Env,
  ctx: Identity,
  id: string,
  request: Request,
  url: URL
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;
  let thread: {
    id: string;
    title: string;
    pinned: number | null;
    createdAt: string;
    updatedAt: string;
  } | null;
  try {
    thread = await env.DB.prepare(
      'SELECT id, title, pinned, created_at AS createdAt, updated_at AS updatedAt FROM agent_threads WHERE id = ? AND org_id = ? AND user_id = ?'
    )
      .bind(id, ctx.orgId, ctx.sub)
      .first<{
        id: string;
        title: string;
        pinned: number | null;
        createdAt: string;
        updatedAt: string;
      }>();
  } catch {
    // Legacy databases predate the `pinned` column — degrade to unpinned.
    const legacy = await env.DB.prepare(
      'SELECT id, title, created_at AS createdAt, updated_at AS updatedAt FROM agent_threads WHERE id = ? AND org_id = ? AND user_id = ?'
    )
      .bind(id, ctx.orgId, ctx.sub)
      .first<{ id: string; title: string; createdAt: string; updatedAt: string }>();
    thread = legacy ? { ...legacy, pinned: 0 } : null;
  }
  if (!thread) return failure('Thread not found.', 404);
  const { pinned, ...threadBase } = thread;
  const threadPinned = Number(pinned) === 1;
  if (request.method === 'GET') {
    let messages: {
      results: {
        id: string;
        threadId: string;
        role: string;
        content: string;
        chartSpecsJson: string | null;
        toolCallsJson: string | null;
        thinkingJson: string | null;
        commentaryJson: string | null;
        durationMs: number | null;
        attachmentsJson: string | null;
        createdAt: string;
      }[];
    };
    try {
      messages = await env.DB.prepare(
        'SELECT id, thread_id AS threadId, role, content, chart_specs_json AS chartSpecsJson, tool_calls_json AS toolCallsJson, thinking_json AS thinkingJson, commentary_json AS commentaryJson, duration_ms AS durationMs, attachments_json AS attachmentsJson, created_at AS createdAt FROM agent_messages WHERE thread_id = ? ORDER BY created_at'
      )
        .bind(id)
        .all<{
          id: string;
          threadId: string;
          role: string;
          content: string;
          chartSpecsJson: string | null;
          toolCallsJson: string | null;
          thinkingJson: string | null;
          commentaryJson: string | null;
          durationMs: number | null;
          attachmentsJson: string | null;
          createdAt: string;
        }>();
    } catch {
      // Legacy databases predate the `thinking_json` column (older ones
      // even predate plan-008 `attachments_json`) — degrade to no
      // thinking/attachments rather than 500ing thread history.
      const legacy = await env.DB.prepare(
        'SELECT id, thread_id AS threadId, role, content, chart_specs_json AS chartSpecsJson, tool_calls_json AS toolCallsJson, created_at AS createdAt FROM agent_messages WHERE thread_id = ? ORDER BY created_at'
      )
        .bind(id)
        .all<{
          id: string;
          threadId: string;
          role: string;
          content: string;
          chartSpecsJson: string | null;
          toolCallsJson: string | null;
          createdAt: string;
        }>();
      messages = {
        results: legacy.results.map((row) => ({
          ...row,
          thinkingJson: null,
          commentaryJson: null,
          durationMs: null,
          attachmentsJson: null
        }))
      };
    }
    return json({
      success: true,
      data: {
        ...threadBase,
        pinned: threadPinned,
        userId: ctx.sub,
        connectionId: null,
        messages: messages.results.map(
          ({
            chartSpecsJson,
            toolCallsJson,
            thinkingJson,
            commentaryJson,
            durationMs,
            attachmentsJson,
            ...message
          }) => ({
            ...message,
            chartSpecs: parseChartSpecs(chartSpecsJson),
            toolCalls: parseToolCalls(toolCallsJson),
            thinking: parseThinkings(thinkingJson),
            commentary: parseCommentary(commentaryJson),
            durationMs: typeof durationMs === 'number' ? durationMs : null,
            attachments: parseAttachments(attachmentsJson)
          })
        )
      }
    });
  }
  if (request.method === 'PATCH') {
    const body = (await request.json()) as { title?: string; pinned?: boolean };
    const hasTitle = typeof body.title === 'string' && body.title.trim().length > 0;
    const hasPinned = typeof body.pinned === 'boolean';
    if (!hasTitle && !hasPinned) return failure('title or pinned is required.');
    // Pinning is not activity, and neither is a no-op rename: only a title
    // that actually differs bumps updated_at, so opening rename and
    // cancelling (or submitting unchanged) never reorders the thread list.
    const nextTitle = hasTitle ? (body.title as string).trim() : threadBase.title;
    const titleChanged = nextTitle !== threadBase.title;
    const updatedAt = titleChanged ? new Date().toISOString() : threadBase.updatedAt;
    const sets: string[] = [];
    const binds: (string | number)[] = [];
    if (titleChanged) {
      sets.push('title = ?');
      binds.push(nextTitle);
    }
    if (hasPinned) {
      sets.push('pinned = ?');
      binds.push(body.pinned ? 1 : 0);
    }
    if (titleChanged) {
      sets.push('updated_at = ?');
      binds.push(updatedAt);
    }
    if (sets.length > 0) {
      binds.push(id);
      await env.DB.prepare(`UPDATE agent_threads SET ${sets.join(', ')} WHERE id = ?`)
        .bind(...binds)
        .run();
    }
    return json({
      success: true,
      data: {
        ...threadBase,
        title: nextTitle,
        pinned: hasPinned ? (body.pinned as boolean) : threadPinned,
        updatedAt,
        userId: ctx.sub,
        connectionId: null
      }
    });
  }
  if (request.method === 'DELETE') {
    await env.DB.prepare('DELETE FROM agent_threads WHERE id = ?').bind(id).run();
    return json({ success: true });
  }
  return failure('Unsupported thread operation.', 405);
}

/**
 * P2: whether follow-up turns auto re-inject thread history images.
 * Defaults OFF (on-demand view_image + manifest cover follow-ups);
 * AGENT_HISTORY_IMAGES_AUTO=1 restores the pre-P2 behavior. Exported for tests.
 */
export function shouldAutoIncludeHistoryImages(env: Env): boolean {
  return (env.AGENT_HISTORY_IMAGES_AUTO ?? '').trim() === '1';
}

/**
 * P2: rebuild turn history server-side from agent_messages (with per-round
 * tool_digest blocks) so later turns can cite tool results without
 * re-running. Returns [] when the thread has no persisted rows — callers
 * fall back to the client-sent messages (new threads, optimistic turns,
 * multi-device races). Never throws.
 */
export async function loadThreadHistory(
  env: Env,
  threadId: string
): Promise<{ role: 'user' | 'assistant'; content: string }[]> {
  try {
    const rows = await env.DB.prepare(
      'SELECT role, content, tool_digest AS toolDigest FROM agent_messages WHERE thread_id = ? ORDER BY created_at DESC LIMIT 60'
    )
      .bind(threadId)
      .all<{ role: string; content: string; toolDigest: string | null }>();
    if (!rows.results.length) return [];
    const out: { role: 'user' | 'assistant'; content: string }[] = [];
    for (const row of [...rows.results].reverse()) {
      if (row.role !== 'user' && row.role !== 'assistant') continue;
      const content = typeof row.content === 'string' ? row.content : '';
      if (!content.trim() && !row.toolDigest) continue;
      out.push(
        row.role === 'assistant' && row.toolDigest
          ? {
              role: 'assistant',
              content: `${content}\n\n[Previous tool results]\n${row.toolDigest}`
            }
          : { role: row.role, content }
      );
    }
    return out;
  } catch {
    // Legacy databases (or a mid-migration read) predate tool_digest —
    // fall back to plain rows rather than failing the turn.
    try {
      const rows = await env.DB.prepare(
        'SELECT role, content FROM agent_messages WHERE thread_id = ? ORDER BY created_at DESC LIMIT 60'
      )
        .bind(threadId)
        .all<{ role: string; content: string }>();
      return [...rows.results]
        .reverse()
        .filter(
          (r) =>
            (r.role === 'user' || r.role === 'assistant') &&
            typeof r.content === 'string' &&
            r.content.trim()
        )
        .map((r) => ({ role: r.role as 'user' | 'assistant', content: r.content }));
    } catch {
      return [];
    }
  }
}

/**
 * When a message is edited and resent, the thread's persisted history must
 * be replaced from that point forward — otherwise the edit only ever lives
 * in client-side state, and the original (pre-edit) messages reappear
 * verbatim the next time the thread is loaded from the DB (e.g. after
 * navigating away and back), silently discarding the edit.
 *
 * Takes a message *count* to keep, not an id: the client can always compute
 * "how many messages precede the one I'm editing" from its own in-memory
 * list, but a message it just sent in the current session carries a
 * client-generated placeholder id ('user-' + Date.now(), see
 * utils/helpers.ts) that never matches the server-assigned UUID until the
 * thread is reloaded from the API — so an id-based lookup would silently
 * no-op for exactly the case this exists to fix (editing a message right
 * after sending it, same session, no reload yet). Position is unambiguous
 * regardless of id provenance.
 */
export async function truncateThreadToCount(
  env: Env,
  threadId: string,
  keepCount: number
): Promise<void> {
  if (!Number.isInteger(keepCount) || keepCount < 0) return;
  await env.DB.prepare(
    'DELETE FROM agent_messages WHERE thread_id = ? AND id NOT IN (SELECT id FROM agent_messages WHERE thread_id = ? ORDER BY created_at LIMIT ?)'
  )
    .bind(threadId, threadId, keepCount)
    .run();
}

/** Follow-up image context, exported for tests. Re-include the thread's
 * most recent images (verified live against the caller's uploads) so a
 * follow-up turn can reference them without re-uploading. Gated on a bare
 * follow-up: when the current turn brings any new verified attachment (any
 * kind) the fresh files are the deictic referent and history pixels stay
 * out. Otherwise silent skips throughout — an expired/gone history file
 * must never 404 a follow-up turn. Current-turn ids win the dedup.
 * Never throws: history images are best-effort context, never
 * turn-blocking. */
export async function loadHistoryImages(
  env: Env,
  ctx: Identity,
  threadId: string,
  currentAttachments: VerifiedAttachment[]
): Promise<VerifiedAttachment[]> {
  if (currentAttachments.length > 0) return [];
  const historyImages: VerifiedAttachment[] = [];
  try {
    const prior = await env.DB.prepare(
      'SELECT attachments_json AS attachmentsJson FROM agent_messages WHERE thread_id = ? AND role = ? AND attachments_json IS NOT NULL ORDER BY created_at DESC LIMIT ?'
    )
      .bind(threadId, 'user', HISTORY_IMAGE_SCAN)
      .all<{ attachmentsJson: string }>();
    // Newest-first unique image fileIds across the scanned turns.
    const candidates: string[] = [];
    const seen = new Set<string>();
    for (const message of prior.results) {
      for (const entry of parseAttachments(message.attachmentsJson)) {
        if (entry.kind !== 'image' || seen.has(entry.fileId)) continue;
        seen.add(entry.fileId);
        candidates.push(entry.fileId);
      }
    }
    if (!candidates.length) return historyImages;
    // Workspace visibility in one query: removed items and in_context=0
    // stay out of follow-up context. No thread_items row (pre-workspace
    // threads, backfilled rows default to 1) means visible.
    const placeholders = candidates.map(() => '?').join(',');
    const flags = await env.DB.prepare(
      `SELECT ref_id AS refId, in_context AS inContext, removed_at AS removedAt FROM thread_items WHERE thread_id = ? AND org_id = ? AND user_id = ? AND item_type = 'upload' AND ref_id IN (${placeholders})`
    )
      .bind(threadId, ctx.orgId, ctx.sub, ...candidates)
      .all<{ refId: string; inContext: number | null; removedAt: string | null }>();
    const hidden = new Set(
      flags.results
        .filter((flag) => flag.removedAt !== null || (flag.inContext ?? 1) === 0)
        .map((flag) => flag.refId)
    );
    for (const fileId of candidates) {
      if (hidden.has(fileId)) continue;
      const row = await env.DB.prepare(
        'SELECT id, name, mime, kind, size_bytes, storage_key, schema_json, expires_at, is_ephemeral FROM agent_uploads WHERE id = ? AND org_id IN (?, ?) AND user_id = ?'
      )
        .bind(fileId, ...uploadOwnerOrgIds(ctx), ctx.sub)
        .first<AgentUploadRef>();
      if (!row || isUploadExpired(row)) continue;
      if (row.size_bytes > ATTACHMENT_VISION_MAX_BYTES) continue;
      historyImages.push(toVerifiedAttachment(row));
      if (historyImages.length >= HISTORY_IMAGE_MAX) break;
    }
  } catch {
    // History images are best-effort context, never turn-blocking.
  }
  return historyImages;
}

export async function handleAgentStream(
  env: Env,
  ctx: Identity,
  request: Request
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  // Usage-based billing: block new turns once the org exhausted its
  // monthly token allowance (402 with upgrade hint; no partial work).
  const quotaBlock = await checkQuotaExceeded(env, billingOrgId(ctx), 'tokens');
  if (quotaBlock) return quotaBlock;

  const body = (await request.json()) as {
    threadId?: string;
    message?: string;
    messages?: { role: string; content: string }[];
    modelId?: string;
    dashboardId?: string;
    reasoningEffort?: string;
    locale?: string;
    keepMessageCount?: number;
    attachments?: { fileId?: string; kind?: string; sheet?: string }[];
    mentions?: { type?: string; id?: string; ref?: unknown }[];
  };
  if (!body.threadId || !body.message?.trim()) return failure('threadId and message are required.');
  // P2 thinking-strength picker: short string only; value validation
  // (tier allowlist + model catalog options) happens in
  // resolveRequestEffort once the model is resolved — unknown values
  // degrade to the env default, never to an error.
  if (
    body.reasoningEffort !== undefined &&
    (typeof body.reasoningEffort !== 'string' || body.reasoningEffort.length > 32)
  )
    return failure('reasoningEffort must be a short string.');
  if (body.locale !== undefined && (typeof body.locale !== 'string' || body.locale.length > 16))
    return failure('locale must be a short string.');
  // Plan 008: at most 10 attachments per turn; every fileId must be
  // uuid-shaped. Shape errors are 400s, raised before the thread lookup so
  // malformed requests fail fast without touching storage.
  if (body.attachments !== undefined && !Array.isArray(body.attachments))
    return failure('attachments must be an array.');
  if (Array.isArray(body.attachments) && body.attachments.length > 10)
    return failure('Too many attachments (max 10).');
  if (Array.isArray(body.attachments)) {
    for (const attachment of body.attachments) {
      if (
        !attachment ||
        typeof attachment !== 'object' ||
        typeof attachment.fileId !== 'string' ||
        !ATTACHMENT_ID_RE.test(attachment.fileId)
      ) {
        return failure('Each attachment needs a valid fileId.');
      }
    }
  }
  const thread = await env.DB.prepare(
    'SELECT id FROM agent_threads WHERE id = ? AND org_id = ? AND user_id = ?'
  )
    .bind(body.threadId, ctx.orgId, ctx.sub)
    .first();
  if (!thread) return failure('Thread not found.', 404);

  if (typeof body.keepMessageCount === 'number') {
    await truncateThreadToCount(env, body.threadId, body.keepMessageCount);
  }

  // Plan 008: verify EVERY attachment against the caller's own uploads.
  // Unknown ids and other users' ids both yield 404 (never 403 — no
  // existence leak); expired uploads yield 410; oversize images yield 413.
  // Sending a file counts as use: ephemeral rows slide to min(now+30d,
  // created+90d); saved rows never expire (guarded inside isUploadExpired).
  const verified: VerifiedAttachment[] = [];
  if (Array.isArray(body.attachments)) {
    for (const attachment of body.attachments) {
      const row = await env.DB.prepare(
        'SELECT id, name, mime, kind, size_bytes, storage_key, schema_json, expires_at, is_ephemeral, created_at FROM agent_uploads WHERE id = ? AND org_id IN (?, ?) AND user_id = ?'
      )
        .bind(attachment.fileId!, ...uploadOwnerOrgIds(ctx), ctx.sub)
        .first<AgentUploadRef & { created_at: string }>();
      if (!row) return failure('File not found.', 404);
      if (isUploadExpired(row)) {
        const expired = failure('File expired.', 410);
        expired.headers.set('X-File-Expired', '1');
        return expired;
      }
      if (row.kind === 'image' && row.size_bytes > ATTACHMENT_VISION_MAX_BYTES) {
        return failure('Image is too large for vision (max 10MB).', 413);
      }
      if ((row.is_ephemeral ?? 0) !== 0) {
        await env.DB.prepare(
          'UPDATE agent_uploads SET expires_at = ? WHERE id = ? AND is_ephemeral = 1'
        )
          .bind(slideEphemeralExpiry(row.created_at), row.id)
          .run();
      }
      // Plan 009: extra `sheet` keys are tolerated and passed through —
      // validation only enforces fileId shape (never strict-rejects).
      const sheet =
        typeof attachment.sheet === 'string' && attachment.sheet.trim()
          ? attachment.sheet.trim()
          : undefined;
      verified.push(toVerifiedAttachment(row, sheet));
    }
    // Session workspace: every sent attachment becomes a thread item
    // (user_upload; re-attach opts back in). No SSE emit here — the
    // response stream is not open yet; the console refetches the workspace
    // when the turn's messages land.
    for (const entry of verified) {
      await upsertThreadItem(env, ctx, body.threadId, {
        itemType: 'upload',
        refId: entry.fileId,
        addedVia: 'user_upload'
      });
    }
  }

  // P3 @ mentions: shape-validated here; permission-checked auto-pin
  // happens after the user message persists (pins anchor to it via
  // added_in_message_id, so an out-of-context @ works for this turn
  // only without flipping the persisted toggle). Failures are explicit
  // 4xx — never silently ignored. Missing field keeps old clients working.
  if (body.mentions !== undefined) {
    if (!Array.isArray(body.mentions)) return failure('mentions must be an array.', 400);
    if (body.mentions.length > 10) return failure('Too many mentions (max 10).', 400);
    for (const mention of body.mentions) {
      if (!mention || typeof mention !== 'object')
        return failure('Each mention needs type + id/ref.', 400);
    }
  }
  // Plan 008 follow-ups: re-include the thread's most recent images so a
  // follow-up question can reference them without re-uploading (ChatGPT
  // behavior) — gated on a bare follow-up inside loadHistoryImages.
  // P2: on-demand pixels (view_image + manifest) replace the auto-resend —
  // the re-injection now defaults OFF. AGENT_HISTORY_IMAGES_AUTO=1 restores
  // the old behavior for rollback.
  const historyImages = shouldAutoIncludeHistoryImages(env)
    ? await loadHistoryImages(env, ctx, body.threadId, verified)
    : [];

  const now = new Date().toISOString();
  const attachmentsJson = verified.length ? JSON.stringify(verified) : null;
  const userMessageId = crypto.randomUUID();
  try {
    await env.DB.prepare(
      'INSERT INTO agent_messages (id, thread_id, role, content, attachments_json, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
      .bind(userMessageId, body.threadId, 'user', body.message.trim(), attachmentsJson, now)
      .run();
  } catch {
    // Legacy databases predate the plan-008 column — keep the turn working
    // (the verified list still flows to this turn's model call in-memory).
    await env.DB.prepare(
      'INSERT INTO agent_messages (id, thread_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)'
    )
      .bind(userMessageId, body.threadId, 'user', body.message.trim(), now)
      .run();
  }
  // P3 @ auto-pin (after persist so pins anchor to this message id).
  const mentionRefs: string[] = [];
  if (Array.isArray(body.mentions) && body.mentions.length) {
    const { parsePinBody, pinSessionItem, PinError } = await import('./session-pins');
    for (const mention of body.mentions) {
      const m = mention as { type?: unknown; id?: unknown; ref?: unknown };
      let target;
      try {
        target = parsePinBody(
          m.type === 'db_table'
            ? { itemType: 'db_table', ref: m.ref }
            : { itemType: m.type, ref: m.id, fileId: typeof m.id === 'string' ? m.id : undefined }
        );
      } catch (error) {
        return failure(error instanceof Error ? error.message : 'Invalid mention.', 400);
      }
      try {
        const pinned = await pinSessionItem(
          env,
          ctx,
          body.threadId,
          target,
          'user_pin',
          userMessageId,
          true
        );
        mentionRefs.push(pinned.refId);
      } catch (error) {
        if (error instanceof PinError) return failure(error.message, error.status);
        return failure('Could not pin that mention.', 500);
      }
    }
  }
  // A user turn is activity too: bump updated_at now so the thread list's
  // recency order (and time grouping) reflects it even if the reply stream
  // fails before the assistant persist bumps it again.
  await env.DB.prepare('UPDATE agent_threads SET updated_at = ? WHERE id = ?')
    .bind(now, body.threadId)
    .run();
  // P2: prefer the server-rebuilt history (carries tool_digest blocks);
  // the client-sent messages stay as the fallback for fresh threads.
  let turnMessages = body.messages;
  try {
    const rebuilt = await loadThreadHistory(env, body.threadId);
    if (rebuilt.length) turnMessages = rebuilt;
  } catch {
    // History rebuild is best-effort — the in-memory turn still works.
  }
  return streamAgentReply(env, ctx, {
    threadId: body.threadId,
    message: body.message.trim(),
    messages: turnMessages,
    modelId: body.modelId,
    dashboardId: body.dashboardId,
    reasoningEffort: body.reasoningEffort,
    locale: body.locale,
    attachments: verified,
    historyAttachments: historyImages,
    mentionRefs
  });
}

export async function handleAgentSessionToolCalls(
  env: Env,
  ctx: Identity,
  id: string,
  request: Request,
  url: URL
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  const session = await env.DB.prepare(
    'SELECT id FROM agent_threads WHERE id = ? AND org_id = ? AND user_id = ?'
  )
    .bind(id, ctx.orgId, ctx.sub)
    .first();
  if (!session) return failure('Session not found.', 404);
  const rows = await env.DB.prepare(
    'SELECT id, session_id AS sessionId, tool_name AS name, input_params_json AS inputParamsJson, output_summary AS summary, linked_query_id AS queryId, linked_chart_id AS chartId, status, duration_ms AS durationMs, created_at AS createdAt FROM tool_calls WHERE session_id = ? AND org_id = ? ORDER BY created_at'
  )
    .bind(id, ctx.orgId)
    .all<{
      id: string;
      sessionId: string;
      name: string;
      inputParamsJson: string | null;
      summary: string | null;
      queryId: string | null;
      chartId: string | null;
      status: string;
      durationMs: number | null;
      createdAt: string;
    }>();
  // Batch 5 — the Trace panel reads `result` to render structured key-field
  // blocks for the five semantic-layer writer tools (define_model /
  // define_metric / render_query_metric / update_dashboard_filter). We already
  // persist the result as `output_summary` (JSON, capped at 1000 chars);
  // surface it as a parsed object so the panel can read `metric.id` etc.
  // without having to re-stringify a truncated string. When the summary is
  // not JSON (e.g. older rows from before the tool wrote JSON, or a
  // truncated row) we fall back to the raw string and let the panel ignore
  // the typed result.
  return json({
    success: true,
    data: rows.results.map((row) => {
      const args = parseToolArgs(row.inputParamsJson);
      const parsed = parseResultSummary(row.summary);
      // Pull the linked-entity ids into the top level so the Trace panel
      // can render jump links without re-parsing the result.
      const result = parsed.result;
      const linked =
        parsed.object && typeof parsed.object === 'object'
          ? (parsed.object as Record<string, unknown>)
          : null;
      const modelId =
        pickString(linked?.model && (linked.model as Record<string, unknown>).id) ?? null;
      const metricId =
        pickString(linked?.metric && (linked.metric as Record<string, unknown>).id) ?? null;
      const dashboardId = pickString(args?.dashboardId) ?? pickString(linked?.dashboardId) ?? null;
      const refreshedCount = pickNumber(linked?.refreshedCount);
      const skippedCount = Array.isArray(linked?.skipped)
        ? (linked!.skipped as unknown[]).length
        : null;
      return {
        ...row,
        status: row.status === 'success' ? 'complete' : row.status,
        args,
        result,
        modelId,
        metricId,
        dashboardId,
        refreshedCount,
        skippedCount
      };
    })
  });
}

function pickString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function pickNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function parseResultSummary(value: string | null): { result: unknown; object: unknown } {
  if (!value) return { result: undefined, object: undefined };
  // Try strict JSON first; if that fails the row is a legacy non-JSON summary
  // (e.g. a free-form error string), so surface it as the raw string.
  try {
    const parsed = JSON.parse(value) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { result: parsed, object: parsed };
    }
    return { result: value, object: undefined };
  } catch {
    return { result: value, object: undefined };
  }
}

export async function handleAgentSessionUsage(
  env: Env,
  ctx: Identity,
  id: string,
  request: Request,
  url: URL
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  const session = await env.DB.prepare(
    'SELECT id FROM agent_threads WHERE id = ? AND org_id = ? AND user_id = ?'
  )
    .bind(id, ctx.orgId, ctx.sub)
    .first();
  if (!session) return failure('Session not found.', 404);
  const usage = await env.DB.prepare(
    'SELECT COUNT(*) AS invocationCount, COALESCE(SUM(input_tokens), 0) AS inputTokens, COALESCE(SUM(output_tokens), 0) AS outputTokens, COALESCE(SUM(total_tokens), 0) AS totalTokens, SUM(cost_usd) AS costUsd FROM agent_model_invocations WHERE session_id = ? AND org_id = ?'
  )
    .bind(id, ctx.orgId)
    .first();
  return json({
    success: true,
    data: usage ?? {
      invocationCount: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      costUsd: null
    }
  });
}

function parseToolArgs(value: string | null): Record<string, unknown> | undefined {
  if (!value) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export async function handleQueryAsset(
  env: Env,
  ctx: Identity,
  id: string,
  request: Request
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  const query = await env.DB.prepare(
    'SELECT id, sql_text AS sqlText, params_json AS paramsJson, database_name AS databaseName, table_refs_json AS tableRefsJson, status, row_count AS rowCount, duration_ms AS durationMs, bytes_scanned AS bytesScanned, error_message AS errorMessage, result_schema_json AS resultSchemaJson, result_sample_json AS resultSampleJson, created_at AS createdAt, finished_at AS finishedAt FROM queries WHERE id = ? AND org_id = ? AND executed_by = ?'
  )
    .bind(id, ctx.orgId, ctx.sub)
    .first<Record<string, unknown>>();
  if (!query) return failure('Query not found.', 404);
  if (request.method === 'POST')
    return json({
      success: true,
      data: {
        sqlText: query.sqlText,
        databaseName: query.databaseName,
        params: parseToolArgs(typeof query.paramsJson === 'string' ? query.paramsJson : null)
      }
    });
  return json({ success: true, data: query });
}

/**
 * POST /api/queries/:id/run — re-execute a stored query asset against live
 * data (used by Dashboard DSL chart refresh). Owner-scoped (id + org +
 * executed_by), read-only governed SQL, audited as a new `dashboard_refresh`
 * query asset. Connection recovery: prefer the dataConnectionId stored in a
 * chart asset built on this query (render_chart persists it in
 * config_json); otherwise the project's default visible connection.
 * Returns row objects keyed by column name; the console maps them
 * positionally (first column → categories, rest → series in order).
 */
export async function handleQueryRerun(
  env: Env,
  ctx: Identity,
  id: string,
  request: Request
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  const stored = await env.DB.prepare(
    'SELECT id, sql_text AS sqlText, session_id AS sessionId FROM queries WHERE id = ? AND org_id = ? AND executed_by = ?'
  )
    .bind(id, ctx.orgId, ctx.sub)
    .first<{ id: string; sqlText: string; sessionId: string | null }>();
  if (!stored) return failure('Query not found.', 404);

  let connectionId: string | null = null;
  try {
    const chartRow = await env.DB.prepare(
      'SELECT config_json AS configJson FROM charts WHERE query_id = ? AND org_id = ? ORDER BY created_at DESC LIMIT 1'
    )
      .bind(id, ctx.orgId)
      .first<{ configJson: string }>();
    const config = chartRow ? parseToolArgs(chartRow.configJson) : undefined;
    if (config && typeof config.dataConnectionId === 'string' && config.dataConnectionId) {
      connectionId = config.dataConnectionId;
    }
  } catch {
    /* best-effort recovery; falls back to the default connection below */
  }

  const newQueryId = await createQueryAsset(env, ctx, {
    sql: stored.sqlText,
    source: 'dashboard_refresh',
    sessionId: stored.sessionId ?? undefined
  });
  const startedAt = Date.now();
  let conn;
  try {
    conn =
      connectionId !== null
        ? await getConnectionById(env, ctx, connectionId)
        : await getDefaultConnection(env, ctx);
  } catch (error) {
    await finishQueryAsset(env, newQueryId, null, startedAt, error);
    if (isDataSourceAccessDeniedError(error)) {
      return failure(
        error instanceof Error ? error.message : DATA_SOURCE_ACCESS_DENIED_MESSAGE,
        403
      );
    }
    throw error;
  }
  try {
    const result = await queryConnector(
      env,
      conn,
      governedReadOnlySql(
        stored.sqlText,
        500,
        'chainlake_dsl_refresh',
        30,
        1_073_741_824,
        conn.db_type
      )
    );
    const columns = Array.isArray(result.meta) ? result.meta.map((column) => column.name) : [];
    // The connector normalizes rows to objects keyed by column name — pass
    // them through (projected onto the known columns). The legacy branch
    // keeps positional mapping for array-shaped rows. Indexing an object
    // row by number used to null every cell, which turned every session
    // refresh into zeros (observed live as 61 null rows).
    const rows = Array.isArray(result.data)
      ? result.data.map((row) => {
          if (row !== null && typeof row === 'object' && !Array.isArray(row)) {
            const record = row as Record<string, unknown>;
            return Object.fromEntries(columns.map((name) => [name, record[name] ?? null]));
          }
          return Object.fromEntries(
            columns.map((name, index) => [name, (row as unknown[])[index] ?? null])
          );
        })
      : [];
    await finishQueryAsset(
      env,
      newQueryId,
      {
        data: rows as Record<string, unknown>[],
        meta: columns.map((name) => ({ name, type: 'String' })),
        rows: typeof result.rows === 'number' ? result.rows : rows.length
      },
      startedAt
    );
    return json({
      success: true,
      data: { queryId: newQueryId, columns, rows, rowCount: rows.length }
    });
  } catch (error) {
    await finishQueryAsset(env, newQueryId, null, startedAt, error);
    throw error;
  }
}

export async function handleChartAsset(
  env: Env,
  ctx: Identity,
  id: string,
  request: Request
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  const chart = await env.DB.prepare(
    'SELECT id, query_id AS queryId, chart_type AS chartType, config_json AS configJson, title, source, created_at AS createdAt, metric_refs_json AS metricRefsJson FROM charts WHERE id = ? AND org_id = ? AND created_by = ?'
  )
    .bind(id, ctx.orgId, ctx.sub)
    .first<{
      id: string;
      queryId: string | null;
      chartType: string;
      configJson: string;
      title: string;
      source: string;
      createdAt: string;
      metricRefsJson: string | null;
    }>();
  if (!chart) return failure('Chart not found.', 404);
  const config = parseToolArgs(chart.configJson) ?? {};
  if (request.method === 'GET') return json({ success: true, data: { ...chart, config } });
  const body = (await request.json()) as { dashboardId?: string; title?: string };
  const now = new Date().toISOString();
  let dashboardId = body.dashboardId;
  if (!dashboardId) {
    if (!body.title?.trim()) return failure('dashboardId or title is required.');
    dashboardId = crypto.randomUUID();
    await env.DB.prepare(
      'INSERT INTO dashboards (id, org_id, user_id, title, is_public, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
      .bind(dashboardId, ctx.orgId, ctx.sub, body.title.trim(), 0, now, now)
      .run();
  }
  const dashboard = await env.DB.prepare(
    'SELECT id FROM dashboards WHERE id = ? AND org_id = ? AND user_id = ?'
  )
    .bind(dashboardId, ctx.orgId, ctx.sub)
    .first();
  if (!dashboard) return failure('Dashboard not found.', 404);
  const position = await env.DB.prepare(
    'SELECT COUNT(*) AS count FROM dashboard_charts WHERE dashboard_id = ?'
  )
    .bind(dashboardId)
    .first<{ count: number }>();
  await env.DB.batch([
    env.DB.prepare(
      'INSERT OR IGNORE INTO dashboard_chart_assets (dashboard_id, chart_id, position, created_at) VALUES (?, ?, ?, ?)'
    ).bind(dashboardId, id, position?.count ?? 0, now),
    env.DB.prepare(
      'INSERT INTO dashboard_charts (id, dashboard_id, chart_id, title, chart_spec_json, position, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).bind(
      crypto.randomUUID(),
      dashboardId,
      id,
      chart.title,
      JSON.stringify(config),
      position?.count ?? 0,
      now
    ),
    env.DB.prepare('UPDATE dashboards SET updated_at = ? WHERE id = ?').bind(now, dashboardId)
  ]);
  return json({ success: true, data: { dashboardId, chartId: id } }, 201);
}

export async function agentModels(env: Env, ctx: Identity): Promise<Response> {
  return json({ success: true, data: await gatewayAgentModels(env, ctx) });
}
/**
 * AI is available when either the platform LiteLLM transport is configured
 * OR the active org/user has at least one usable BYOK model. Previously this
 * status only checked LITELLM_PROXY_URL, so org/personal providers appeared
 * in the picker but sendEnabled stayed false and the composer misleadingly
 * told users to select a model.
 */
export async function agentStatus(env: Env, ctx: Identity): Promise<Response> {
  const platformEnabled = Boolean(env.LITELLM_PROXY_URL);
  if (platformEnabled) {
    return json({ success: true, data: { enabled: true, provider: 'litellm' } });
  }
  try {
    const models = await gatewayAgentModels(env, ctx);
    const enabled = models.length > 0;
    return json({
      success: true,
      data: { enabled, provider: enabled ? 'tenant' : 'none' }
    });
  } catch {
    // Keep status probing fail-closed; the model endpoint will provide the
    // actionable diagnostic if catalog/provider resolution itself fails.
    return json({ success: true, data: { enabled: false, provider: 'none' } });
  }
}
