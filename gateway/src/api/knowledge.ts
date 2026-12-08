import { requireMfaComplianceForActiveOrg } from '../auth/mfa-enforcement';
import { failure, json } from '../lib/http';
import type { Env, Identity } from '../types';
import { uploadOwnerOrgIds } from './upload-scope';
import {
  bucketFor,
  buildTableSheets,
  cleanDescriptions,
  deleteUploadFile,
  ensureBinding,
  ensureUploadIndexed,
  NEVER_EXPIRES_AT,
  pagesFromSchemaJson,
  sanitizeFileName,
  sheetsFromSchemaJson,
  storeSingleUpload,
  tableSlugFor,
  type UploadSource
} from './agent-files';
import { startFileReindex, getDocumentPreview } from './documents';
import { bindKnowledgeFile, getKnowledgeBinding, unbindKnowledgeFile } from './knowledge-bindings';

/**
 * Knowledge endpoints (Phase 1): the agent_uploads registry as the single
 * file source of truth, viewed through a Knowledge lens.
 *
 * - No new tables: `agent_uploads` already registers every kind
 *   (document/table/image/audio), `documents`/`document_chunks` carry the
 *   text-index state. This module only aggregates.
 * - `/api/documents/*` stays as a deprecated alias (same handlers in
 *   documents.ts); new clients use `/api/knowledge/*`.
 * - Files are per-user (org_id + user_id), same rule as every uploads
 *   branch. The "Uploaded by" column therefore always reads as the caller
 *   until org sharing lands (Phase 2).
 */

export type KnowledgeKind = 'document' | 'table' | 'image' | 'audio' | 'other';
/** List-facing status: the documents sub-states collapse to `processing`. */
export type KnowledgeStatus = 'processing' | 'ready' | 'failed' | 'ephemeral';
export type UsageMode = 'search' | 'query';

export interface KnowledgeFileSummary {
  fileId: string;
  name: string;
  mime: string;
  kind: KnowledgeKind;
  sizeBytes: number;
  usageMode: UsageMode;
  status: KnowledgeStatus;
  /** documents sub-state (parsing/chunking/embedding/…) while processing. */
  stage: string | null;
  chunkCount: number;
  rowCount: number;
  pages: number | null;
  error: string | null;
  isEphemeral: boolean;
  source: UploadSource;
  updatedAt: string | null;
  /** Which index pass produced the chunks (tables/images report enhanced). */
  quality: 'basic' | 'enhanced';
  /** Image caption health (failed rows are ready with zero chunks). */
  captionStatus: 'ok' | 'failed';
  /** Busy backoff: do not reclaim before this time; strikes count congestion. */
  notBeforeAt: string | null;
  busyStrikes: number;
  /** Background docling-upgrade state (done/none for rows that never enhance). */
  enhanceStatus: 'none' | 'pending' | 'running' | 'done' | 'failed';
  /** Upload creation time — the stable default list order (retries and
      re-indexes only touch updatedAt, so created order never reshuffles). */
  createdAt: string;
  tags: string[];
  visibility: string;
  sha256: string | null;
  /** Volume organization (NULL = Volume root). Logical grouping only. */
  folderId: string | null;
  /** Free-text asset description (Overview tab, PATCH-editable). */
  description: string | null;
  /** Knowledge binding: true while the file is knowledge-enabled. */
  knowledgeBound: boolean;
  bindingUpdatedAt: string | null;
  /** Table sheets (name + Explorer table) for kind=table; drives the Files tree grouping. */
  sheets: Array<{ name: string; table: string | null }>;
}

export interface KnowledgeListSummary {
  total: number;
  processing: number;
  failed: number;
  storageBytes: number;
}

function toKnowledgeStatus(
  docStatus: string | null,
  kind: string,
  isEphemeral: boolean
): { status: KnowledgeStatus; stage: string | null } {
  if (!docStatus) {
    // No registry row: ephemeral composer files are conversation-only and
    // never indexed (report them as such instead of fake-processing);
    // tables parse at upload (ready), docs/images enqueue on upload
    // (processing until the worker lands).
    if (isEphemeral) return { status: 'ephemeral', stage: null };
    return kind === 'table' ? { status: 'ready', stage: null } : { status: 'processing', stage: 'pending' };
  }
  if (docStatus === 'ready') return { status: 'ready', stage: null };
  if (docStatus === 'failed') return { status: 'failed', stage: null };
  return { status: 'processing', stage: docStatus };
}

function toUsageMode(kind: string): UsageMode {
  return kind === 'table' ? 'query' : 'search';
}

const LIST_ORDER: Record<string, string> = {
  // LOWER() not COLLATE NOCASE: NOCASE is SQLite-only and 500s on Postgres.
  name: 'LOWER(u.name)',
  size: 'u.size_bytes',
  updated: 'COALESCE(d.updated_at, u.created_at)',
  // Stable default: newest uploads first, immune to retry/re-index bumps
  // (those only touch updated_at).
  created: 'u.created_at'
};

export async function handleKnowledge(env: Env, ctx: Identity, request: Request, url: URL): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  const parts = url.pathname.split('/').filter(Boolean);
  // /api/knowledge/files[/...]
  const rest = parts.slice(3);
  if (request.method === 'GET' && rest.length === 0) return listKnowledgeFiles(env, ctx, url);
  if (request.method === 'POST' && rest.length === 0) return uploadKnowledgeFiles(env, ctx, request);
  if (request.method === 'POST' && rest.length === 1 && rest[0] === 'batch') return batchKnowledgeFiles(env, ctx, request);
  if (request.method === 'POST' && rest.length === 1 && rest[0] === 'check') return checkKnowledgeUpload(env, ctx, request);
  if (request.method === 'GET' && rest.length === 2 && rest[0] === 'by-table') {
    return getKnowledgeFileByTable(env, ctx, decodeURIComponent(rest[1] ?? ''));
  }
  const id = rest[0];
  if (!id) return failure('Unsupported knowledge operation.', 405);
  if (request.method === 'GET' && rest.length === 1) return getKnowledgeFile(env, ctx, id);
  if (request.method === 'GET' && rest.length === 2 && rest[1] === 'content') return getKnowledgeFileContent(env, ctx, id);
  if (request.method === 'GET' && rest.length === 2 && rest[1] === 'usages') return getKnowledgeFileUsages(env, ctx, id);
  if (request.method === 'GET' && rest.length === 2 && rest[1] === 'preview') return getDocumentPreview(env, ctx, id);
  if (request.method === 'POST' && rest.length === 2 && rest[1] === 'reindex') return reindexKnowledgeFile(env, ctx, id);
  if (request.method === 'POST' && rest.length === 2 && rest[1] === 'bind') return bindKnowledgeFile(env, ctx, id);
  if (request.method === 'POST' && rest.length === 2 && rest[1] === 'unbind') return unbindKnowledgeFile(env, ctx, id);
  if (request.method === 'GET' && rest.length === 2 && rest[1] === 'binding') return getKnowledgeBinding(env, ctx, id);
  if (request.method === 'POST' && rest.length === 2 && rest[1] === 'save') return saveKnowledgeFile(env, ctx, id);
  if (request.method === 'PATCH' && rest.length === 1) return patchKnowledgeFile(env, ctx, id, request);
  if (request.method === 'DELETE' && rest.length === 1) {
    const deleted = await deleteUploadFile(env, ctx, id);
    if (!deleted.ok) return deleted.response;
    return json({ success: true });
  }
  return failure('Unsupported knowledge operation.', 405);
}

interface KnowledgeListRow {
  fileId: string;
  name: string;
  mime: string;
  kind: string;
  sizeBytes: number;
  createdAt: string;
  source: string | null;
  isEphemeral: number | null;
  schemaJson: string | null;
  tableSlug: string | null;
  sha256: string | null;
  tags: string | null;
  visibility: string | null;
  folderId: string | null;
  description: string | null;
  bindingStatus: string | null;
  bindingUpdatedAt: string | null;
  documentId: string | null;
  docStatus: string | null;
  chunkCount: number | null;
  docError: string | null;
  docMeta: string | null;
  parserVersion: string | null;
  docQuality: string | null;
  enhanceStatus: string | null;
  enhanceError: string | null;
  captionStatus: string | null;
  captionError: string | null;
  notBeforeAt: string | null;
  busyStrikes: number | null;
  indexedAt: string | null;
}

function parseTags(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((tag): tag is string => typeof tag === 'string').slice(0, 10);
  } catch {
    return [];
  }
}

function mapSummary(row: KnowledgeListRow): KnowledgeFileSummary {
  const { status, stage } = toKnowledgeStatus(row.docStatus, row.kind, (row.isEphemeral ?? 0) === 1);
  const sheets = sheetsFromSchemaJson(row.schemaJson);
  return {
    fileId: row.fileId,
    name: row.name,
    mime: row.mime,
    kind: (row.kind || 'other') as KnowledgeKind,
    sizeBytes: row.sizeBytes,
    usageMode: toUsageMode(row.kind),
    status,
    stage,
    chunkCount: row.chunkCount ?? 0,
    rowCount: sheets.reduce((sum, sheet) => sum + (sheet.rowCount || 0), 0),
    pages: pagesFromSchemaJson(row.schemaJson),
    error: row.docError,
    isEphemeral: (row.isEphemeral ?? 0) === 1,
    source: (
      row.source === 'knowledge_page' || row.source === 'agent_conversation' || row.source === 'web_ingest'
        ? row.source
        : 'api'
    ) as UploadSource,
    updatedAt: row.indexedAt ?? row.createdAt,
    quality: row.docQuality === 'basic' ? 'basic' : 'enhanced',
    captionStatus: row.captionStatus === 'failed' ? 'failed' : 'ok',
    notBeforeAt: row.notBeforeAt,
    busyStrikes: row.busyStrikes ?? 0,
    enhanceStatus:
      row.enhanceStatus === 'pending' ||
      row.enhanceStatus === 'running' ||
      row.enhanceStatus === 'failed' ||
      row.enhanceStatus === 'done' ||
      row.enhanceStatus === 'none'
        ? row.enhanceStatus
        : 'none',
    createdAt: row.createdAt,
    tags: parseTags(row.tags),
    visibility: row.visibility === 'organization' ? 'organization' : 'project',
    sha256: row.sha256,
    folderId: row.folderId ?? null,
    description: row.description ?? null,
    knowledgeBound: row.bindingStatus === 'active',
    bindingUpdatedAt: row.bindingUpdatedAt ?? null,
    sheets:
      row.kind === 'table'
        ? sheets.map((sheet) => ({
            name: sheet.name,
            table: sheetTableName(row.tableSlug, sheet, sheets.length === 1)
          }))
        : []
  };
}

/**
 * GET /api/knowledge/files?kind=&status=&q=&sort=&order=&limit=&offset=
 * (&includeEphemeral=1). Ephemeral composer files are hidden by default.
 * kind/status/q prefilter in SQL (cap 500 — per-user libraries are small);
 * status mapping + sort + pagination apply in JS.
 */
async function listKnowledgeFiles(env: Env, ctx: Identity, url: URL): Promise<Response> {
  const params = url.searchParams;
  const kind = params.get('kind');
  const status = params.get('status');
  const q = (params.get('q') ?? '').trim();
  const sort = LIST_ORDER[params.get('sort') ?? ''] ? (params.get('sort') as string) : 'created';
  const order = params.get('order') === 'asc' ? 1 : -1;
  const limit = Math.min(Math.max(Number.parseInt(params.get('limit') ?? '100', 10) || 100, 1), 200);
  const offset = Math.max(Number.parseInt(params.get('offset') ?? '0', 10) || 0, 0);
  const includeEphemeral = params.get('includeEphemeral') === '1';

  const now = new Date().toISOString();
  // Saved files never expire: the expiry cutoff only applies to ephemeral
  // uploads (old saved rows may still carry a finite expires_at).
  // Reconciled duplicates stay auditable by id, but the normal file
  // listing shows only the canonical asset per source revision.
  const orgs = uploadOwnerOrgIds(ctx);
  const conditions = ['u.org_id IN (?, ?)', 'u.user_id = ?', 'u.superseded_by IS NULL', '(u.expires_at > ? OR u.is_ephemeral = 0)'];
  const binds: unknown[] = [orgs[0], orgs[1], ctx.sub, now];
  if (!includeEphemeral) conditions.push('u.is_ephemeral = 0');
  if (kind === 'document' || kind === 'table' || kind === 'image') {
    conditions.push('u.kind = ?');
    binds.push(kind);
  }
  if (q) {
    conditions.push('u.name LIKE ?');
    binds.push(`%${q.replace(/[%_]/g, '')}%`);
  }
  // Volume folder scope: 'root' = Volume root (NULL), 'all'/absent = everywhere.
  const folderParam = params.get('folderId');
  if (folderParam !== null && folderParam !== 'all') {
    if (folderParam === 'root' || folderParam === '') {
      conditions.push('u.folder_id IS NULL');
    } else {
      conditions.push('u.folder_id = ?');
      binds.push(folderParam);
    }
  }
  // Knowledge binding scope: files currently knowledge-enabled or not.
  const boundParam = params.get('bound');
  if (boundParam === 'true') {
    conditions.push("kb.status = 'active'");
  } else if (boundParam === 'false') {
    conditions.push("(kb.status IS NULL OR kb.status <> 'active')");
  }
  const rows = await env.DB.prepare(
    `SELECT u.id AS fileId, u.name, u.mime, u.kind, u.size_bytes AS sizeBytes,
            u.created_at AS createdAt, u.source, u.is_ephemeral AS isEphemeral,
            u.schema_json AS schemaJson, u.table_slug AS tableSlug,
            u.sha256, u.tags, u.visibility, u.folder_id AS folderId, u.description,
            kb.status AS bindingStatus, kb.updated_at AS bindingUpdatedAt,
            d.id AS documentId, d.status AS docStatus, d.chunk_count AS chunkCount,
            d.error AS docError, d.doc_meta AS docMeta, d.parser_version AS parserVersion,
            d.quality AS docQuality, d.enhance_status AS enhanceStatus,
            d.enhance_error AS enhanceError, d.caption_status AS captionStatus,
            d.caption_error AS captionError, d.not_before_at AS notBeforeAt,
            d.busy_strikes AS busyStrikes, d.updated_at AS indexedAt
       FROM agent_uploads u
       LEFT JOIN documents d ON d.file_id = u.id AND d.org_id = u.org_id
       LEFT JOIN knowledge_bindings kb ON kb.file_id = u.id AND kb.org_id = u.org_id
      WHERE ${conditions.join(' AND ')}
      ORDER BY ${LIST_ORDER[sort]}
      LIMIT 500`
  )
    .bind(...binds)
    .all<KnowledgeListRow>();

  const mapped = rows.results.map(mapSummary);
  const summary: KnowledgeListSummary = {
    total: mapped.length,
    processing: mapped.filter((f) => f.status === 'processing').length,
    failed: mapped.filter((f) => f.status === 'failed').length,
    storageBytes: mapped.reduce((sum, f) => sum + (Number.isFinite(f.sizeBytes) ? f.sizeBytes : 0), 0)
  };
  const filtered =
    status === 'processing' || status === 'ready' || status === 'failed'
      ? mapped.filter((f) => f.status === status)
      : mapped;
  const orderKey =
    sort === 'name'
      ? (f: KnowledgeFileSummary) => f.name.toLowerCase()
      : sort === 'size'
        ? (f: KnowledgeFileSummary) => f.sizeBytes
        : sort === 'created'
          ? (f: KnowledgeFileSummary) => f.createdAt
          : (f: KnowledgeFileSummary) => f.updatedAt ?? '';
  const sorted = [...filtered].sort((a, b) => {
    const ka = orderKey(a);
    const kb = orderKey(b);
    if (ka < kb) return -1 * order;
    if (ka > kb) return 1 * order;
    return 0;
  });
  return json({
    success: true,
    data: { files: sorted.slice(offset, offset + limit), summary, total: filtered.length }
  });
}

async function loadKnowledgeRow(
  env: Env,
  ctx: Identity,
  fileId: string
): Promise<{ row: KnowledgeListRow } | Response> {
  const row = await env.DB.prepare(
    `SELECT u.id AS fileId, u.name, u.mime, u.kind, u.size_bytes AS sizeBytes,
            u.created_at AS createdAt, u.source, u.is_ephemeral AS isEphemeral,
            u.schema_json AS schemaJson, u.table_slug AS tableSlug,
            u.sha256, u.tags, u.visibility, u.folder_id AS folderId, u.description,
            kb.status AS bindingStatus, kb.updated_at AS bindingUpdatedAt,
            d.id AS documentId, d.status AS docStatus, d.chunk_count AS chunkCount,
            d.error AS docError, d.doc_meta AS docMeta, d.parser_version AS parserVersion,
            d.quality AS docQuality, d.enhance_status AS enhanceStatus,
            d.enhance_error AS enhanceError, d.caption_status AS captionStatus,
            d.caption_error AS captionError, d.not_before_at AS notBeforeAt,
            d.busy_strikes AS busyStrikes, d.updated_at AS indexedAt
       FROM agent_uploads u
       LEFT JOIN documents d ON d.file_id = u.id AND d.org_id = u.org_id
       LEFT JOIN knowledge_bindings kb ON kb.file_id = u.id AND kb.org_id = u.org_id
      WHERE u.id = ? AND u.org_id IN (?, ?) AND u.user_id = ?`
  )
    .bind(fileId, ...uploadOwnerOrgIds(ctx), ctx.sub)
    .first<KnowledgeListRow>();
  if (!row) return failure('File not found.', 404);
  return { row };
}

/** Explorer-facing table name for a sheet (mirrors uploads-query). */
function sheetTableName(
  tableSlug: string | null,
  sheet: { name: string; derivedKey: string | null },
  single: boolean
): string | null {
  if (!tableSlug) return null;
  if (single) return tableSlug;
  let segment = '';
  if (sheet.derivedKey) {
    const base = sheet.derivedKey.split('/').pop() ?? '';
    segment = base.endsWith('.parquet') ? base.slice(0, -'.parquet'.length) : base;
  }
  if (!segment) {
    segment = sheet.name.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'sheet';
  }
  return `${tableSlug}__${segment}`;
}

/** GET /api/knowledge/files/by-table/:table — resolve an Explorer uploads table name to its file (drawer deep-link). */
async function getKnowledgeFileByTable(env: Env, ctx: Identity, table: string): Promise<Response> {
  if (!table) return failure('Table name is required.', 400);
  const rows = await env.DB.prepare(
    `SELECT id, table_slug, schema_json FROM agent_uploads
      WHERE org_id IN (?, ?) AND user_id = ? AND kind = ? AND (expires_at > ? OR is_ephemeral = 0) AND table_slug IS NOT NULL
      ORDER BY created_at DESC LIMIT 200`
  )
    .bind(...uploadOwnerOrgIds(ctx), ctx.sub, 'table', new Date().toISOString())
    .all<{ id: string; table_slug: string; schema_json: string | null }>();
  const wanted = table.toLowerCase();
  for (const row of rows.results) {
    const sheets = sheetsFromSchemaJson(row.schema_json);
    const single = sheets.length <= 1;
    const names = single && sheets.length === 1
      ? [row.table_slug]
      : sheets.map((sheet) => sheetTableName(row.table_slug, sheet, false));
    if (names.some((name) => name?.toLowerCase() === wanted)) {
      return json({ success: true, data: { fileId: row.id } });
    }
  }
  return failure('No Knowledge file owns that table.', 404);
}

/** GET /api/knowledge/files/:id — full metadata for the drawer. */
async function getKnowledgeFile(env: Env, ctx: Identity, fileId: string): Promise<Response> {
  const loaded = await loadKnowledgeRow(env, ctx, fileId);
  if (loaded instanceof Response) return loaded;
  const summary = mapSummary(loaded.row);
  const sheets = sheetsFromSchemaJson(loaded.row.schemaJson);
  let docMeta: Record<string, string> | null = null;
  if (loaded.row.docMeta) {
    try {
      const parsed: unknown = JSON.parse(loaded.row.docMeta);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const record: Record<string, string> = {};
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof value === 'string' && value) record[key] = value;
        }
        if (Object.keys(record).length > 0) docMeta = record;
      }
    } catch {
      docMeta = null;
    }
  }
  return json({
    success: true,
    data: {
      ...summary,
      documentId: loaded.row.documentId,
      parserVersion: loaded.row.parserVersion,
      docMeta,
      sheets: sheets.map((sheet) => ({
        name: sheet.name,
        columns: sheet.columns,
        rowCount: sheet.rowCount,
        previewRows: sheet.previewRows,
        derivedKey: sheet.derivedKey,
        table: sheetTableName(loaded.row.tableSlug, sheet, sheets.length === 1)
      })),
      sheetsTruncated: sheets.length > 0 && loaded.row.schemaJson?.includes('"sheetsTruncated":true')
    }
  });
}

/** GET /api/knowledge/files/:id/content — chunks (docs/images) or sheets (tables). */
async function getKnowledgeFileContent(env: Env, ctx: Identity, fileId: string): Promise<Response> {
  const loaded = await loadKnowledgeRow(env, ctx, fileId);
  if (loaded instanceof Response) return loaded;
  const { row } = loaded;
  if (row.kind === 'table') {
    const sheets = sheetsFromSchemaJson(row.schemaJson);
    return json({
      success: true,
      data: {
        kind: 'table',
        sheets: sheets.map((sheet) => ({
          name: sheet.name,
          columns: sheet.columns,
          rowCount: sheet.rowCount,
          previewRows: sheet.previewRows,
          table: sheetTableName(row.tableSlug, sheet, sheets.length === 1)
        }))
      }
    });
  }
  if (!row.documentId) {
    return json({
      success: true,
      data: {
        kind: row.kind,
        state: 'pending',
        quality: 'basic',
        enhanceStatus: 'none',
        captionStatus: 'ok',
        captionError: null,
        notBeforeAt: null,
        busyStrikes: 0,
        chunks: []
      }
    });
  }
  const chunks = await env.DB.prepare(
    `SELECT chunk_index AS seq, page_start AS page, content,
            CAST(LENGTH(content) / 4 AS INTEGER) AS tokens
       FROM document_chunks WHERE document_id = ? ORDER BY chunk_index LIMIT 200`
  )
    .bind(row.documentId)
    .all<{ seq: number; page: number | null; content: string; tokens: number }>();
  return json({
    success: true,
    data: {
      kind: row.kind,
      state: row.docStatus ?? 'pending',
      quality: row.docQuality === 'basic' ? 'basic' : 'enhanced',
      enhanceStatus: row.enhanceStatus ?? 'none',
      captionStatus: row.captionStatus === 'failed' ? 'failed' : 'ok',
      captionError: row.captionError ?? null,
      notBeforeAt: row.notBeforeAt,
      busyStrikes: row.busyStrikes ?? 0,
      chunks: chunks.results.map((chunk) => ({
        seq: chunk.seq,
        page: chunk.page,
        tokens: chunk.tokens ?? 0,
        text: chunk.content
      }))
    }
  });
}

/**
 * GET /api/knowledge/files/:id/usages — read-only Activity from the
 * tool_calls audit (no write chain): recent agent tool hits referencing this
 * file (search_knowledge / read_upload_document / query_file by fileId,
 * run_select_query over uploads by table slug), newest session first.
 */
async function getKnowledgeFileUsages(env: Env, ctx: Identity, fileId: string): Promise<Response> {
  const loaded = await loadKnowledgeRow(env, ctx, fileId);
  if (loaded instanceof Response) return loaded;
  const matchIds = [fileId];
  if (loaded.row.documentId) matchIds.push(loaded.row.documentId);
  let slug: string | null = null;
  if (loaded.row.kind === 'table') {
    slug = tableSlugFor(loaded.row.name);
    if (slug) matchIds.push(slug);
  }
  const likeClauses = matchIds.map(() => 't.input_params_json LIKE ?').join(' OR ');
  let rows: Array<{ threadId: string; threadTitle: string | null; toolName: string; usedAt: string; calls: number }>;
  try {
    const result = await env.DB.prepare(
      `SELECT t.session_id AS threadId, th.title AS threadTitle,
              t.tool_name AS toolName, MAX(t.created_at) AS usedAt, COUNT(*) AS calls
         FROM tool_calls t
         LEFT JOIN agent_threads th ON th.id = t.session_id
        WHERE t.org_id = ?
          AND t.tool_name IN ('search_knowledge', 'read_upload_document', 'query_file', 'run_select_query')
          AND (${likeClauses})
        GROUP BY t.session_id, th.title, t.tool_name
        ORDER BY usedAt DESC LIMIT 20`
    )
      .bind(ctx.orgId, ...matchIds.map((id) => `%${id}%`))
      .all<{ threadId: string; threadTitle: string | null; toolName: string; usedAt: string; calls: number }>();
    rows = result.results;
  } catch {
    rows = [];
  }
  return json({
    success: true,
    data: {
      usages: rows.map((row) => ({
        threadId: row.threadId,
        threadTitle: row.threadTitle || 'Untitled conversation',
        toolName: row.toolName,
        usedAt: row.usedAt,
        calls: row.calls
      }))
    }
  });
}

/** POST /api/knowledge/files/:id/reindex — docs/images via the text pipeline, tables via sheet re-parse. */
async function reindexKnowledgeFile(env: Env, ctx: Identity, fileId: string): Promise<Response> {
  const loaded = await loadKnowledgeRow(env, ctx, fileId);
  if (loaded instanceof Response) return loaded;
  const { row } = loaded;
  if (row.kind === 'table') {
    const upload = await env.DB.prepare(
      'SELECT storage_key, table_slug FROM agent_uploads WHERE id = ? AND org_id IN (?, ?) AND user_id = ?'
    )
      .bind(fileId, ...uploadOwnerOrgIds(ctx), ctx.sub)
      .first<{ storage_key: string; table_slug: string | null }>();
    if (!upload) return failure('File not found.', 404);
    const built = await buildTableSheets(
      env,
      bucketFor(env),
      upload.storage_key,
      row.mime,
      row.name,
      `derived/${ctx.orgId}/${upload.table_slug ?? tableSlugFor(row.name)}`
    );
    if (!built.schemaJson) return failure('Table re-parse failed.', 502);
    await env.DB.prepare('UPDATE agent_uploads SET schema_json = ? WHERE id = ?')
      .bind(built.schemaJson, fileId)
      .run();
    return json({
      success: true,
      data: { fileId, status: 'ready', sheets: built.sheets, sheetsTruncated: built.sheetsTruncated }
    });
  }
  const started = await startFileReindex(env, ctx, fileId);
  if (!started.ok) return started.response;
  await ensureBinding(env, ctx.orgId, fileId, ctx.sub);
  return json({ success: true, data: started.data }, 202);
}

/**
 * POST /api/knowledge/files/check {name, sizeBytes, sha256} — dedup probe
 * before an upload. `identical` (same bytes, any name) and `same-name`
 * (same name, different bytes) each resolve to the newest live row.
 */
async function checkKnowledgeUpload(env: Env, ctx: Identity, request: Request): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return failure('Expected JSON body.', 400);
  }
  const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
  const name = typeof record?.name === 'string' ? record.name.trim() : '';
  const sha256 = typeof record?.sha256 === 'string' ? record.sha256.trim().toLowerCase() : '';
  if (!name || !/^[0-9a-f]{64}$/.test(sha256)) {
    return failure('Expected {name, sha256} with a hex SHA-256.', 400);
  }
  const now = new Date().toISOString();
  const identical = await env.DB.prepare(
    'SELECT id, name FROM agent_uploads WHERE org_id IN (?, ?) AND user_id = ? AND sha256 = ? AND (expires_at > ? OR is_ephemeral = 0) ORDER BY created_at DESC LIMIT 1'
  )
    .bind(...uploadOwnerOrgIds(ctx), ctx.sub, sha256, now)
    .first<{ id: string; name: string }>();
  if (identical) {
    return json({ success: true, data: { match: 'identical', file: { fileId: identical.id, name: identical.name } } });
  }
  const sameName = await env.DB.prepare(
    'SELECT id, name FROM agent_uploads WHERE org_id IN (?, ?) AND user_id = ? AND name = ? AND (expires_at > ? OR is_ephemeral = 0) ORDER BY created_at DESC LIMIT 1'
  )
    .bind(...uploadOwnerOrgIds(ctx), ctx.sub, name, now)
    .first<{ id: string; name: string }>();
  if (sameName) {
    return json({ success: true, data: { match: 'same-name', file: { fileId: sameName.id, name: sameName.name } } });
  }
  return json({ success: true, data: { match: 'none' } });
}

/**
 * PATCH /api/knowledge/files/:id {name?, tags?, visibility?, columns?, description?} —
 * management metadata. Rename changes only the display name: `table_slug`
 * (the stable Explorer/DuckDB identity) is deliberately untouched, so
 * dashboards and saved queries keep resolving. Column descriptions merge
 * into the sheet entry and surface to the Agent via the uploads catalog.
 */
async function patchKnowledgeFile(env: Env, ctx: Identity, fileId: string, request: Request): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return failure('Expected JSON body.', 400);
  }
  const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
  if (!record) return failure('Expected JSON body.', 400);

  const row = await env.DB.prepare(
    'SELECT kind, schema_json FROM agent_uploads WHERE id = ? AND org_id = ? AND user_id = ?'
  )
    .bind(fileId, ctx.orgId, ctx.sub)
    .first<{ kind: string; schema_json: string | null }>();
  if (!row) return failure('File not found.', 404);

  const updates: string[] = [];
  const binds: unknown[] = [];
  if (record.name !== undefined) {
    const name = sanitizeFileName(typeof record.name === 'string' ? record.name : '');
    if (!name || name.length > 255) return failure('Name must be 1–255 characters.', 400);
    updates.push('name = ?');
    binds.push(name);
  }
  if (record.tags !== undefined) {
    if (!Array.isArray(record.tags)) return failure('Tags must be an array of strings.', 400);
    const tags = (record.tags as unknown[])
      .filter((tag): tag is string => typeof tag === 'string')
      .map((tag) => tag.trim())
      .filter((tag) => tag.length > 0)
      .slice(0, 10)
      .map((tag) => tag.slice(0, 32));
    updates.push('tags = ?');
    binds.push(JSON.stringify(tags));
  }
  if (record.visibility !== undefined) {
    if (record.visibility !== 'project' && record.visibility !== 'organization') {
      return failure("Visibility must be 'project' or 'organization'.", 400);
    }
    updates.push('visibility = ?');
    binds.push(record.visibility);
  }
  if (record.description !== undefined) {
    if (record.description !== null && typeof record.description !== 'string') {
      return failure('Description must be a string or null.', 400);
    }
    const description = typeof record.description === 'string' ? record.description.trim().slice(0, 2000) : null;
    updates.push('description = ?');
    binds.push(description || null);
  }
  if (record.columns !== undefined) {
    const columns = record.columns && typeof record.columns === 'object' ? (record.columns as Record<string, unknown>) : null;
    const sheetName = typeof columns?.sheet === 'string' ? columns.sheet : '';
    const descriptions = cleanDescriptions((columns as { descriptions?: unknown } | null)?.descriptions);
    if (!sheetName || Object.keys(descriptions).length === 0) {
      return failure('Columns needs {sheet, descriptions}.', 400);
    }
    let schema: Record<string, unknown>;
    try {
      schema = (JSON.parse(row.schema_json ?? 'null') ?? {}) as Record<string, unknown>;
    } catch {
      schema = {};
    }
    const sheets = Array.isArray((schema as { sheets?: unknown }).sheets)
      ? ((schema as { sheets: Record<string, unknown>[] }).sheets)
      : [];
    const sheet = sheets.find((entry) => entry?.name === sheetName);
    if (!sheet) return failure('Sheet not found on this file.', 404);
    sheet.descriptions = { ...((sheet.descriptions as Record<string, string> | undefined) ?? {}), ...descriptions };
    schema.sheets = sheets;
    updates.push('schema_json = ?');
    binds.push(JSON.stringify(schema));
  }
  if (updates.length === 0) return failure('Nothing to update.', 400);
  await env.DB.prepare(`UPDATE agent_uploads SET ${updates.join(', ')} WHERE id = ?`)
    .bind(...binds, fileId)
    .run();
  const loaded = await loadKnowledgeRow(env, ctx, fileId);
  if (loaded instanceof Response) return loaded;
  return json({ success: true, data: mapSummary(loaded.row) });
}

/** POST /api/knowledge/files/:id/save — promote an ephemeral composer file into Knowledge. */
async function saveKnowledgeFile(env: Env, ctx: Identity, fileId: string): Promise<Response> {
  const upload = await env.DB.prepare(
    'SELECT id, kind, name, mime FROM agent_uploads WHERE id = ? AND org_id = ? AND user_id = ?'
  )
    .bind(fileId, ctx.orgId, ctx.sub)
    .first<{ id: string; kind: string; name: string; mime: string }>();
  if (!upload) return failure('File not found.', 404);
  // Saved files never expire: flip the flag and park the expiry at a
  // far-future sentinel so every expires_at-based filter keeps working.
  await env.DB.prepare('UPDATE agent_uploads SET is_ephemeral = 0, expires_at = ? WHERE id = ?')
    .bind(NEVER_EXPIRES_AT, fileId)
    .run();
  // Saved files enter the RAG index exactly once (idempotent —
  // ensureUploadIndexed skips ready rows and in-flight runs; tables and
  // audio never index, only the flag flips). P3: scanned docs (digest
  // needs_ocr) index with docling OCR on.
  let ocr = false;
  try {
    const digestRow = await env.DB.prepare('SELECT digest_json AS digestJson FROM agent_uploads WHERE id = ?')
      .bind(fileId)
      .first<{ digestJson: string | null }>();
    if (digestRow?.digestJson) {
      const digest = JSON.parse(digestRow.digestJson) as { needsOcr?: unknown };
      ocr = digest.needsOcr === true;
    }
  } catch {
    ocr = false;
  }
  const indexStatus = await ensureUploadIndexed(env, ctx, {
    id: upload.id,
    kind: upload.kind,
    name: upload.name,
    mime: upload.mime
  }, { ocr });
  if (upload.kind === 'document' || upload.kind === 'image') {
    await ensureBinding(env, ctx.orgId, fileId, ctx.sub);
  }
  return json({ success: true, data: { fileId, isEphemeral: false, indexStatus } });
}

/**
 * POST /api/knowledge/files — multi-file upload (multipart `files[]`, single
 * `file` also accepted). Non-ephemeral, source=knowledge_page, auto-index
 * like every upload. Per-file results — validation failures ride inline so
 * one bad file never fails the batch.
 */
async function uploadKnowledgeFiles(env: Env, ctx: Identity, request: Request): Promise<Response> {
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return failure('Expected multipart form with files.', 400);
  }
  const raws = [...form.getAll('files'), form.get('file')].filter(
    (raw): raw is File => !!raw && typeof (raw as File).arrayBuffer === 'function'
  );
  if (raws.length === 0) return failure('No files provided.', 400);
  if (raws.length > 20) return failure('At most 20 files per upload.', 400);
  // Dedup decisions from the check endpoint (single-file flows): replace an
  // existing row, or force a separate row.
  const replaceField = form.get('replaceFileId');
  const replaceFileId = typeof replaceField === 'string' && replaceField ? replaceField : undefined;
  const forceNew = form.get('forceNew') === '1';
  // Volume uploads pass autoIndex=0: the file is stored unbound and no
  // indexing is enqueued (the user binds explicitly later). Default '1'
  // preserves the historical knowledge-page behavior.
  const autoIndex = form.get('autoIndex') !== '0';
  const files: Array<Record<string, unknown>> = [];
  for (const file of raws) {
    const stored = await storeSingleUpload(env, ctx, file, {
      source: 'knowledge_page',
      ephemeral: false,
      ...(replaceFileId ? { replaceFileId } : {}),
      ...(forceNew ? { forceNew: true } : {}),
      ...(autoIndex ? {} : { autoIndex: false })
    });
    if (stored.ok) {
      if (stored.data.kind === 'document' || stored.data.kind === 'image') {
        if (autoIndex) {
          await ensureBinding(env, ctx.orgId, stored.data.id, ctx.sub);
        }
      }
      files.push({ ok: true, ...stored.data });
    } else {
      let message = 'Upload failed.';
      try {
        const payload = (await stored.response.json()) as { error?: { message?: unknown } };
        if (typeof payload?.error?.message === 'string' && payload.error.message) message = payload.error.message;
      } catch {
        // Keep the generic message.
      }
      files.push({ ok: false, name: (file as File).name || 'file', error: message });
    }
  }
  return json({ success: true, data: { files } }, 201);
}

/** POST /api/knowledge/files/batch {action: delete|reindex, ids[]} */
async function batchKnowledgeFiles(env: Env, ctx: Identity, request: Request): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return failure('Expected JSON body.', 400);
  }
  const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
  const action = record?.action;
  const ids = Array.isArray(record?.ids)
    ? (record?.ids as unknown[]).filter((id): id is string => typeof id === 'string' && id.length > 0).slice(0, 50)
    : [];
  if ((action !== 'delete' && action !== 'reindex') || ids.length === 0) {
    return failure('Expected {action: delete|reindex, ids: string[]}.', 400);
  }
  const results: Array<Record<string, unknown>> = [];
  for (const id of ids) {
    try {
      if (action === 'delete') {
        const deleted = await deleteUploadFile(env, ctx, id);
        results.push(
          deleted.ok ? { id, ok: true } : { id, ok: false, error: await responseMessage(deleted.response) }
        );
      } else {
        const res = await reindexKnowledgeFile(env, ctx, id);
        const payload = (await res.json()) as { success?: boolean; error?: { message?: unknown }; data?: unknown };
        results.push(
          res.ok && payload.success
            ? { id, ok: true, data: payload.data }
            : { id, ok: false, error: typeof payload?.error?.message === 'string' ? payload.error.message : 'Re-index failed.' }
        );
      }
    } catch (error) {
      results.push({ id, ok: false, error: error instanceof Error ? error.message : 'Operation failed.' });
    }
  }
  return json({ success: true, data: { action, results } });
}

async function responseMessage(response: Response): Promise<string> {
  try {
    const payload = (await response.json()) as { error?: { message?: unknown } };
    if (typeof payload?.error?.message === 'string' && payload.error.message) return payload.error.message;
  } catch {
    // Fall through to the generic message.
  }
  return 'Operation failed.';
}
