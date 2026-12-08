import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { requireMfaComplianceForActiveOrg } from '../auth/mfa-enforcement';
import { DEFAULT_CONNECTOR_URL, headersFn } from '../connectors/connector';
import { failure, json } from '../lib/http';
import type { Env, Identity } from '../types';
import { uploadOwnerOrgIds } from './upload-scope';
import { bucketFor, captionMdKey, doclingResultKey, isUploadExpired, parsedJsonKey as parsedJsonKeyFor, parsedMdKey as parsedMdKeyFor, previewPdfKey, s3For } from './agent-files';
import { EMBED_BATCH_SIZE, IMAGE_CAPTION_MODEL, ImageCaptionError, captionImage, embedConcurrency, embedTexts, formatVectorParam, mapLimit } from '../lib/embeddings';

/**
 * Knowledge-base documents (P0): registry + manual indexing over persisted
 * uploads. Spreadsheets stay on the queryable-tables path; PDFs/Word/HTML
 * land here:
 *
 *   agent_uploads row (kind=document, original bytes in MinIO)
 *     -> POST :id/index -> connector /files/parse (includeJson)
 *     -> parsed.json + parsed.md under derived/<org>/<slug>/
 *     -> heading-aware chunks in document_chunks (embedding NULL until P1)
 *     -> documents row status=ready
 *
 * Visibility mirrors agent_uploads itself: org + owning user only, no
 * resource_permissions rows (personal files, same rule as the attachment
 * verifier). P1 adds the embedding cron + `search_knowledge` tool on top.
 */

export type DocumentStatus = 'pending' | 'parsing' | 'chunking' | 'embedding' | 'ready' | 'failed';

/** Which index pass produced the searchable chunks. */
export type DocumentQuality = 'basic' | 'enhanced';
/** Background docling-upgrade state, independent of the main status machine. */
export type EnhanceStatus = 'none' | 'pending' | 'running' | 'done' | 'failed';

const PARSED_MD_PREVIEW_CAP = 100_000;
const CHUNK_MAX_CHARS = 2000;

export interface DocumentSummary {
  id: string | null;
  fileId: string;
  title: string;
  mime: string;
  sizeBytes: number;
  status: DocumentStatus;
  chunkCount: number;
  parserVersion: string | null;
  updatedAt: string | null;
  /** Which index pass produced the chunks (basic = fast extract). */
  quality: DocumentQuality;
  /** Background docling-upgrade state (none for rows that never enhance). */
  enhanceStatus: EnhanceStatus;
  /** Image caption health (ok, or failed with captionError set). */
  captionStatus: 'ok' | 'failed';
  captionError: string | null;
  /** Busy backoff: do not reclaim before this time; strikes count congestion. */
  notBeforeAt: string | null;
  busyStrikes: number;
}

function isDocumentStatus(value: unknown): value is DocumentStatus {
  return value === 'pending' || value === 'parsing' || value === 'chunking' || value === 'embedding' || value === 'ready' || value === 'failed';
}

function isEnhanceStatus(value: unknown): value is EnhanceStatus {
  return (
    value === 'none' || value === 'pending' || value === 'running' || value === 'done' || value === 'failed'
  );
}

export async function handleDocuments(env: Env, ctx: Identity, request: Request, url: URL): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  const parts = url.pathname.split('/').filter(Boolean);
  const id = parts[2];
  if (request.method === 'GET' && !id) return listDocuments(env, ctx);
  if (request.method === 'GET' && id && !parts[3]) return getDocumentDetail(env, ctx, id);
  if (request.method === 'GET' && id && parts[3] === 'preview' && !parts[4]) {
    return getDocumentPreview(env, ctx, id);
  }
  if (request.method === 'POST' && id && parts[3] === 'index' && !parts[4]) {
    return indexDocument(env, ctx, id);
  }
  return failure('Unsupported documents operation.', 405);
}

/**
 * MIMEs browsers render natively (PDF viewer / HTML / plain text) — preview
 * serves the original bytes, no conversion. Office MIMEs convert via the
 * connector's LibreOffice path; anything else has no preview.
 */
const PREVIEW_NATIVE_MIMES = new Set([
  'application/pdf',
  'text/html',
  'text/plain',
  'text/markdown',
  'text/csv'
]);

const PREVIEW_CONVERT_MIMES = new Set([
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation'
]);

/** Browser-previewable without conversion: native doc MIMEs + any image (original bytes serve inline). */
function isPreviewableMime(mime: string | null | undefined): boolean {
  const normalized = (mime || '').split(';')[0].trim().toLowerCase();
  return PREVIEW_NATIVE_MIMES.has(normalized) || normalized.startsWith('image/');
}

interface UploadRow {
  id: string;
  name: string;
  mime: string;
  kind: string;
  size_bytes: number;
  storage_key: string;
  expires_at: string;
  is_ephemeral: number;
}

async function loadOwnUpload(
  env: Env,
  ctx: Identity,
  fileId: string
): Promise<UploadRow | Response> {
  const orgs = uploadOwnerOrgIds(ctx);
  const row = await env.DB.prepare(
    'SELECT id, name, mime, kind, size_bytes, storage_key, expires_at, is_ephemeral FROM agent_uploads WHERE id = ? AND org_id IN (?, ?) AND user_id = ?'
  )
    .bind(fileId, orgs[0], orgs[1], ctx.sub)
    .first<UploadRow>();
  if (!row) return failure('File not found.', 404);
  if (row.is_ephemeral !== 1 && isUploadExpired(row.expires_at)) return failure('File expired.', 410);
  return row;
}

/** List the caller's document uploads with their index status (unindexed files included). */
async function listDocuments(env: Env, ctx: Identity): Promise<Response> {
  const rows = await env.DB.prepare(
    `SELECT u.id AS fileId, u.name AS title, u.mime AS mime, u.size_bytes AS sizeBytes,
            u.created_at AS uploadedAt, d.id AS id, d.status AS status,
            d.chunk_count AS chunkCount, d.parser_version AS parserVersion,
            d.quality AS quality, d.enhance_status AS enhanceStatus,
            d.caption_status AS captionStatus, d.caption_error AS captionError,
            d.not_before_at AS notBeforeAt, d.busy_strikes AS busyStrikes,
            d.updated_at AS updatedAt
       FROM agent_uploads u
       LEFT JOIN documents d ON d.file_id = u.id AND d.org_id = u.org_id
      WHERE u.org_id IN (?, ?) AND u.user_id = ? AND u.kind = ?
      ORDER BY u.created_at DESC LIMIT 100`
  )
    .bind(...uploadOwnerOrgIds(ctx), ctx.sub, 'document')
    .all<{
      fileId: string;
      title: string;
      mime: string;
      sizeBytes: number;
      uploadedAt: string;
      id: string | null;
      status: string | null;
      chunkCount: number | null;
      parserVersion: string | null;
      quality: string | null;
      enhanceStatus: string | null;
      captionStatus: string | null;
      captionError: string | null;
      notBeforeAt: string | null;
      busyStrikes: number | null;
      updatedAt: string | null;
    }>();
  const data: DocumentSummary[] = rows.results.map((row) => ({
    id: row.id,
    fileId: row.fileId,
    title: row.title,
    mime: row.mime,
    sizeBytes: row.sizeBytes,
    status: isDocumentStatus(row.status) ? row.status : 'pending',
    chunkCount: row.chunkCount ?? 0,
    parserVersion: row.parserVersion,
    quality: row.quality === 'basic' ? 'basic' : 'enhanced',
    enhanceStatus: isEnhanceStatus(row.enhanceStatus) ? row.enhanceStatus : 'none',
    captionStatus: row.captionStatus === 'failed' ? 'failed' : 'ok',
    captionError: row.captionError,
    notBeforeAt: row.notBeforeAt,
    busyStrikes: row.busyStrikes ?? 0,
    updatedAt: row.updatedAt
  }));
  return json({ success: true, data });
}

/** Compact agent-facing document row (no internal index bookkeeping). */
export interface KnowledgeDocumentEntry {
  fileId: string;
  name: string;
  mime: string;
  kind: 'document' | 'image';
  sizeBytes: number;
  /** Index lifecycle: pending/parsing/chunking/embedding/ready/failed. */
  status: string;
  chunkCount: number;
  uploadedAt: string;
}

/**
 * Agent-tool backing for `list_knowledge_documents`: the caller's uploaded
 * documents + images (any org scope they own — workspace or personal),
 * newest first, including not-yet-indexed rows so mid-conversation uploads
 * are enumerable immediately. Caller-owned only (`user_id` constrained).
 */
export async function listKnowledgeDocuments(
  env: Env,
  ctx: Identity,
  input: { limit?: number; kind?: 'document' | 'image' } = {}
): Promise<{ documents: KnowledgeDocumentEntry[] }> {
  const limit = Math.min(Math.max(Math.floor(input.limit ?? 20), 1), 50);
  const kinds =
    input.kind === 'document' ? ['document'] : input.kind === 'image' ? ['image'] : ['document', 'image'];
  const rows = await env.DB.prepare(
    `SELECT u.id AS fileId, u.name AS name, u.mime AS mime, u.kind AS kind,
            u.size_bytes AS sizeBytes, d.status AS status,
            d.chunk_count AS chunkCount, u.created_at AS uploadedAt
       FROM agent_uploads u
       LEFT JOIN documents d ON d.file_id = u.id AND d.org_id = u.org_id
      WHERE u.org_id IN (?, ?) AND u.user_id = ? AND u.kind IN (${kinds.map(() => '?').join(', ')})
        AND u.is_ephemeral = 0
      ORDER BY u.created_at DESC LIMIT ?`
  )
    .bind(...uploadOwnerOrgIds(ctx), ctx.sub, ...kinds, limit)
    .all<{
      fileId: string;
      name: string;
      mime: string;
      kind: string;
      sizeBytes: number;
      status: string | null;
      chunkCount: number | null;
      uploadedAt: string;
    }>();
  return {
    documents: rows.results.map((row) => ({
      fileId: row.fileId,
      name: row.name,
      mime: row.mime,
      kind: row.kind === 'image' ? ('image' as const) : ('document' as const),
      sizeBytes: row.sizeBytes,
      status: row.status ?? 'pending',
      chunkCount: row.chunkCount ?? 0,
      uploadedAt: row.uploadedAt
    }))
  };
}

async function readMinioText(
  env: Env,
  bucket: string,
  key: string,
  cap: number
): Promise<{ text: string; truncated: boolean }> {
  const output = await s3For(env).send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  const body = output?.Body;
  if (!body) throw new Error('Parsed artifact unavailable.');
  const bytes =
    body instanceof ReadableStream
      ? new Uint8Array(await new Response(body).arrayBuffer())
      : await (async () => {
          const chunks: Uint8Array[] = [];
          for await (const chunk of body as unknown as AsyncIterable<Uint8Array | string>) {
            chunks.push(typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk);
          }
          const total = chunks.reduce((size, chunk) => size + chunk.length, 0);
          const merged = new Uint8Array(total);
          let offset = 0;
          for (const chunk of chunks) {
            merged.set(chunk, offset);
            offset += chunk.length;
          }
          return merged;
        })();
  const text = new TextDecoder().decode(bytes);
  return text.length > cap
    ? { text: text.slice(0, cap), truncated: true }
    : { text, truncated: false };
}

/** Raw MinIO bytes (image captioning reads originals, not parsed text). */
async function readMinioBytes(env: Env, bucket: string, key: string): Promise<Uint8Array> {
  const output = await s3For(env).send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  const body = (output as { Body?: unknown })?.Body;
  if (!body) throw new Error('Object bytes unavailable.');
  if (body instanceof ReadableStream) {
    return new Uint8Array(await new Response(body).arrayBuffer());
  }
  if (body instanceof Uint8Array) return body;
  const chunks: Uint8Array[] = [];
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array | string>) {
    chunks.push(typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk);
  }
  const total = chunks.reduce((size, chunk) => size + chunk.length, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

async function getDocumentDetail(env: Env, ctx: Identity, id: string): Promise<Response> {
  // Detail accepts either the registry id or the upload file id (the console
  // previews unindexed files that have no registry row yet — those 404 with
  // a null-markdown body instead of failing the lookup).
  const byId = await env.DB.prepare(
    `SELECT d.id, d.title, d.mime, d.status, d.chunk_count AS chunkCount,
            d.parser_version AS parserVersion, d.parsed_md_uri AS parsedMdUri,
            d.preview_uri AS previewUri, d.quality AS quality,
            d.enhance_status AS enhanceStatus, d.enhance_error AS enhanceError,
            d.caption_status AS captionStatus, d.caption_error AS captionError,
            d.not_before_at AS notBeforeAt, d.busy_strikes AS busyStrikes,
            d.error, d.doc_meta AS docMeta, d.updated_at AS updatedAt, u.size_bytes AS sizeBytes, u.id AS fileId
       FROM documents d
       JOIN agent_uploads u ON u.id = d.file_id AND u.org_id = d.org_id
      WHERE d.id = ? AND d.org_id IN (?, ?) AND d.user_id = ?`
  )
    .bind(id, ...uploadOwnerOrgIds(ctx), ctx.sub)
    .first<{
      id: string;
      title: string;
      mime: string;
      status: string;
      chunkCount: number;
      parserVersion: string | null;
      parsedMdUri: string | null;
      previewUri: string | null;
      quality: string | null;
      enhanceStatus: string | null;
      enhanceError: string | null;
      captionStatus: string | null;
      captionError: string | null;
      notBeforeAt: string | null;
      busyStrikes: number;
      error: string | null;
      docMeta: string | null;
      updatedAt: string;
      sizeBytes: number;
      fileId: string;
    }>();
  const doc =
    byId ??
    (await env.DB.prepare(
      `SELECT d.id, d.title, d.mime, d.status, d.chunk_count AS chunkCount,
              d.parser_version AS parserVersion, d.parsed_md_uri AS parsedMdUri,
              d.preview_uri AS previewUri, d.quality AS quality,
              d.enhance_status AS enhanceStatus, d.enhance_error AS enhanceError,
              d.caption_status AS captionStatus, d.caption_error AS captionError,
              d.not_before_at AS notBeforeAt, d.busy_strikes AS busyStrikes,
              d.error, d.doc_meta AS docMeta, d.updated_at AS updatedAt, u.size_bytes AS sizeBytes, u.id AS fileId
         FROM documents d
         JOIN agent_uploads u ON u.id = d.file_id AND u.org_id = d.org_id
        WHERE d.file_id = ? AND d.org_id IN (?, ?) AND d.user_id = ?`
    )
      .bind(id, ...uploadOwnerOrgIds(ctx), ctx.sub)
      .first<{
        id: string;
        title: string;
        mime: string;
        status: string;
        chunkCount: number;
        parserVersion: string | null;
        parsedMdUri: string | null;
        previewUri: string | null;
        quality: string | null;
        enhanceStatus: string | null;
        enhanceError: string | null;
        captionStatus: string | null;
        captionError: string | null;
        notBeforeAt: string | null;
        busyStrikes: number;
        error: string | null;
        docMeta: string | null;
        updatedAt: string;
        sizeBytes: number;
        fileId: string;
      }>());
  if (!doc) {
    // No registry row yet (never indexed): return the upload itself as a
    // pending shell so preview can offer indexing instead of 404ing. Covers
    // documents and images (image rows appear once captioning enqueues);
    // tables stay queryable-only and 404 here.
    const upload = await env.DB.prepare(
      'SELECT id, name, mime, size_bytes FROM agent_uploads WHERE (id = ? OR id = ?) AND org_id IN (?, ?) AND user_id = ? AND (kind = ? OR kind = ?)'
    )
      .bind(id, id, ...uploadOwnerOrgIds(ctx), ctx.sub, 'document', 'image')
      .first<{ id: string; name: string; mime: string; size_bytes: number }>();
    if (!upload) return failure('Document not found.', 404);
    return json({
      success: true,
      data: {
        id: null,
        fileId: upload.id,
        title: upload.name,
        mime: upload.mime,
        sizeBytes: upload.size_bytes,
        status: 'pending',
        chunkCount: 0,
        parserVersion: null,
        quality: 'basic',
        enhanceStatus: 'none',
        enhanceError: null,
        captionStatus: 'ok',
        captionError: null,
        notBeforeAt: null,
        busyStrikes: 0,
        error: null,
        updatedAt: null,
        markdown: null,
        markdownTruncated: false,
        previewMime: isPreviewableMime(upload.mime) ? upload.mime : null
      }
    });
  }
  let markdown: string | null = null;
  let markdownTruncated = false;
  if (doc.parsedMdUri) {
    try {
      const key = doc.parsedMdUri.replace(/^s3:\/\/[^/]+\//, '');
      const read = await readMinioText(env, bucketFor(env), key, PARSED_MD_PREVIEW_CAP);
      markdown = read.text;
      markdownTruncated = read.truncated;
    } catch {
      markdown = null;
    }
  }
  const preview = previewUriFor(doc.previewUri, doc.mime);
  let docMeta: Record<string, string> | null = null;
  if (doc.docMeta) {
    try {
      const parsed: unknown = JSON.parse(doc.docMeta);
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
      id: doc.id,
      fileId: doc.fileId,
      title: doc.title,
      mime: doc.mime,
      sizeBytes: doc.sizeBytes,
      status: isDocumentStatus(doc.status) ? doc.status : 'pending',
      chunkCount: doc.chunkCount,
      parserVersion: doc.parserVersion,
      quality: doc.quality === 'basic' ? 'basic' : 'enhanced',
      enhanceStatus: isEnhanceStatus(doc.enhanceStatus) ? doc.enhanceStatus : 'none',
      enhanceError: doc.enhanceError,
      captionStatus: doc.captionStatus === 'failed' ? 'failed' : 'ok',
      captionError: doc.captionError,
      notBeforeAt: doc.notBeforeAt,
      busyStrikes: doc.busyStrikes,
      error: doc.error,
      docMeta,
      updatedAt: doc.updatedAt,
      markdown,
      markdownTruncated,
      previewMime: previewUriFor(doc.previewUri, doc.mime).mime
    }
  });
}

/**
 * Preview addressing. Converted Office docs serve their derived preview.pdf;
 * browser-native MIMEs (PDF/HTML/text) serve the original bytes — so an
 * unindexed PDF already previews. Anything else has no preview.
 */
function previewUriFor(
  previewUri: string | null,
  mime: string
): { key: string | null; mime: string | null } {
  if (previewUri) {
    const key = previewUri.replace(/^s3:\/\/[^/]+\//, '');
    if (!key) return { key: null, mime: null };
    return {
      key,
      mime: previewUri.endsWith('/preview.pdf') ? 'application/pdf' : mime
    };
  }
  return { key: null, mime: null };
}

/** GET /api/documents/:id/preview — stream preview bytes inline (human eyes, not parsing). Exported for the Knowledge preview endpoint. */
export async function getDocumentPreview(env: Env, ctx: Identity, id: string): Promise<Response> {
  const doc = await env.DB.prepare(
    `SELECT d.preview_uri AS previewUri, d.mime AS mime, u.storage_key AS storageKey, u.mime AS uploadMime
       FROM documents d
       JOIN agent_uploads u ON u.id = d.file_id AND u.org_id = d.org_id
      WHERE (d.id = ? OR d.file_id = ?) AND d.org_id IN (?, ?) AND d.user_id = ?`
  )
    .bind(id, id, ...uploadOwnerOrgIds(ctx), ctx.sub)
    .first<{ previewUri: string | null; mime: string; storageKey: string; uploadMime: string }>();
  let key: string | null = null;
  let mime: string | null = null;
  if (doc) {
    const preview = previewUriFor(doc.previewUri, doc.mime);
    key = preview.key;
    mime = preview.mime;
    if (!key && isPreviewableMime(doc.uploadMime)) {
      key = doc.storageKey;
      mime = doc.uploadMime;
    }
  } else {
    // Unindexed upload: previewable MIMEs (docs + images) serve straight
    // from the original — so a just-uploaded image previews before its
    // caption finishes.
    const upload = await env.DB.prepare(
      'SELECT storage_key, mime FROM agent_uploads WHERE id = ? AND org_id IN (?, ?) AND user_id = ? AND (kind = ? OR kind = ?)'
    )
      .bind(id, ...uploadOwnerOrgIds(ctx), ctx.sub, 'document', 'image')
      .first<{ storage_key: string; mime: string }>();
    if (upload && isPreviewableMime(upload.mime)) {
      key = upload.storage_key;
      mime = upload.mime;
    }
  }
  if (!key || !mime) return failure('No preview available for this file.', 404);
  let output: unknown;
  try {
    output = await s3For(env).send(new GetObjectCommand({ Bucket: bucketFor(env), Key: key }));
  } catch {
    return failure('File storage unavailable.', 502);
  }
  const body = (output as { Body?: unknown })?.Body;
  const bytes =
    body instanceof ReadableStream
      ? new Uint8Array(await new Response(body).arrayBuffer())
      : body instanceof Uint8Array
        ? body
        : null;
  if (!bytes) return failure('File content unavailable.', 502);
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  return new Response(new Blob([buffer]), {
    status: 200,
    headers: {
      'Content-Type': mime,
      'Content-Disposition': 'inline; filename="preview.pdf"',
      'Cache-Control': 'no-store'
    }
  });
}

export interface MarkdownChunk {
  headingPath: string;
  content: string;
}

/**
 * Strip docling Markdown noise before chunking/embedding (exported for
 * tests + the read fast path). Removes `<!-- image -->`-style HTML
 * comments, unescapes HTML entities (`&amp;` etc. — docling escapes `&`
 * inside tables), and collapses 3+ blank lines. Applied to machine
 * artifacts only (chunks, agent reads); the stored parsed.md preview keeps
 * the raw text for human eyes.
 */
export function cleanMarkdownText(markdown: string): string {
  return markdown
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_match, digits) => {
      const code = Number(digits);
      if (!Number.isInteger(code) || code < 1 || code > 0x10ffff) return _match;
      try {
        return String.fromCodePoint(code);
      } catch {
        return _match;
      }
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_match, hex) => {
      const code = parseInt(hex, 16);
      if (!Number.isInteger(code) || code < 1 || code > 0x10ffff) return _match;
      try {
        return String.fromCodePoint(code);
      } catch {
        return _match;
      }
    })
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^\n+/, '');
}

/**
 * Split docling Markdown into heading-aware chunks (exported for tests).
 * A `#{1,4}` heading opens a new chunk and extends the heading path;
 * fenced code blocks and pipe tables are never split mid-block (an
 * oversized table splits by row, header row repeated); plain text fills to
 * CHUNK_MAX_CHARS. Page numbers are unavailable from Markdown alone (P1
 * re-chunks from parsed.json with pages).
 */
export function chunkMarkdown(markdown: string, maxChars = CHUNK_MAX_CHARS): MarkdownChunk[] {
  const lines = cleanMarkdownText(markdown).split('\n');
  const chunks: MarkdownChunk[] = [];
  const headings: string[] = [];
  let current: string[] = [];
  let currentLen = 0;
  let inFence = false;

  const flush = () => {
    const content = current.join('\n').trim();
    if (content) chunks.push({ headingPath: headings.join(' > '), content });
    current = [];
    currentLen = 0;
  };

  const pushBlock = (block: string[]) => {
    const text = block.join('\n');
    if (text.length > maxChars) {
      if (currentLen > 0) flush();
      splitOversizedBlock(block);
      return;
    }
    if (currentLen + text.length + 1 > maxChars) flush();
    if (current.length > 0) {
      current.push('');
      currentLen += 1;
    }
    current.push(...block);
    currentLen += text.length;
  };

  const splitOversizedBlock = (block: string[]) => {
    // Giant table: split by row, repeating a leading pipe-header row on each
    // piece so chunks stay self-describing.
    const header = block.length > 1 && block[0]!.trimStart().startsWith('|') && /^\|[\s:-]+\|/.test(block[1] ?? '')
      ? [block[0]!, block[1]!]
      : [];
    const rest = header.length > 0 ? block.slice(2) : block;
    let piece: string[] = [...header];
    let pieceLen = header.join('\n').length;
    const emitPiece = () => {
      if (piece.join('\n').trim()) chunks.push({ headingPath: headings.join(' > '), content: piece.join('\n').trim() });
      piece = [...header];
      pieceLen = header.join('\n').length;
    };
    for (const line of rest) {
      if (pieceLen + line.length + 1 > maxChars && piece.length > header.length) emitPiece();
      piece.push(line);
      pieceLen += line.length + 1;
    }
    emitPiece();
  };

  let block: string[] = [];
  let blockIsTable = false;
  const flushBlock = () => {
    if (block.length > 0) pushBlock(block);
    block = [];
    blockIsTable = false;
  };

  for (const line of lines) {
    if (line.trimStart().startsWith('```')) {
      if (!inFence && block.length > 0) flushBlock();
      inFence = !inFence;
      block.push(line);
      if (!inFence) flushBlock();
      continue;
    }
    if (inFence) {
      block.push(line);
      continue;
    }
    const heading = /^(#{1,4})\s+(.*\S)\s*$/.exec(line);
    if (heading) {
      flushBlock();
      flush();
      const level = heading[1]!.length;
      headings.splice(level - 1, headings.length, heading[2]!);
      continue;
    }
    const isTableRow = line.trimStart().startsWith('|');
    if (isTableRow !== blockIsTable && block.length > 0) flushBlock();
    blockIsTable = isTableRow;
    block.push(line);
  }
  flushBlock();
  flush();
  return chunks;
}

interface ConnectorDocParse {
  text: string;
  engine: string;
  docling_json?: string | null;
  docMeta?: Record<string, string> | null;
  pageCount?: number | null;
  charCount?: number | null;
  likelyScanned?: boolean;
  likelyGarbled?: boolean;
}

export interface ParseViaConnectorOptions {
  /** Connector engine: "auto" (docling-first), "fast" (legacy only),
   *  or "docling" (force docling, error when unavailable). */
  engine?: 'auto' | 'fast' | 'docling';
  /** Override for the 20-minute docling budget (fast path passes ~2 min). */
  timeoutMs?: number;
  /** Skip docling_json in the response (fast path never produces it). */
  includeJson?: boolean;
  /** S3 key for docling result persistence (derived/<org>/<slug>/docling-result.json). */
  resultKey?: string | null;
  /** P3: force docling with OCR on (scanned PDFs). Default off. */
  ocr?: boolean;
  /** Source content SHA256 for cache validation (optional). */
  contentSha256?: string | null;
}

async function parseDocumentViaConnector(
  env: Env,
  bucket: string,
  storageKey: string,
  mime: string,
  name: string,
  opts: ParseViaConnectorOptions = {}
): Promise<ConnectorDocParse> {
  const baseUrl = env.CONNECTOR_ORIGIN || DEFAULT_CONNECTOR_URL;
  const engine = opts.engine ?? 'auto';
  const response = await fetch(`${baseUrl}/files/parse`, {
    method: 'POST',
    headers: headersFn(env),
    body: JSON.stringify({
      bucket,
      key: storageKey,
      mime,
      includeJson: opts.includeJson ?? true,
      engine,
      ...(opts.ocr ? { ocr: true } : {}),
      ...(opts.resultKey ? { resultKey: opts.resultKey } : {}),
      ...(opts.contentSha256 ? { contentSha256: opts.contentSha256 } : {})
    }),
    // Docling CPU inference on large PDFs legitimately takes many
    // minutes (PARSE_TIMEOUT_MINUTES below). This only runs on detached
    // (index/sweep) paths — never behind a browser request — and the
    // sweeper's activeDeadline (30 min) is the outer bound. The fast
    // path passes its own short budget instead.
    signal: AbortSignal.timeout(opts.timeoutMs ?? PARSE_TIMEOUT_MINUTES * 60 * 1000)
  });
  if (!response.ok) {
    const detail = await response
      .json()
      .then((payload) => {
        const parsed = payload as { detail?: unknown };
        return typeof parsed?.detail === 'string' ? parsed.detail.slice(0, 500) : '';
      })
      .catch(() => '');
    const error = new Error(
      `Connector /files/parse failed (${response.status}${detail ? `: ${detail}` : ''}).`
    );
    // Machine-readable busy signal for the retry-budget logic below:
    // 503 + the gate's overload marker (or a Retry-After hint) means
    // "congested, back off" rather than "failed". Carried as a property
    // (not message sniffing) so future rewordings don't break routing.
    if (
      response.status === 503 &&
      (/docling overloaded/i.test(detail) || response.headers.get('retry-after') !== null)
    ) {
      const retryAfter = Number(response.headers.get('retry-after'));
      (error as Error & { doclingBusy?: boolean; busyRetryAfterSec?: number }).doclingBusy = true;
      if (Number.isFinite(retryAfter) && retryAfter > 0) {
        (error as Error & { doclingBusy?: boolean; busyRetryAfterSec?: number }).busyRetryAfterSec =
          Math.min(retryAfter, 600);
      }
    }
    throw error;
  }
  const payload = (await response.json()) as {
    text?: unknown;
    engine?: unknown;
    docling_json?: unknown;
    doc_meta?: unknown;
    page_count?: unknown;
    char_count?: unknown;
    likely_scanned?: unknown;
    likely_garbled?: unknown;
  };
  // Fast path may legitimately return empty text (blank/scanned PDF) —
  // callers decide the fallback (docling for indexing, explicit message
  // for conversation reads). Legacy/auto callers keep the fail-fast
  // contract: empty text means the parse produced nothing usable.
  const emptyText = typeof payload?.text !== 'string' || !payload.text;
  if (emptyText && engine !== 'fast') {
    throw new Error('Connector /files/parse returned no text.');
  }
  let docMeta: Record<string, string> | null = null;
  if (payload?.doc_meta && typeof payload.doc_meta === 'object' && !Array.isArray(payload.doc_meta)) {
    const record: Record<string, string> = {};
    for (const [key, value] of Object.entries(payload.doc_meta as Record<string, unknown>)) {
      if (typeof value === 'string' && value.trim()) record[key.slice(0, 64)] = value.trim().slice(0, 500);
    }
    if (Object.keys(record).length > 0) docMeta = record;
  }
  return {
    text: emptyText ? '' : (payload.text as string),
    likelyGarbled: payload?.likely_garbled === true,
    engine: typeof payload?.engine === 'string' && payload.engine ? payload.engine : 'unknown',
    docling_json: typeof payload?.docling_json === 'string' ? payload.docling_json : null,
    docMeta,
    pageCount: typeof payload?.page_count === 'number' ? payload.page_count : null,
    charCount: typeof payload?.char_count === 'number' ? payload.char_count : null,
    likelyScanned: payload?.likely_scanned === true
  };
}

/**
 * Best-effort human preview for an indexed document. Browser-native MIMEs
 * point at the original bytes (no conversion); Office MIMEs convert via the
 * connector's LibreOffice path into derived/<org>/<slug>/preview.pdf.
 * Failures resolve to null — preview must never fail indexing.
 */
async function buildPreviewUri(
  env: Env,
  orgId: string,
  upload: { name: string; mime: string; storage_key: string }
): Promise<string | null> {
  const bucket = bucketFor(env);
  const normalized = (upload.mime || '').split(';')[0].trim().toLowerCase();
  if (PREVIEW_NATIVE_MIMES.has(normalized)) {
    return `s3://${bucket}/${upload.storage_key}`;
  }
  if (!PREVIEW_CONVERT_MIMES.has(normalized)) return null;
  try {
    const baseUrl = env.CONNECTOR_ORIGIN || DEFAULT_CONNECTOR_URL;
    const response = await fetch(`${baseUrl}/files/preview`, {
      method: 'POST',
      headers: headersFn(env),
      body: JSON.stringify({ bucket, key: upload.storage_key, mime: upload.mime }),
      // Same reasoning as the parse call above: LibreOffice on large decks
      // takes minutes; detached path only.
      signal: AbortSignal.timeout(600000)
    });
    if (!response.ok) return null;
    const payload = (await response.json()) as { preview_base64?: unknown };
    if (typeof payload?.preview_base64 !== 'string' || !payload.preview_base64) return null;
    const bytes = Uint8Array.from(atob(payload.preview_base64), (ch) => ch.charCodeAt(0));
    const key = previewPdfKey(orgId, upload.name);
    await s3For(env).send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: bytes,
        ContentType: 'application/pdf'
      })
    );
    return `s3://${bucket}/${key}`;
  } catch {
    return null;
  }
}

/**
 * POST /api/documents/:fileId/index — enqueue a (re-)index, return fast.
 *
 * Parsing runs minutes behind this call (docling CPU inference), far past
 * what console->gateway edge proxies tolerate synchronously (CF answers
 * 504 without CORS headers, which browsers misreport as a CORS failure).
 * So this handler only flips the row to `parsing` and returns 202; the
 * heavy `processDocumentIndex` continues detached (K8s serves prod traffic,
 * where a floating promise survives the response) and the console polls
 * the detail endpoint. The P1 cron will call the same core for backfills.
 * A `parsing`/`chunking`/`embedding` row untouched for 10+ minutes is treated as an
 * orphaned worker and may be restarted; a fresh one returns 202 without
 * duplicating work.
 */
const STALE_INDEX_MS = 10 * 60 * 1000;

/**
 * Single-parse docling budget. Large multi-hundred-page PDFs need well past
 * 10 minutes of CPU inference — each abort burns a full attempt, so size it
 * for the biggest files we accept rather than the median. Must stay under
 * the sweeper's 30-min activeDeadline (a parse longer than that gets
 * reclaimed mid-flight and retried pointlessly).
 */
const PARSE_TIMEOUT_MINUTES = 20;

/** Budget for the Stage-1 fast extract (legacy extractors answer in seconds). */
const FAST_PARSE_TIMEOUT_MS = 120_000;

/**
 * Retry budget for transient indexing failures (timeouts, 5xx, network).
 * A retry leaves the row in `parsing` with `attempts + 1` so the 5-min
 * sweeper reclaims it; exhaustion (or a permanent error) lands it in
 * `failed` with the last error visible. Caps connector CPU burn from a
 * document docling can never finish (e.g. a huge scanned PDF).
 */
const MAX_INDEX_ATTEMPTS = 3;

/**
 * Docling-busy budget. A 503 "overloaded" is congestion, not failure, so
 * it must not consume `attempts`/`enhance_attempts`. `busy_strikes`
 * counts consecutive busy hits across both state machines; past the cap
 * (≈2-10 min linear backoff each, multi-hour total) the row fails
 * terminally instead of retrying forever.
 */
const MAX_BUSY_STRIKES = 36;
const BUSY_BACKOFF_BASE_MIN = 2;
const BUSY_BACKOFF_CAP_MIN = 10;

/** Linear backoff with a cap, in milliseconds. */
export function busyBackoffMs(strikes: number): number {
  return Math.min(BUSY_BACKOFF_BASE_MIN * Math.max(strikes, 1), BUSY_BACKOFF_CAP_MIN) * 60_000;
}

/**
 * True when a connector failure is docling congestion (HTTP 503 with the
 * gate's overload marker or a Retry-After hint), not a real failure.
 * Preferred signal is the `doclingBusy` flag stamped by
 * parseDocumentViaConnector; the message match is a backstop for errors
 * that crossed layers which drop the property.
 */
export function isDoclingBusyError(error: unknown): boolean {
  if (
    error !== null &&
    typeof error === 'object' &&
    (error as { doclingBusy?: unknown }).doclingBusy === true
  ) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /docling overloaded/i.test(message);
}

/** Next-attempt time for a busy row: linear backoff capped at 10 minutes. */
function busyNotBeforeIso(strikes: number): string {
  return new Date(Date.now() + busyBackoffMs(strikes)).toISOString();
}

function isRetryableIndexError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  if (/not configured|rejected \(401\)|rejected \(403\)|lacks Workers AI permission|not available for this Cloudflare account/i.test(message)) return false;
  return (
    /timed out|timeout|abort|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|fetch failed|load failed|unavailable|overloaded/i.test(
      message
    ) ||
    /Connector \/files\/parse failed \((5\d\d|429)\)/.test(message) ||
    /(Embedding|Image captioning) (failed \((5\d\d|429)\)|provider unavailable)/.test(message) ||
    /^Artifact store failed/.test(message)
  );
}

/**
 * Failure exit shared by the document and image indexing cores.
 * Returns true when the row was left in `parsing` for a capped sweeper
 * retry (transient fault, attempts left), false when terminally `failed`.
 * Single UPDATE — no read-modify-write race between a detached worker and
 * the sweeper claim.
 */
async function recordIndexFailure(
  env: Env,
  documentId: string,
  message: string,
  retryable: boolean
): Promise<boolean> {
  const now = new Date().toISOString();
  const short = message.slice(0, 2000);
  if (!retryable) {
    await env.DB.prepare('UPDATE documents SET status = ?, error = ?, updated_at = ? WHERE id = ?')
      .bind('failed', short, now, documentId)
      .run();
    return false;
  }
  const after = await env.DB.prepare(
    `UPDATE documents SET attempts = attempts + 1,
      status = CASE WHEN attempts + 1 < ? THEN 'parsing' ELSE 'failed' END,
      error = ?, updated_at = ? WHERE id = ? RETURNING status`
  )
    .bind(MAX_INDEX_ATTEMPTS, short, now, documentId)
    .first<{ status: string }>();
  return after?.status === 'parsing';
}

/**
 * Busy exit for the main index path. Does NOT touch `attempts`: congestion
 * is not a failure. Sets `not_before_at` so the sweeper backs off instead
 * of hot-looping, and counts `busy_strikes`; past the cap the row fails
 * terminally (with attempts untouched, so the message stays "busy").
 * Returns 'deferred' or 'exhausted'.
 */
async function recordIndexBusy(
  env: Env,
  documentId: string,
  message: string
): Promise<'deferred' | 'exhausted'> {
  const now = new Date().toISOString();
  const short = message.slice(0, 2000);
  const after = await env.DB.prepare(
    `UPDATE documents SET busy_strikes = busy_strikes + 1,
      status = CASE WHEN busy_strikes + 1 < ? THEN 'parsing' ELSE 'failed' END,
      error = ?, updated_at = ? WHERE id = ? RETURNING status, busy_strikes AS busyStrikes`
  )
    .bind(MAX_BUSY_STRIKES, short, now, documentId)
    .first<{ status: string; busyStrikes: number }>();
  if (after?.status !== 'parsing') return 'exhausted';
  // Backoff scales with the actual strike count (linear, capped); the
  // sweeper skips rows until not_before_at passes.
  await env.DB.prepare('UPDATE documents SET not_before_at = ? WHERE id = ?')
    .bind(busyNotBeforeIso(after.busyStrikes), documentId)
    .run();
  return 'deferred';
}

/**
 * Replace a document's chunks wholesale (exported for tests + the image
 * pipeline). DELETE + INSERTs in one batch so a re-index never duplicates.
 */
export async function storeDocumentChunks(
  env: Env,
  orgId: string,
  documentId: string,
  chunks: MarkdownChunk[]
): Promise<void> {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM document_chunks WHERE document_id = ?').bind(documentId),
    ...chunks.map((chunk, index) =>
      env.DB
        .prepare(
          // Nullable INTEGER/VECTOR binds are CAST: the adapter binds null
          // as TEXT and PG rejects untyped nulls into typed columns (same
          // lesson as assets.ts finishQueryAsset).
          `INSERT INTO document_chunks (id, document_id, org_id, chunk_index, content, heading_path, page_start, page_end, embedding, created_at)
           VALUES (?, ?, ?, ?, ?, ?, CAST(? AS INTEGER), CAST(? AS INTEGER), CAST(? AS VECTOR), ?)`
        )
        .bind(
          crypto.randomUUID(),
          documentId,
          orgId,
          index,
          chunk.content,
          chunk.headingPath || null,
          null,
          null,
          null,
          new Date().toISOString()
        )
    )
  ]);
}

/**
 * Fill every NULL-embedding chunk of a document via bge-m3 (exported for
 * tests). Resumable: each batch is persisted before the next one embeds, so
 * a failure midway keeps finished vectors and a retry (or the sweeper)
 * continues at the remaining NULL rows instead of restarting. Sequential
 * per-document — the 5-doc sweep batch is the cross-document throttle.
 */
export async function embedDocumentChunks(env: Env, documentId: string): Promise<number> {
  const rows = await env.DB.prepare(
    'SELECT id, content FROM document_chunks WHERE document_id = ? AND embedding IS NULL ORDER BY chunk_index'
  )
    .bind(documentId)
    .all<{ id: string; content: string }>();
  if (rows.results.length === 0) return 0;
  // Batches embed + persist with bounded parallelism: each batch UPDATE is
  // its own atomic write, so a failure still resumes at the remaining NULL
  // rows (order of persistence may vary; chunk_index order never does).
  const batches: Array<Array<{ id: string; content: string }>> = [];
  for (let start = 0; start < rows.results.length; start += EMBED_BATCH_SIZE) {
    batches.push(rows.results.slice(start, start + EMBED_BATCH_SIZE));
  }
  let done = 0;
  await mapLimit(batches, embedConcurrency(env), async (batch) => {
    const vectors = await embedTexts(
      env,
      batch.map((row) => row.content)
    );
    await env.DB.batch(
      batch.map((row, index) =>
        env.DB
          .prepare('UPDATE document_chunks SET embedding = CAST(? AS VECTOR) WHERE id = ?')
          .bind(formatVectorParam(vectors[index]!), row.id)
      )
    );
    done += batch.length;
  });
  return done;
}

async function indexDocument(env: Env, ctx: Identity, fileId: string): Promise<Response> {
  const started = await startFileReindex(env, ctx, fileId);
  if (!started.ok) return started.response;
  return json({ success: true, data: started.data }, 202);
}

export interface FileReindexStart {
  id: string;
  fileId: string;
  status: string;
  alreadyRunning: boolean;
}

/**
 * Shared (re-)index entry for document/image uploads (exported for the
 * Knowledge endpoints). Resets the documents row to `parsing` and continues
 * detached — tables are rejected here (they re-parse via buildTableSheets).
 */
export async function startFileReindex(
  env: Env,
  ctx: Identity,
  fileId: string,
  opts: { ocr?: boolean } = {}
): Promise<{ ok: true; data: FileReindexStart } | { ok: false; response: Response }> {
  const upload = await loadOwnUpload(env, ctx, fileId);
  if (upload instanceof Response) return { ok: false, response: upload };
  if (upload.kind !== 'document' && upload.kind !== 'image') {
    return { ok: false, response: failure('Only documents and images use the text index pipeline.', 400) };
  }
  // Ephemeral composer uploads are conversation-only by design (never
  // auto-indexed, invisible to search): indexing one would burn parse +
  // embed for vectors nobody can retrieve. Save it to Knowledge first.
  if (upload.is_ephemeral === 1) {
    return {
      ok: false,
      response: failure('Temporary upload: save it to Knowledge before indexing.', 400)
    };
  }

  // NOTE: uploads-namespace consistency — agent_uploads, charts and every
  // per-user asset keys org by `ctx.orgId` (personal-namespace users get
  // `user:<sub>`), NOT `ctx.organizationId` (the real Zitadel org, used by
  // the dashboard/resource_permissions side). Mixing them makes every
  // cross-table join silently miss.
  const orgId = ctx.orgId;
  const now = new Date().toISOString();
  const existing = await env.DB.prepare('SELECT id, status, updated_at AS updatedAt FROM documents WHERE org_id = ? AND file_id = ?')
    .bind(orgId, fileId)
    .first<{ id: string; status: string; updatedAt: string }>();
  if (existing && (existing.status === 'parsing' || existing.status === 'chunking' || existing.status === 'embedding')) {
    const ageMs = Date.now() - Date.parse(existing.updatedAt);
    if (Number.isFinite(ageMs) && ageMs < STALE_INDEX_MS) {
      return { ok: true, data: { id: existing.id, fileId, status: existing.status, alreadyRunning: true } };
    }
  }
  const documentId = existing?.id ?? crypto.randomUUID();
  if (existing) {
    try {
      await env.DB.prepare(
        'UPDATE documents SET status = ?, error = NULL, attempts = 0, enhance_status = ?, enhance_error = NULL, enhance_attempts = 0, not_before_at = NULL, busy_strikes = 0, ocr_requested = ?, updated_at = ? WHERE id = ?'
      )
        .bind('parsing', 'none', opts.ocr ? 1 : 0, now, documentId)
        .run();
    } catch {
      // Legacy databases predate ocr_requested — same reset without it.
      await env.DB.prepare(
        'UPDATE documents SET status = ?, error = NULL, attempts = 0, enhance_status = ?, enhance_error = NULL, enhance_attempts = 0, not_before_at = NULL, busy_strikes = 0, updated_at = ? WHERE id = ?'
      )
        .bind('parsing', 'none', now, documentId)
        .run();
    }
  } else {
    try {
      await env.DB.prepare(
        `INSERT INTO documents (id, org_id, user_id, file_id, title, mime, status, attempts, ocr_requested, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`
      )
        .bind(documentId, orgId, ctx.sub, fileId, upload.name, upload.mime, 'parsing', opts.ocr ? 1 : 0, now, now)
        .run();
    } catch {
      // Legacy databases predate ocr_requested — insert without it.
      await env.DB.prepare(
        `INSERT INTO documents (id, org_id, user_id, file_id, title, mime, status, attempts, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
      )
        .bind(documentId, orgId, ctx.sub, fileId, upload.name, upload.mime, 'parsing', now, now)
        .run();
    }
  }
  const runIndex =
    upload.kind === 'image'
      ? processImageIndex(env, { orgId, sub: ctx.sub }, documentId).catch((error) => {
          console.error('image index worker failed', {
            documentId,
            error: error instanceof Error ? error.message : String(error)
          });
        })
      : processDocumentIndex(env, { orgId, sub: ctx.sub }, documentId).catch((error) => {
          console.error('document index worker failed', {
            documentId,
            error: error instanceof Error ? error.message : String(error)
          });
        });
  // Detached: survives the response on the K8s server (never awaited here).
  // Internal errors land on the row as failed — the handler never rejects.
  void runIndex;
  return { ok: true, data: { id: documentId, fileId, status: 'parsing', alreadyRunning: false } };
}

/**
 * The indexing core (also the P1 cron entry): parse -> persist artifacts ->
 * chunk -> ready. Never throws — terminal failures are recorded on the row.
 */
export async function processDocumentIndex(
  env: Env,
  ctx: { orgId: string; sub: string },
  documentId: string
): Promise<void> {
  // P3 OCR flag (legacy databases predate the column — degrade to 0).
  let ocrRequested = 0;
  try {
    const flag = await env.DB.prepare('SELECT ocr_requested AS ocr FROM documents WHERE id = ?')
      .bind(documentId)
      .first<{ ocr: number | null }>();
    ocrRequested = flag?.ocr === 1 ? 1 : 0;
  } catch {
    ocrRequested = 0;
  }
  const row = await env.DB.prepare(
    `SELECT d.file_id AS fileId, u.name, u.mime, u.storage_key AS storageKey,
            u.sha256 AS sha256
       FROM documents d
       JOIN agent_uploads u ON u.id = d.file_id AND u.org_id = d.org_id
      WHERE d.id = ? AND d.org_id = ?`
  )
    .bind(documentId, ctx.orgId)
    .first<{
      fileId: string;
      name: string;
      mime: string;
      storageKey: string;
      sha256: string | null;
    }>();
  if (!row) return;
  // Terminal failure. Prefer `failOrRetry` below for stage errors so
  // transient faults (large-PDF docling timeouts, 5xx) heal via the sweeper
  // instead of stranding the document in `failed`.
  const fail = async (message: string): Promise<void> => {
    await recordIndexFailure(env, documentId, message, false);
  };
  /**
   * Stage-error exit. Returns true when the row was left in `parsing` for a
   * sweeper retry (attempts left), false when it terminally `failed`. See
   * `recordIndexFailure` — single UPDATE, no read-modify-write race between
   * the detached worker and the sweeper claim. `updated_at = now` restarts
   * the 5-min orphan clock, so a retry is picked up one sweep later.
   */
  const failOrRetry = async (message: string, retryable: boolean): Promise<boolean> =>
    recordIndexFailure(env, documentId, message, retryable);

  // Content-hash reuse (same org + same user only): identical bytes with a
  // ready, fully-embedded sibling skip parse AND embed entirely.
  if (row.sha256) {
    try {
      if (await tryReuseIndexedDocument(env, ctx, documentId, row)) return;
    } catch (error) {
      console.error('document hash reuse failed, falling back to parse', {
        documentId,
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }

  // Direct-text path (Markdown / plain text): the stored bytes ARE the
  // text, so skip the connector parse entirely (it rejects these MIMEs
  // with 400). Shares the standard chunk -> embed -> ready tail below.
  if (isDirectTextMime(row.mime)) {
    let direct: ConnectorDocParse;
    try {
      direct = await parseDirectText(env, bucketFor(env), row);
    } catch (error) {
      await failOrRetry(
        error instanceof Error ? error.message : 'Direct text read failed.',
        isRetryableIndexError(error)
      );
      return;
    }
    try {
      await indexParsedDocument(env, ctx, documentId, row, direct, {
        quality: 'basic',
        enhanceStatus: 'none'
      });
    } catch (error) {
      await failOrRetry(
        error instanceof Error ? error.message : 'Text indexing failed.',
        isRetryableIndexError(error)
      );
      return;
    }
    return;
  }

  // Stage 1 (PDFs only): fast legacy extract -> ready + basic in seconds.
  // Non-PDFs parse cheaply already; scanned/empty fast output falls
  // through to the docling path below. P3: OCR-requested scans skip the
  // fast path entirely (it cannot read them) and go docling-with-OCR.
  if (isPdfMime(row.mime) && !ocrRequested) {
    let fast: ConnectorDocParse;
    try {
      fast = await parseDocumentViaConnector(env, bucketFor(env), row.storageKey, row.mime, row.name, {
        engine: 'fast',
        timeoutMs: FAST_PARSE_TIMEOUT_MS,
        includeJson: false
      });
    } catch (error) {
      await failOrRetry(
        error instanceof Error ? error.message : 'Fast extraction failed.',
        isRetryableIndexError(error)
      );
      return;
    }
    if (!fast.likelyScanned && !fast.likelyGarbled && fast.text.trim()) {
      try {
        await indexParsedDocument(env, ctx, documentId, row, fast, {
          quality: 'basic',
          enhanceStatus: 'pending'
        });
      } catch (error) {
        await failOrRetry(
          error instanceof Error ? error.message : 'Basic indexing failed.',
          isRetryableIndexError(error)
        );
        return;
      }
      // Stage 2 runs detached: docling enhance swaps chunks atomically.
      // Disabled in tests (see __setDocumentEnhanceForTests) so suites
      // stay deterministic; the sweeper also picks up pending enhances.
      if (documentEnhanceEnabled) {
        void runDocumentEnhance(env, ctx, documentId).catch((error) => {
          console.error('document enhance worker failed', {
            documentId,
            error: error instanceof Error ? error.message : String(error)
          });
        });
      }
      return;
    }
  }

  // Legacy docling path: non-PDFs, scanned PDFs, empty fast output.
  // P3: ocr=true forces the OCR converter; the resultKey gains an -ocr
  // suffix so OCR results never mix with non-OCR caches for the same slug.
  let parsed: ConnectorDocParse;
  try {
    const resultKey = doclingResultKey(ctx.orgId, row.name, ocrRequested === 1);
    parsed = await parseDocumentViaConnector(env, bucketFor(env), row.storageKey, row.mime, row.name, {
      resultKey,
      contentSha256: row.sha256 ?? undefined,
      ...(ocrRequested ? { ocr: true as const } : {})
    });
  } catch (error) {
    // Docling congestion is not failure: back off without consuming the
    // attempts budget (a 1-wide gate with 20-min runs makes concurrent
    // uploads hit this routinely).
    if (isDoclingBusyError(error)) {
      await recordIndexBusy(
        env,
        documentId,
        error instanceof Error ? error.message : 'Docling overloaded: busy, will retry.'
      );
      return;
    }
    // Large PDFs land here as `The operation timed out.` (docling budget
    // above) — retryable, the sweeper re-runs the whole core. Name the
    // budget explicitly: a bare timeout message gives the user nothing to
    // act on. Permanent parse rejections (4xx/empty text) still fail fast.
    const timedOut = error instanceof Error && error.name === 'TimeoutError';
    await failOrRetry(
      timedOut
        ? `Document parse timed out after ${PARSE_TIMEOUT_MINUTES} minutes — the file is too large for a single pass. Try a smaller file or split it into parts.`
        : error instanceof Error
          ? error.message
          : 'Document parse failed.',
      isRetryableIndexError(error)
    );
    return;
  }

  try {
    await indexParsedDocument(env, ctx, documentId, row, parsed, {
      quality: 'enhanced',
      enhanceStatus: 'done'
    });
  } catch (error) {
    await failOrRetry(
      error instanceof Error ? error.message : 'Document indexing failed.',
      isRetryableIndexError(error)
    );
  }
}

// The persist/chunk/embed tail lives in indexParsedDocument below
// (shared by the basic fast path and the legacy docling path), followed
// by the Stage-2 enhance helpers.

/** Fast-path eligibility: PDFs get two-stage indexing; every other MIME
 *  parses cheaply enough that the legacy single pass is already fast. */
function isPdfMime(mime: string | null | undefined): boolean {
  return (mime || '').split(';')[0].trim().toLowerCase() === 'application/pdf';
}

/**
 * Plain-text MIMEs that need no connector parse: the stored bytes ARE the
 * text. Connector `/files/parse` rejects these (HTTP 400), so routing them
 * there can only fail — read them directly from MinIO instead. HTML stays
 * on the connector path (it needs tag stripping, not verbatim text).
 */
function isDirectTextMime(mime: string | null | undefined): boolean {
  const bare = (mime || '').split(';')[0].trim().toLowerCase();
  return bare === 'text/markdown' || bare === 'text/plain';
}

/** Read a plain-text upload straight from storage (no connector involved). */
async function parseDirectText(
  env: Env,
  bucket: string,
  row: { name: string; storageKey: string }
): Promise<ConnectorDocParse> {
  let bytes: Uint8Array;
  try {
    bytes = await readMinioBytes(env, bucket, row.storageKey);
  } catch (error) {
    throw new Error(
      `Direct text read failed for "${row.name}": the stored object is unavailable (${error instanceof Error ? error.message : String(error)}).`
    );
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`Direct text parse failed for "${row.name}": the file is not valid UTF-8 text.`);
  }
  if (!text.trim()) throw new Error(`Direct text parse of "${row.name}" returned no text.`);
  return { text, engine: 'direct-text' };
}

interface ParsedDocumentRow {
  fileId: string;
  name: string;
  mime: string;
  storageKey: string;
  sha256?: string | null;
}

interface IndexParsedOptions {
  quality: DocumentQuality;
  enhanceStatus: EnhanceStatus;
}

/**
 * Shared persist/chunk/embed tail: store parsed artifacts, chunk, embed,
 * flip to ready. Throws on stage errors (callers map them through the
 * retry machine); never marks failure itself.
 */
async function indexParsedDocument(
  env: Env,
  ctx: { orgId: string; sub: string },
  documentId: string,
  row: ParsedDocumentRow,
  parsed: ConnectorDocParse,
  opts: IndexParsedOptions
): Promise<void> {
  const parsedJsonKey = parsedJsonKeyFor(ctx.orgId, row.name);
  const parsedMdKey = parsedMdKeyFor(ctx.orgId, row.name);
  try {
    const puts: Promise<unknown>[] = [
      s3For(env).send(
        new PutObjectCommand({
          Bucket: bucketFor(env),
          Key: parsedMdKey,
          Body: new TextEncoder().encode(parsed.text),
          ContentType: 'text/markdown'
        })
      )
    ];
    if (parsed.docling_json) {
      puts.push(
        s3For(env).send(
          new PutObjectCommand({
            Bucket: bucketFor(env),
            Key: parsedJsonKey,
            Body: new TextEncoder().encode(parsed.docling_json),
            ContentType: 'application/json'
          })
        )
      );
    }
    await Promise.all(puts);
  } catch (error) {
    throw new Error(
      `Artifact store failed: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  await env.DB.prepare('UPDATE documents SET status = ?, updated_at = ? WHERE id = ?')
    .bind('chunking', new Date().toISOString(), documentId)
    .run();
  const chunks = chunkMarkdown(parsed.text);
  await storeDocumentChunks(env, ctx.orgId, documentId, chunks);
  const doneAt = new Date().toISOString();
  const previewUri = await buildPreviewUri(env, ctx.orgId, {
    name: row.name,
    mime: row.mime,
    storage_key: row.storageKey
  });
  await env.DB.prepare('UPDATE documents SET status = ?, updated_at = ? WHERE id = ?')
    .bind('embedding', new Date().toISOString(), documentId)
    .run();
  await embedDocumentChunks(env, documentId);
  await env.DB.prepare(
    `UPDATE documents SET status = ?, parsed_uri = ?, parsed_md_uri = ?, preview_uri = ?, parser_version = ?, chunk_count = ?, doc_meta = ?, quality = ?, enhance_status = ?, enhance_error = NULL, error = NULL, updated_at = ?
     WHERE id = ?`
  )
    .bind(
      'ready',
      parsed.docling_json ? `s3://${bucketFor(env)}/${parsedJsonKey}` : null,
      `s3://${bucketFor(env)}/${parsedMdKey}`,
      previewUri,
      parsed.engine,
      chunks.length,
      parsed.docMeta ? JSON.stringify(parsed.docMeta) : null,
      opts.quality,
      opts.enhanceStatus,
      doneAt,
      documentId
    )
    .run();
}

/**
 * Atomic chunk replacement for the Stage-2 enhance: DELETE old chunks,
 * INSERT the new ones WITH their vectors, and flip the documents row to
 * enhanced — all in one batch (one transaction on both adapters). Old
 * chunks stay searchable until this commits, so retrieval never sees an
 * empty window.
 */
async function replaceDocumentChunksEmbedded(
  env: Env,
  orgId: string,
  documentId: string,
  chunks: Array<{ content: string; headingPath: string; vector: number[] }>,
  docUpdate: {
    parsedUri: string | null;
    parsedMdUri: string;
    parserVersion: string;
    chunkCount: number;
    docMeta: string | null;
  }
): Promise<void> {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM document_chunks WHERE document_id = ?').bind(documentId),
    ...chunks.map((chunk, index) =>
      env.DB
        .prepare(
          `INSERT INTO document_chunks (id, document_id, org_id, chunk_index, content, heading_path, page_start, page_end, embedding, created_at)
           VALUES (?, ?, ?, ?, ?, ?, CAST(? AS INTEGER), CAST(? AS INTEGER), CAST(? AS VECTOR), ?)`
        )
        .bind(
          crypto.randomUUID(),
          documentId,
          orgId,
          index,
          chunk.content,
          chunk.headingPath || null,
          null,
          null,
          formatVectorParam(chunk.vector),
          new Date().toISOString()
        )
    ),
    env.DB.prepare(
      `UPDATE documents SET parsed_uri = ?, parsed_md_uri = ?, parser_version = ?, chunk_count = ?, doc_meta = ?, quality = ?, enhance_status = ?, enhance_error = NULL, error = NULL, updated_at = ? WHERE id = ?`
    ).bind(
      docUpdate.parsedUri,
      docUpdate.parsedMdUri,
      docUpdate.parserVersion,
      docUpdate.chunkCount,
      docUpdate.docMeta,
      'enhanced',
      'done',
      new Date().toISOString(),
      documentId
    )
  ]);
}

/** Enhance retry budget (independent of the main attempts counter). */
const MAX_ENHANCE_ATTEMPTS = 3;
/** Docling parse budget for the enhance pass (minutes, env-overridable).
 *  Longer than the main 20-min budget: the enhance runs detached with no
 *  browser waiting, and a timeout here wastes a full docling run. */
export const ENHANCE_PARSE_TIMEOUT_DEFAULT_MIN = 45;
export function enhanceParseTimeoutMs(env: Env): number {
  const raw = Number.parseInt(env.ENHANCE_PARSE_TIMEOUT_MINUTES ?? '', 10);
  const minutes = Number.isFinite(raw) && raw > 0 ? raw : ENHANCE_PARSE_TIMEOUT_DEFAULT_MIN;
  return minutes * 60_000;
}
/** A running enhance older than this is presumed orphaned. Derived from
 *  the enhance parse budget + embedding slack, so a legitimately slow
 *  enhance is never reclaimed mid-run. Note the sweeper cron itself has a
 *  shorter activeDeadline (30 min): a sweep-driven enhance killed with it
 *  stays 'running' with a fresh updated_at, is skipped until this cutoff,
 *  then reclaimed here — delayed, never duplicated (the connector TTL
 *  result cache often turns that retry into a cache hit). */
export const ENHANCE_STALE_MS = (ENHANCE_PARSE_TIMEOUT_DEFAULT_MIN + 25) * 60_000;

/** Test hook — disable the detached enhance so suites stay deterministic. */
let documentEnhanceEnabled = true;
export function __setDocumentEnhanceForTests(enabled: boolean): void {
  documentEnhanceEnabled = enabled;
}

async function recordEnhanceFailure(
  env: Env,
  documentId: string,
  message: string,
  retryable: boolean
): Promise<void> {
  const now = new Date().toISOString();
  const short = message.slice(0, 2000);
  if (!retryable) {
    await env.DB.prepare(
      'UPDATE documents SET enhance_attempts = enhance_attempts + 1, enhance_status = ?, enhance_error = ?, updated_at = ? WHERE id = ?'
    )
      .bind('failed', short, now, documentId)
      .run();
    return;
  }
  await env.DB.prepare(
    `UPDATE documents SET enhance_attempts = enhance_attempts + 1,
      enhance_status = CASE WHEN enhance_attempts + 1 < ? THEN 'pending' ELSE 'failed' END,
      enhance_error = ?, updated_at = ? WHERE id = ?`
  )
    .bind(MAX_ENHANCE_ATTEMPTS, short, now, documentId)
    .run();
}

/**
 * Busy exit for the enhance pass. Mirrors recordIndexBusy: no
 * `enhance_attempts` consumed, `enhance_status` stays (or returns to)
 * `pending` with a `not_before_at` backoff; past the shared busy cap the
 * row fails terminally. Returns 'deferred' or 'exhausted'.
 */
async function recordEnhanceBusy(
  env: Env,
  documentId: string,
  message: string
): Promise<'deferred' | 'exhausted'> {
  const now = new Date().toISOString();
  const short = message.slice(0, 2000);
  const after = await env.DB.prepare(
    `UPDATE documents SET busy_strikes = busy_strikes + 1,
      enhance_status = CASE WHEN busy_strikes + 1 < ? THEN 'pending' ELSE 'failed' END,
      enhance_error = ?, updated_at = ? WHERE id = ? RETURNING enhance_status AS enhanceStatus, busy_strikes AS busyStrikes`
  )
    .bind(MAX_BUSY_STRIKES, short, now, documentId)
    .first<{ enhanceStatus: string; busyStrikes: number }>();
  if (after?.enhanceStatus !== 'pending') return 'exhausted';
  await env.DB.prepare('UPDATE documents SET not_before_at = ? WHERE id = ?')
    .bind(busyNotBeforeIso(after.busyStrikes), documentId)
    .run();
  return 'deferred';
}

/**
 * Stage 2: docling enhance for a ready+basic document. Guards (ready,
 * basic, pending/running) make stray/sweeper-double invocations no-ops;
 * failures only ever touch enhance_* columns — the basic chunks stay
 * searchable and the document never leaves ready.
 */
export async function runDocumentEnhance(
  env: Env,
  ctx: { orgId: string; sub: string },
  documentId: string
): Promise<void> {
  const row = await env.DB.prepare(
    `SELECT d.file_id AS fileId, d.status, d.quality, d.enhance_status AS enhanceStatus,
            u.name, u.mime, u.storage_key AS storageKey, u.sha256 AS sha256
       FROM documents d
       JOIN agent_uploads u ON u.id = d.file_id AND u.org_id = d.org_id
      WHERE d.id = ? AND d.org_id = ?`
  )
    .bind(documentId, ctx.orgId)
    .first<{
      fileId: string;
      status: string;
      quality: string | null;
      enhanceStatus: string | null;
      name: string;
      mime: string;
      storageKey: string;
      sha256: string | null;
    }>();
  // P3 OCR flag for the enhance re-parse (legacy DBs: 0).
  let enhanceOcr = 0;
  try {
    const flag = await env.DB.prepare('SELECT ocr_requested AS ocr FROM documents WHERE id = ?')
      .bind(documentId)
      .first<{ ocr: number | null }>();
    enhanceOcr = flag?.ocr === 1 ? 1 : 0;
  } catch {
    enhanceOcr = 0;
  }
  if (!row || row.status !== 'ready' || row.quality !== 'basic') return;
  if (row.enhanceStatus !== 'pending' && row.enhanceStatus !== 'running') return;
  // A sibling may have finished enhancing the same bytes while this row
  // waited: copy instead of re-running docling (sequential-duplicate
  // guard; the concurrent case is handled by the claim below).
  if (row.sha256) {
    try {
      if (
        await tryReuseIndexedDocument(
          env,
          ctx,
          documentId,
          { fileId: row.fileId, name: row.name, sha256: row.sha256 },
          { onlyEnhanced: true }
        )
      ) {
        return;
      }
    } catch (error) {
      console.error('enhance hash reuse failed, falling back to docling', {
        documentId,
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }
  // Atomic claim with a same-content guard: if another ready+basic row
  // for identical bytes (same org+user) already runs its enhance, this
  // one stays pending instead of doubling the CPU burn. WHERE re-checks
  // status so a concurrent state change also blocks the claim.
  const claim = await env.DB.prepare(
    `UPDATE documents SET enhance_status = ?, updated_at = ? WHERE id = ? AND status = ?
       AND enhance_status IN (?, ?)
       AND NOT EXISTS (
         -- Another row enhancing identical bytes right now (correlated to
         -- THIS row's own upload via the outer documents reference).
         SELECT 1 FROM documents d2
         JOIN agent_uploads u2 ON u2.id = d2.file_id AND u2.org_id = d2.org_id
         JOIN agent_uploads u1 ON u1.id = documents.file_id AND u1.org_id = documents.org_id
        WHERE d2.enhance_status = ? AND d2.id != documents.id AND d2.org_id = documents.org_id
          AND d2.user_id = ? AND u2.sha256 IS NOT NULL AND u2.sha256 = u1.sha256
       )`
  )
    .bind('running', new Date().toISOString(), documentId, 'ready', 'pending', 'running', 'running', ctx.sub)
    .run();
  const claimed = (claim as unknown as { meta?: { changes?: number } }).meta?.changes ?? 1;
  if (claimed === 0) return;

  let parsed: ConnectorDocParse;
  try {
    const resultKey = doclingResultKey(ctx.orgId, row.name, enhanceOcr === 1);
    parsed = await parseDocumentViaConnector(env, bucketFor(env), row.storageKey, row.mime, row.name, {
      engine: 'docling',
      timeoutMs: enhanceParseTimeoutMs(env),
      resultKey,
      contentSha256: row.sha256 ?? undefined,
      ...(enhanceOcr ? { ocr: true as const } : {})
    });
  } catch (error) {
    if (isDoclingBusyError(error)) {
      await recordEnhanceBusy(
        env,
        documentId,
        error instanceof Error ? error.message : 'Docling overloaded: busy, will retry.'
      );
      return;
    }
    await recordEnhanceFailure(
      env,
      documentId,
      error instanceof Error ? error.message : 'Docling enhance failed.',
      isRetryableIndexError(error)
    );
    return;
  }
  if (!parsed.text.trim()) {
    await recordEnhanceFailure(env, documentId, 'Docling enhance returned no text.', false);
    return;
  }
  // The dedup key now includes the engine, but a forced-docling call must
  // never silently accept a legacy result: stamping pypdf text as
  // `enhanced` would lie about quality and skip all future upgrades.
  if (parsed.engine !== 'docling') {
    await recordEnhanceFailure(
      env,
      documentId,
      `Docling enhance returned non-docling engine "${parsed.engine}": not stamping as enhanced.`,
      false
    );
    return;
  }
  const chunks = chunkMarkdown(parsed.text);
  let vectors: number[][];
  try {
    vectors = await embedTexts(
      env,
      chunks.map((chunk) => chunk.content)
    );
  } catch (error) {
    await recordEnhanceFailure(
      env,
      documentId,
      error instanceof Error ? error.message : 'Enhance embedding failed.',
      isRetryableIndexError(error)
    );
    return;
  }
  const parsedJsonKey = parsedJsonKeyFor(ctx.orgId, row.name);
  const parsedMdKey = parsedMdKeyFor(ctx.orgId, row.name);
  try {
    const puts: Promise<unknown>[] = [
      s3For(env).send(
        new PutObjectCommand({
          Bucket: bucketFor(env),
          Key: parsedMdKey,
          Body: new TextEncoder().encode(parsed.text),
          ContentType: 'text/markdown'
        })
      )
    ];
    if (parsed.docling_json) {
      puts.push(
        s3For(env).send(
          new PutObjectCommand({
            Bucket: bucketFor(env),
            Key: parsedJsonKey,
            Body: new TextEncoder().encode(parsed.docling_json),
            ContentType: 'application/json'
          })
        )
      );
    }
    await Promise.all(puts);
  } catch (error) {
    await recordEnhanceFailure(
      env,
      documentId,
      `Artifact store failed: ${error instanceof Error ? error.message : String(error)}`,
      true
    );
    return;
  }
  try {
    await replaceDocumentChunksEmbedded(
      env,
      ctx.orgId,
      documentId,
      chunks.map((chunk, index) => ({
        content: chunk.content,
        headingPath: chunk.headingPath,
        vector: vectors[index]!
      })),
      {
        parsedUri: parsed.docling_json ? `s3://${bucketFor(env)}/${parsedJsonKey}` : null,
        parsedMdUri: `s3://${bucketFor(env)}/${parsedMdKey}`,
        parserVersion: parsed.engine,
        chunkCount: chunks.length,
        docMeta: parsed.docMeta ? JSON.stringify(parsed.docMeta) : null
      }
    );
  } catch (error) {
    await recordEnhanceFailure(
      env,
      documentId,
      `Artifact store failed: ${error instanceof Error ? error.message : String(error)}`,
      true
    );
  }
}

/**
 * Content-hash reuse: same org + same user, identical bytes, and a ready
 * sibling whose chunks are fully embedded -> copy its artifacts + chunks
 * (vectors included) onto this document and mark it ready with the
 * sibling's quality. Skips parse AND embed entirely.
 *
 * Scope is deliberately user-level, not org-level: reusing across users
 * would turn uploads into a hash oracle (user A learns whether user B
 * uploaded identical bytes). Cross-org reuse is impossible by construction
 * (every query carries org_id).
 */
async function tryReuseIndexedDocument(
  env: Env,
  ctx: { orgId: string; sub: string },
  documentId: string,
  row: { fileId: string; name: string; sha256: string | null },
  opts: { onlyEnhanced?: boolean } = {}
): Promise<boolean> {
  if (!row.sha256) return false;
  const source = await env.DB.prepare(
    `SELECT d.id, d.parsed_uri AS parsedUri, d.parsed_md_uri AS parsedMdUri,
            d.parser_version AS parserVersion, d.chunk_count AS chunkCount,
            d.quality, d.enhance_status AS enhanceStatus
       FROM documents d
       JOIN agent_uploads u ON u.id = d.file_id AND u.org_id = d.org_id
      WHERE u.sha256 = ? AND d.org_id IN (?, ?) AND u.user_id = ? AND d.status = ?
        AND u.id != ? AND d.id != ?${opts.onlyEnhanced ? " AND d.quality = 'enhanced' AND d.enhance_status = 'done'" : ''}
      ORDER BY d.updated_at DESC LIMIT 1`
  )
    .bind(row.sha256, ...uploadOwnerOrgIds(ctx), ctx.sub, 'ready', row.fileId, documentId)
    .first<{
      id: string;
      parsedUri: string | null;
      parsedMdUri: string | null;
      parserVersion: string | null;
      chunkCount: number;
      quality: string | null;
      enhanceStatus: string | null;
    }>();
  if (!source) return false;
  const chunks = await env.DB.prepare(
    `SELECT content, heading_path AS headingPath, page_start AS pageStart,
            page_end AS pageEnd, embedding
       FROM document_chunks WHERE document_id = ? ORDER BY chunk_index`
  )
    .bind(source.id)
    .all<{
      content: string;
      headingPath: string | null;
      pageStart: number | null;
      pageEnd: number | null;
      embedding: unknown;
    }>();
  if (chunks.results.length === 0 || chunks.results.some((chunk) => chunk.embedding == null)) {
    return false;
  }
  const parsedJsonKey = parsedJsonKeyFor(ctx.orgId, row.name);
  const parsedMdKey = parsedMdKeyFor(ctx.orgId, row.name);
  const copyKey = async (sourceUri: string | null, targetKey: string | null): Promise<string | null> => {
    if (!sourceUri || !targetKey) return null;
    const sourceKey = sourceUri.replace(/^s3:\/\/[^/]+\//, '');
    if (!sourceKey) return null;
    const bytes = await readMinioBytes(env, bucketFor(env), sourceKey);
    await s3For(env).send(
      new PutObjectCommand({
        Bucket: bucketFor(env),
        Key: targetKey,
        Body: bytes,
        ContentType: targetKey.endsWith('.json') ? 'application/json' : 'text/markdown'
      })
    );
    return `s3://${bucketFor(env)}/${targetKey}`;
  };
  let parsedMdUri: string | null;
  let parsedUri: string | null;
  try {
    parsedMdUri = await copyKey(source.parsedMdUri, parsedMdKey);
    parsedUri = await copyKey(source.parsedUri, source.parsedUri ? parsedJsonKey : null);
  } catch {
    return false;
  }
  if (!parsedMdUri) return false;
  await env.DB.batch([
    env.DB.prepare('DELETE FROM document_chunks WHERE document_id = ?').bind(documentId),
    ...chunks.results.map((chunk, index) =>
      env.DB
        .prepare(
          `INSERT INTO document_chunks (id, document_id, org_id, chunk_index, content, heading_path, page_start, page_end, embedding, created_at)
           VALUES (?, ?, ?, ?, ?, ?, CAST(? AS INTEGER), CAST(? AS INTEGER), CAST(? AS VECTOR), ?)`
        )
        .bind(
          crypto.randomUUID(),
          documentId,
          ctx.orgId,
          index,
          chunk.content,
          chunk.headingPath,
          chunk.pageStart,
          chunk.pageEnd,
          typeof chunk.embedding === 'string'
            ? chunk.embedding
            : Array.isArray(chunk.embedding)
              ? formatVectorParam(chunk.embedding as number[])
              : chunk.embedding,
          new Date().toISOString()
        )
    ),
    env.DB.prepare(
      `UPDATE documents SET status = ?, parsed_uri = ?, parsed_md_uri = ?, parser_version = ?, chunk_count = ?, quality = ?, enhance_status = ?, enhance_error = NULL, error = NULL, updated_at = ? WHERE id = ?`
    ).bind(
      'ready',
      parsedUri,
      parsedMdUri,
      source.parserVersion,
      chunks.results.length,
      source.quality === 'basic' ? 'basic' : 'enhanced',
      // done stays done; every other source state (pending/running/
      // failed) leaves the copy pending so it gets its own enhance
      // attempt later. In particular a failed source must NOT propagate
      // 'failed': the bytes are fine, only that attempt was not.
      source.enhanceStatus === 'done' ? 'done' : 'pending',
      new Date().toISOString(),
      documentId
    )
  ]);
  return true;
}


/** Parser version stamped on image-caption rows (vs docling/pypdf engines). */
export const IMAGE_CAPTION_PARSER_VERSION = 'vision-caption-v1';

/**
 * Image indexing core (P2 image RAG): caption -> chunk -> embed -> ready.
 * Reuses the documents row + status/attempts machine, so the 5-min sweeper,
 * manual re-index and status polling work unchanged. The caption becomes
 * ordinary text chunks — searchable via `search_knowledge` like any
 * document — while the live turn path keeps vision passthrough untouched.
 * Never throws: terminal failures are recorded on the row.
 */
export async function processImageIndex(
  env: Env,
  ctx: { orgId: string; sub: string },
  documentId: string
): Promise<void> {
  const row = await env.DB.prepare(
    `SELECT d.file_id AS fileId, u.name, u.mime, u.storage_key AS storageKey,
            u.sha256 AS sha256
       FROM documents d
       JOIN agent_uploads u ON u.id = d.file_id AND u.org_id = d.org_id
      WHERE d.id = ? AND d.org_id = ?`
  )
    .bind(documentId, ctx.orgId)
    .first<{ fileId: string; name: string; mime: string; storageKey: string; sha256: string | null }>();
  if (!row) return;
  // Hash reuse for images: identical bytes reuse caption chunks instantly.
  if (row.sha256) {
    try {
      if (await tryReuseIndexedDocument(env, ctx, documentId, row)) return;
    } catch (error) {
      console.error('image hash reuse failed, falling back to caption', {
        documentId,
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }
  const failOrRetry = (message: string, retryable: boolean): Promise<boolean> =>
    recordIndexFailure(env, documentId, message, retryable);

  let bytes: Uint8Array;
  try {
    bytes = await readMinioBytes(env, bucketFor(env), row.storageKey);
  } catch (error) {
    await failOrRetry(
      `Image bytes unavailable: ${error instanceof Error ? error.message : String(error)}`,
      true
    );
    return;
  }

  // A caption failure must not fail the upload: conversation turns can
  // still show the original pixels (vision passthrough), so the document
  // degrades to ready with zero chunks and a visible caption_failed flag
  // instead of failed. Config errors degrade immediately (retrying a
  // missing license/permission burns nothing but time); transient errors
  // keep the existing attempts budget and degrade only when it is spent.
  let caption: string;
  let captionProvider = 'workers-ai';
  let captionModel = IMAGE_CAPTION_MODEL;
  try {
    const result = await captionImage(env, { bytes, mime: row.mime, name: row.name });
    caption = result.text;
    captionProvider = result.provider;
    captionModel = result.model;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Image captioning failed.';
    const retryable = error instanceof ImageCaptionError
      ? error.kind === 'transient'
      : isRetryableIndexError(error);
    if (retryable) {
      const stillRetrying = await recordIndexFailure(env, documentId, message, true);
      if (stillRetrying) return;
    }
    await downgradeImageCaptionFailed(env, documentId, message);
    return;
  }

  // Caption artifact: powers the read_upload_document cache and shows a
  // human what got indexed. Title-headed so the chunk carries a heading.
  const markdown = `# ${row.name}\n\n${caption}\n`;
  const captionKey = captionMdKey(ctx.orgId, row.name);
  try {
    await s3For(env).send(
      new PutObjectCommand({
        Bucket: bucketFor(env),
        Key: captionKey,
        Body: new TextEncoder().encode(markdown),
        ContentType: 'text/markdown'
      })
    );
  } catch (error) {
    await failOrRetry(
      `Artifact store failed: ${error instanceof Error ? error.message : String(error)}`,
      true
    );
    return;
  }

  await env.DB.prepare('UPDATE documents SET status = ?, updated_at = ? WHERE id = ?')
    .bind('chunking', new Date().toISOString(), documentId)
    .run();
  const chunks = chunkMarkdown(markdown);
  await storeDocumentChunks(env, ctx.orgId, documentId, chunks);

  await env.DB.prepare('UPDATE documents SET status = ?, updated_at = ? WHERE id = ?')
    .bind('embedding', new Date().toISOString(), documentId)
    .run();
  try {
    await embedDocumentChunks(env, documentId);
  } catch (error) {
    await failOrRetry(
      error instanceof Error ? error.message : 'Embedding failed.',
      isRetryableIndexError(error)
    );
    return;
  }
  const doneAt = new Date().toISOString();
  await env.DB.prepare(
    `UPDATE documents SET status = ?, parsed_md_uri = ?, preview_uri = ?, parser_version = ?, chunk_count = ?, quality = ?, enhance_status = ?, caption_status = ?, caption_error = NULL, error = NULL, updated_at = ?
     WHERE id = ?`
  )
    .bind(
      'ready',
      `s3://${bucketFor(env)}/${captionKey}`,
      // Images are browser-native: preview serves the original bytes.
      `s3://${bucketFor(env)}/${row.storageKey}`,
      `${IMAGE_CAPTION_PARSER_VERSION}:${captionProvider}:${captionModel}`,
      chunks.length,
      'enhanced',
      'done',
      'ok',
      doneAt,
      documentId
    )
    .run();
}

/**
 * Caption downgrade: the image stays usable (ready, previewable, listed)
 * but unsearchable (zero chunks) with a human-readable caption_error.
 * Never touched by the sweeper: ready rows are only reclaimed for pending
 * enhances or NULL-embedding chunks, neither of which applies here.
 */
async function downgradeImageCaptionFailed(
  env: Env,
  documentId: string,
  message: string
): Promise<void> {
  await env.DB.prepare(
    `UPDATE documents SET status = ?, chunk_count = ?, caption_status = ?, caption_error = ?, parser_version = ?, quality = ?, enhance_status = ?, error = NULL, updated_at = ? WHERE id = ?`
  )
    .bind(
      'ready',
      0,
      'failed',
      message.slice(0, 2000),
      IMAGE_CAPTION_PARSER_VERSION,
      'enhanced',
      'done',
      new Date().toISOString(),
      documentId
    )
    .run();
}

/** Orphaned-worker cutoff: a parsing/chunking/embedding row untouched this long is reclaimable. */
const ORPHAN_INDEX_MS = 5 * 60 * 1000;
const SWEEP_BATCH_LIMIT = 5;

/**
 * POST /api/internal/documents/process-pending — CronJob-only
 * (INTERNAL_PURGE_TOKEN, same trust class as the files purge). Heals rows
 * orphaned when a gateway pod dies mid-index (rolling updates kill detached
 * `processDocumentIndex` promises with them): claims stale
 * parsing/chunking/embedding rows atomically (UPDATE … WHERE status + updated_at
 * cutoff, exactly one claimer wins) and runs them through the same core.
 * Sequential, bounded batch — never throws past the summary.
 */
export async function handleInternalProcessPending(env: Env, request: Request): Promise<Response> {
  const presented = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '').trim() || request.headers.get('x-internal-token')?.trim() || '';
  const expected = env.INTERNAL_PURGE_TOKEN || '';
  if (!expected || presented !== expected) return json({ success: false, error: { message: 'Unauthorized.' } }, 401);

  const nowIso = new Date().toISOString();
  const cutoff = new Date(Date.now() - ORPHAN_INDEX_MS).toISOString();
  const stale = await env.DB.prepare(
    `SELECT id, org_id AS orgId, user_id AS userId FROM documents
      WHERE status IN ('parsing', 'chunking', 'embedding') AND updated_at < ?
        AND (not_before_at IS NULL OR not_before_at <= ?)
        AND NOT EXISTS (SELECT 1 FROM agent_uploads u WHERE u.id = documents.file_id AND u.org_id = documents.org_id AND u.is_ephemeral = 1)
      ORDER BY updated_at LIMIT ?`
  )
    .bind(cutoff, nowIso, SWEEP_BATCH_LIMIT)
    .all<{ id: string; orgId: string; userId: string }>();

  let claimed = 0;
  let succeeded = 0;
  let failed = 0;
  let embedded = 0;
  for (const row of stale.results) {
    const claim = await env.DB.prepare(
      `UPDATE documents SET status = ?, error = NULL, not_before_at = NULL, updated_at = ?
        WHERE id = ? AND status IN ('parsing', 'chunking', 'embedding') AND updated_at < ?
        AND (not_before_at IS NULL OR not_before_at <= ?)`
    )
      .bind('parsing', new Date().toISOString(), row.id, cutoff, nowIso)
      .run();
    const changes = (claim as unknown as { meta?: { changes?: number } }).meta?.changes ?? 1;
    if (changes === 0) continue;
    claimed += 1;
    try {
      await processDocumentIndex(env, { orgId: row.orgId, sub: row.userId }, row.id);
      const after = await env.DB.prepare('SELECT status FROM documents WHERE id = ?')
        .bind(row.id)
        .first<{ status: string }>();
      if (after?.status === 'ready') succeeded += 1;
      else failed += 1;
    } catch {
      failed += 1;
    }
  }
  // Enhance pass: ready+basic rows whose docling upgrade never ran
  // (pending older than the orphan cutoff — the detached worker died
  // before starting) or stalled mid-run (running past ENHANCE_STALE_MS)
  // get their enhance executed here. Ready rows are never demoted: the
  // enhance only ever touches enhance_* columns.
  const enhanceCutoff = new Date(Date.now() - ORPHAN_INDEX_MS).toISOString();
  const enhanceStaleCutoff = new Date(Date.now() - ENHANCE_STALE_MS).toISOString();
  const enhanceRows = await env.DB.prepare(
    `SELECT id, org_id AS orgId, user_id AS userId FROM documents
      WHERE status = ? AND quality = ?
        AND ((enhance_status = ? AND updated_at < ?)
          OR (enhance_status = ? AND updated_at < ?))
        AND (not_before_at IS NULL OR not_before_at <= ?)
        AND NOT EXISTS (SELECT 1 FROM agent_uploads u WHERE u.id = documents.file_id AND u.org_id = documents.org_id AND u.is_ephemeral = 1)
      ORDER BY updated_at LIMIT ?`
  )
    .bind('ready', 'basic', 'pending', enhanceCutoff, 'running', enhanceStaleCutoff, nowIso, SWEEP_BATCH_LIMIT)
    .all<{ id: string; orgId: string; userId: string }>();
  for (const row of enhanceRows.results) {
    claimed += 1;
    try {
      await runDocumentEnhance(env, { orgId: row.orgId, sub: row.userId }, row.id);
      const after = await env.DB.prepare(
        'SELECT enhance_status AS enhanceStatus FROM documents WHERE id = ?'
      )
        .bind(row.id)
        .first<{ enhanceStatus: string }>();
      if (after?.enhanceStatus === 'done') succeeded += 1;
      else failed += 1;
    } catch {
      failed += 1;
    }
  }
  // Backfill pass (P1 upgrade path): `ready` rows indexed before embeddings
  // existed carry NULL vectors and would otherwise stay unsearchable
  // forever. Embedding-only — no re-parse — claimed the same atomic way.
  const unembedded = await env.DB.prepare(
    `SELECT d.id, d.org_id AS orgId, d.user_id AS userId FROM documents d
       JOIN document_chunks c ON c.document_id = d.id
      WHERE d.status = ? AND c.embedding IS NULL
        AND NOT EXISTS (SELECT 1 FROM agent_uploads u WHERE u.id = d.file_id AND u.org_id = d.org_id AND u.is_ephemeral = 1)
      GROUP BY d.id, d.org_id, d.user_id
      ORDER BY MIN(d.updated_at) LIMIT ?`
  )
    .bind('ready', SWEEP_BATCH_LIMIT)
    .all<{ id: string; orgId: string; userId: string }>();
  for (const row of unembedded.results) {
    const claim = await env.DB.prepare(
      `UPDATE documents SET status = ?, updated_at = ?
        WHERE id = ? AND status = ?
        AND EXISTS (SELECT 1 FROM document_chunks c WHERE c.document_id = documents.id AND c.embedding IS NULL)`
    )
      .bind('embedding', new Date().toISOString(), row.id, 'ready')
      .run();
    const changes = (claim as unknown as { meta?: { changes?: number } }).meta?.changes ?? 1;
    if (changes === 0) continue;
    claimed += 1;
    try {
      const count = await embedDocumentChunks(env, row.id);
      await env.DB.prepare('UPDATE documents SET status = ?, updated_at = ? WHERE id = ?')
        .bind('ready', new Date().toISOString(), row.id)
        .run();
      embedded += count;
      succeeded += 1;
    } catch (error) {
      await env.DB.prepare('UPDATE documents SET status = ?, error = ?, updated_at = ? WHERE id = ?')
        .bind('failed', (error instanceof Error ? error.message : 'Embedding failed.').slice(0, 2000), new Date().toISOString(), row.id)
        .run();
      failed += 1;
    }
  }
  return json({ success: true, data: { claimed, succeeded, failed, embedded } });
}
