import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';

import type { VerifiedAttachment } from '../api/agent';
import { cleanMarkdownText, listKnowledgeDocuments } from '../api/documents';
import { DEFAULT_CONNECTOR_URL, headersFn } from '../connectors/connector';
import { embedTexts, formatVectorParam, rerankPairs } from '../lib/embeddings';
import type { Env, Identity } from '../types';
import { uploadOwnerOrgIds } from '../api/upload-scope';

/**
 * Uploaded-document reading shared by the turn-attachment path
 * (`resolveAttachmentContext` in ./service) and the `read_upload_document`
 * agent tool (./tools). Lives here — not in ./service — so both can import
 * it without a service↔tools module cycle.
 *
 * Background: spreadsheets land as queryable "My Uploads" tables, but
 * PDFs/Word docs were only readable when physically attached to the turn
 * being processed — a follow-up like "summarize this file" in the same
 * thread saw nothing. Listing + reading persisted documents closes that gap.
 */

/** Plan 008: inlined document text cap (chars) — overflow gets a `…[truncated N chars]` marker. */
export const ATTACHMENT_DOC_TEXT_CAP = 60_000;

/** Minimal structural surface of S3Client, mirroring src/api/agent-files.ts so tests can inject a stub. */
export interface AgentS3ClientLike {
  send(command: any): Promise<any>;
}

let testAgentS3Client: AgentS3ClientLike | undefined;

/** Test hook — same pattern as `__setS3ClientForTests` in src/api/agent-files.ts. */
export function __setAgentS3ClientForTests(client: AgentS3ClientLike | undefined): void {
  testAgentS3Client = client;
}

function agentS3For(env: Env): AgentS3ClientLike {
  if (testAgentS3Client) return testAgentS3Client;
  return new S3Client({
    endpoint: env.MINIO_ENDPOINT,
    region: env.S3_REGION || 'us-east-1',
    forcePathStyle: true,
    credentials: {
      accessKeyId: env.MINIO_ACCESS_KEY ?? '',
      secretAccessKey: env.MINIO_SECRET_KEY ?? ''
    }
  });
}

export function agentBucketFor(env: Env): string {
  // Default S3 bucket — legacy name kept so existing deploys keep reading
  // their objects (MINIO_BUCKET overrides it).
  return env.MINIO_BUCKET || 'chainlake-agent-files';
}

export async function readAttachmentBytes(env: Env, storageKey: string): Promise<Uint8Array> {
  const output = await agentS3For(env).send(new GetObjectCommand({ Bucket: agentBucketFor(env), Key: storageKey }));
  const body = output?.Body;
  if (!body) throw new Error('Attachment bytes unavailable.');
  if (body instanceof ReadableStream) {
    return new Uint8Array(await new Response(body).arrayBuffer());
  }
  // AWS SDK v3 Node streams are async-iterable rather than web streams.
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

const PARSEABLE_DOC_MIMES = new Set([
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'text/html'
]);

/**
 * Ask the connector to extract text for binary documents (pdf/docx/pptx/html).
 * Best-effort: any failure falls back to the stored bytes decoded as UTF-8
 * (covers text/*, csv, markdown). Never throws — callers treat null as
 * "use the stored-bytes path".
 */
async function parseDocViaConnector(
  env: Env,
  attachment: VerifiedAttachment,
  opts: { engine?: 'auto' | 'fast' } = {}
): Promise<{ text: string; engine: string; likelyScanned: boolean; likelyGarbled: boolean }> {
  const baseUrl = env.CONNECTOR_ORIGIN || DEFAULT_CONNECTOR_URL;
  // Field names must match the connector's ParseFileRequest (bucket/key/mime
  // — NOT storage_key): a previous revision sent `storage_key` and every
  // document parse died with a 422 before any extractor ran.
  const body = JSON.stringify({
    bucket: agentBucketFor(env),
    key: attachment.storageKey,
    mime: attachment.mime,
    engine: opts.engine ?? 'auto'
  });
  // One retry on transport failure only (reset/timeout/DNS — no response
  // received): pods restart under rolling updates and a killed in-flight
  // parse must not fail the turn. HTTP statuses (even 5xx) never retry.
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let response: Response;
    try {
      response = await fetch(`${baseUrl}/files/parse`, {
        method: 'POST',
        headers: headersFn(env),
        body,
        signal: AbortSignal.timeout(120000)
      });
    } catch (error) {
      lastError = error;
      continue;
    }
    if (!response.ok) {
      throw await parseFailureDetail(response);
    }
    const payload = (await response.json()) as {
      text?: unknown;
      engine?: unknown;
      likely_scanned?: unknown;
    likely_garbled?: unknown;
  };
    if (typeof payload?.text !== 'string' || !payload.text) {
      // P2: keep the scanned/garbled flags on the error — file-digest maps
      // empty-text-with-flags to needs_ocr instead of a generic failure.
      const scanned = payload?.likely_scanned === true ? ' (likely_scanned)' : '';
      const garbled = payload?.likely_garbled === true ? ' (likely_garbled)' : '';
      throw new Error(`Connector /files/parse returned no text.${scanned}${garbled}`);
    }
    return {
      text: payload.text,
      engine: typeof payload?.engine === 'string' && payload.engine ? payload.engine : 'unknown',
      likelyScanned: payload?.likely_scanned === true,
      likelyGarbled: payload?.likely_garbled === true
    };
  }
  const detail = lastError instanceof Error ? lastError.message : String(lastError);
  throw new Error(`Connector /files/parse unreachable after retry${detail ? `: ${detail}` : ''}.`);
}

async function parseFailureDetail(response: Response): Promise<Error> {
  // Surface the connector's detail (parse engine errors, missing models,
  // S3 failures) — without it every failure degrades to the same UTF-8
  // fallback and the real cause is only in connector logs.
  const detail = await response
    .json()
    .then((payload) => {
      const parsed = payload as { detail?: unknown; error?: { message?: unknown } };
      const message =
        (typeof parsed?.detail === 'string' && parsed.detail) ||
        (typeof parsed?.error?.message === 'string' && parsed.error.message) ||
        '';
      return message.length > 500 ? `${message.slice(0, 500)}…` : message;
    })
    .catch(() => '');
  return new Error(`Connector /files/parse failed (${response.status}${detail ? `: ${detail}` : ''}).`);
}

/** Exported for tests. Fetch + cap one document's text for inlining. */
export async function fetchAttachmentDocText(
  env: Env,
  attachment: VerifiedAttachment
): Promise<{ text: string; truncatedChars: number; engine: string }> {
  let raw: string | null = null;
  let engine = 'bytes';
  let parseError: string | null = null;
  let scannedPdf = false;
  const isPdf = (attachment.mime || '').split(';')[0].trim().toLowerCase() === 'application/pdf';
  if (PARSEABLE_DOC_MIMES.has((attachment.mime || '').toLowerCase())) {
    try {
      // Conversation reads never trigger docling (minutes, CPU-bound):
      // PDFs take the seconds-fast legacy path and the background index
      // upgrade supplies full quality.
      const parsed = await parseDocViaConnector(env, attachment, isPdf ? { engine: 'fast' } : {});
      raw = parsed.text;
      engine = parsed.engine;
      scannedPdf = isPdf && (parsed.likelyScanned || parsed.likelyGarbled);
    } catch (error) {
      // Logged server-side (the user only sees the "could not be read"
      // status): connector 4xx/5xx here is what sends PDFs down the UTF-8
      // fallback below, so the reason matters for debugging which extractor
      // failed.
      parseError = error instanceof Error ? error.message : String(error);
      console.error('attachment doc parse failed', {
        name: attachment.name,
        mime: attachment.mime,
        error: parseError
      });
      raw = null;
      // P2: empty-text-with-flags means the extractor itself reports
      // scanned/garbled — no bytes fallback will help, surface it now.
      if (/likely_scanned|likely_garbled/.test(parseError)) {
        scannedPdf = true;
      }
    }
  }
  // A scanned or garbled PDF has no usable fast text — say so explicitly
  // instead of launching a doomed docling run (or degrading to binary
  // garbage). Thrown outside the try/catch above so it is never
  // swallowed into the bytes fallback.
  if (scannedPdf) {
    throw new Error(
      `Attachment "${attachment.name}" appears to be a scanned or unreadable PDF with no usable text. It is queued for full indexing — ask again once it shows Ready.`
    );
  }
  if (raw === null) {
    raw = new TextDecoder().decode(await readAttachmentBytes(env, attachment.storageKey));
  }
  // Failing closed: compressed/encoded binary (CID PDFs, …) UTF-8-decodes
  // into replacement chars + control codes, not prose. Inlining that as
  // "text" is what made the model write essays about binary streams — skip
  // with the standard unreadable status instead (callers already catch).
  if (isBinaryGarbageText(raw)) {
    throw new Error(
      `Attachment "${attachment.name}" decoded as binary, not readable text.` +
        (engine !== 'bytes'
          ? ` (extracted via ${engine})`
          : parseError
            ? ` (no text extractor succeeded: ${parseError})`
            : ' (no text extractor succeeded)')
    );
  }
  if (raw.length > ATTACHMENT_DOC_TEXT_CAP) {
    const dropped = raw.length - ATTACHMENT_DOC_TEXT_CAP;
    return { text: `${raw.slice(0, ATTACHMENT_DOC_TEXT_CAP)}…[truncated ${dropped} chars]`, truncatedChars: dropped, engine };
  }
  return { text: raw, truncatedChars: 0, engine };
}

/**
 * True when decoded attachment text is actually binary garbage (compressed
 * PDF streams UTF-8-decoded, CID bytes, …) rather than readable prose.
 * CJK, accents and emoji all count as readable — only U+FFFD replacements,
 * control codes (outside \n\r\t), lone surrogates and private-use chars
 * count against it. Exported for tests.
 */
export function isBinaryGarbageText(text: string): boolean {
  let readable = 0;
  let bad = 0;
  for (const ch of text) {
    if (ch === '\n' || ch === '\r' || ch === '\t' || ch === ' ') continue;
    const code = ch.codePointAt(0) ?? 0;
    if (
      ch === '�' ||
      code < 0x20 ||
      (code >= 0x7f && code < 0xa0) ||
      (code >= 0xd800 && code <= 0xdfff) ||
      (code >= 0xe000 && code <= 0xf8ff)
    ) {
      bad += 1;
    } else {
      readable += 1;
    }
  }
  const total = readable + bad;
  if (total === 0) return true;
  return bad / total > 0.05;
}

export interface UploadDocument {
  fileId: string;
  name: string;
  mime: string;
  sizeBytes: number;
  kind: 'document' | 'image';
  /** Image caption health (only set for kind === 'image'). */
  captionStatus?: 'ok' | 'failed' | null;
}

const MAX_LISTED_DOCUMENTS = 20;
/** Images get their own budget so a photo-heavy library cannot push the
 *  documents out of the prompt (documents first, then images). */
const MAX_LISTED_IMAGES = 20;

/**
 * The caller's persisted non-table uploads (PDFs, Word docs, … plus
 * images) — the files `loadUploadsCatalog` deliberately leaves out (it
 * only covers queryable tables), which is why "summarize this file"
 * follow-ups used to see nothing. Newest first per type (documents, then
 * images), expired and ephemeral rows excluded. Never throws for a missing
 * table (older test harnesses); DB outages propagate like every handler's.
 */
export async function listUploadDocuments(env: Env, ctx: Identity): Promise<UploadDocument[]> {
  // Saved uploads never expire, so no expiry predicate here (ephemeral
  // rows never reach this list — is_ephemeral = 0 is required).
  let docs: Array<{ id: string; name: string; mime: string; size_bytes: number }>;
  try {
    const result = await env.DB.prepare(
      `SELECT id, name, mime, size_bytes FROM agent_uploads
        WHERE org_id IN (?, ?) AND user_id = ? AND kind = ? AND is_ephemeral = 0
        ORDER BY created_at DESC LIMIT ?`
    )
      .bind(...uploadOwnerOrgIds(ctx), ctx.sub, 'document', MAX_LISTED_DOCUMENTS)
      .all<{ id: string; name: string; mime: string; size_bytes: number }>();
    docs = result.results;
  } catch {
    return [];
  }
  // Images resolve by name in read_upload_document, so they belong in the
  // same list; caption health rides along so the prompt can flag
  // unusable ones. A missing documents table (old harnesses) degrades to
  // documents-only via the same catch shape as above.
  let images: Array<{ id: string; name: string; mime: string; size_bytes: number; captionStatus: string | null }> = [];
  try {
    const result = await env.DB.prepare(
      `SELECT u.id, u.name, u.mime, u.size_bytes, d.caption_status AS captionStatus
         FROM agent_uploads u
         LEFT JOIN documents d ON d.file_id = u.id AND d.org_id = u.org_id
        WHERE u.org_id IN (?, ?) AND u.user_id = ? AND u.kind = ? AND u.is_ephemeral = 0
        ORDER BY u.created_at DESC LIMIT ?`
    )
      .bind(...uploadOwnerOrgIds(ctx), ctx.sub, 'image', MAX_LISTED_IMAGES)
      .all<{ id: string; name: string; mime: string; size_bytes: number; captionStatus: string | null }>();
    images = result.results;
  } catch {
    images = [];
  }
  return [
    ...docs.map((row) => ({
      fileId: row.id,
      name: row.name,
      mime: row.mime,
      sizeBytes: row.size_bytes,
      kind: 'document' as const
    })),
    ...images.map((row) => ({
      fileId: row.id,
      name: row.name,
      mime: row.mime,
      sizeBytes: row.size_bytes,
      kind: 'image' as const,
      captionStatus: row.captionStatus === 'failed' ? ('failed' as const) : ('ok' as const)
    }))
  ];
}

function formatBytes(sizeBytes: number): string {
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) return 'unknown size';
  if (sizeBytes < 1024) return `${sizeBytes} B`;
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)} KB`;
  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Prompt paragraph listing the caller's uploaded documents so the model can
 * offer (and, via `read_upload_document`, perform) reading them by name —
 * no re-attachment needed across turns. Empty string when there are none.
 */
export function buildUploadDocumentsSection(documents: UploadDocument[]): string {
  if (!documents.length) return '';
  const lines = documents.map((doc) => {
    const base = `- "${doc.name}" (${doc.kind === 'image' ? 'image' : doc.mime || 'unknown type'}, ${formatBytes(doc.sizeBytes)})`;
    if (doc.kind === 'image' && doc.captionStatus === 'failed') {
      return `${base} — no usable description (caption failed)`;
    }
    return base;
  });
  return [
    '## Uploaded documents and images (previously uploaded files)',
    'These files are NOT queryable tables — read one with the `read_upload_document` tool by passing its exact file name (or fileId). Do not guess at their contents; if the user references an uploaded file by name, read it first. Images listed here resolve to their auto-generated description plus visible text, not the raw pixels — that rule covers PREVIOUS uploads only. Image(s) attached to the CURRENT turn are passed as full-resolution pixels instead (listed under "Attached files (this turn)" above when present): trust what you see in them, and never treat an earlier pixel-based description as fabricated just because a caption summary is coarser.',
    ...lines
  ].join('\n');
}

/**
 * Legacy ownership/expiry gate for the `read_upload_document` alias (P2):
 * same owner lookup + expiry refusal + error strings as before, without
 * reading any text. The alias runs this first (preserving the old reject
 * contract), then serves content through the shared read_file path.
 */
export async function verifyUploadFileAccess(
  env: Env,
  ctx: Identity,
  input: { fileId?: string; name?: string }
): Promise<{ id: string; name: string; mime: string; size_bytes: number; storage_key: string; expires_at: string; is_ephemeral: number | null }> {
  const fileId = typeof input.fileId === 'string' && input.fileId.trim() ? input.fileId.trim() : undefined;
  const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim() : undefined;
  if (!fileId && !name) {
    throw new Error('Provide fileId or the uploaded file name — never fabricate an id.');
  }
  let row: { id: string; name: string; mime: string; size_bytes: number; storage_key: string; expires_at: string; is_ephemeral: number | null } | null = null;
  if (fileId) {
    row = await env.DB.prepare(
      'SELECT id, name, mime, size_bytes, storage_key, expires_at, is_ephemeral FROM agent_uploads WHERE id = ? AND org_id IN (?, ?) AND user_id = ?'
    )
      .bind(fileId, ...uploadOwnerOrgIds(ctx), ctx.sub)
      .first<{ id: string; name: string; mime: string; size_bytes: number; storage_key: string; expires_at: string; is_ephemeral: number | null }>();
    if (!row) throw new Error('No uploaded file with that id. List names via the prompt section — do not guess ids.');
  } else {
    const candidates = await env.DB.prepare(
      `SELECT id, name, mime, size_bytes, storage_key, expires_at, is_ephemeral FROM agent_uploads
        WHERE org_id IN (?, ?) AND user_id = ? AND (kind = ? OR kind = ?) AND is_ephemeral = 0
        ORDER BY created_at DESC LIMIT 50`
    )
      .bind(...uploadOwnerOrgIds(ctx), ctx.sub, 'document', 'image')
      .all<{ id: string; name: string; mime: string; size_bytes: number; storage_key: string; expires_at: string; is_ephemeral: number | null }>();
    const lowered = (name as string).toLowerCase();
    const exact = candidates.results.filter((c) => c.name.toLowerCase() === lowered);
    const pool = exact.length > 0 ? exact : candidates.results.filter((c) => c.name.toLowerCase().includes(lowered));
    if (pool.length === 0) {
      throw new Error(`No uploaded file matches "${name}". Ask the user to confirm the file name or re-attach it.`);
    }
    if (pool.length > 1) {
      throw new Error(
        `Multiple uploaded files match "${name}": ${pool.map((c) => `"${c.name}"`).join(', ')}. Ask the user which one to read.`
      );
    }
    row = pool[0]!;
  }
  if ((row.is_ephemeral ?? 0) !== 0 && Number.isFinite(Date.parse(row.expires_at)) && Date.parse(row.expires_at) <= Date.now()) {
    throw new Error(`"${row.name}" has expired. Ask the user to re-upload it.`);
  }
  return row;
}

/**
 * Read one persisted upload by fileId or (exact, else case-insensitive
 * substring) file name. Same ownership/expiry rules as the turn-attachment
 * verifier (own uploads only, expired rows refuse), same text pipeline
 * (connector parse → capped inline text, binary garbage refuses). Images
 * resolve by name too — a ready image serves its stored caption via the
 * same cache below. Used by the `read_upload_document` agent tool.
 */
export async function readUploadDocument(
  env: Env,
  ctx: Identity,
  input: { fileId?: string; name?: string }
): Promise<{ fileId: string; name: string; mime: string; text: string; truncatedChars: number; engine: string }> {
  const row = await verifyUploadFileAccess(env, ctx, input);
  // Fast path: already indexed — serve the stored parsed.md from MinIO
  // (seconds) instead of re-running docling (minutes). Falls through to the
  // live parse below when there is no ready row, no artifact, or the read
  // fails for any reason.
  const cached = await readCachedParsedMarkdown(env, ctx, row.id);
  if (cached) return cached;
  // Caption-failed images have no description to serve and no parse path
  // that can produce one (binary pixels are not text) — say so explicitly
  // instead of the generic binary-garbage refusal below.
  if ((row.mime || '').split(';')[0].trim().toLowerCase().startsWith('image/')) {
    const caption = await env.DB.prepare(
      'SELECT caption_status AS captionStatus, caption_error AS captionError FROM documents WHERE file_id = ? AND org_id IN (?, ?) AND user_id = ?'
    )
      .bind(row.id, ...uploadOwnerOrgIds(ctx), ctx.sub)
      .first<{ captionStatus: string | null; captionError: string | null }>()
      .catch(() => null);
    if (caption?.captionStatus === 'failed') {
      const reason = caption.captionError ? ` ${caption.captionError}` : '';
      const text =
        `"${row.name}" is an image with no usable description: captioning failed.${reason} ` +
        `If the user attaches this image in the current conversation it can be viewed directly.`;
      return { fileId: row.id, name: row.name, mime: row.mime, text, truncatedChars: 0, engine: 'caption-unavailable' };
    }
  }
  const { text, truncatedChars, engine } = await fetchAttachmentDocText(env, {
    fileId: row.id,
    name: row.name,
    mime: row.mime,
    kind: 'document',
    sizeBytes: row.size_bytes,
    storageKey: row.storage_key,
    schemaJson: null,
    pages: null
  });
  return { fileId: row.id, name: row.name, mime: row.mime, text, truncatedChars, engine };
}

/**
 * Serve an already-indexed document's stored parsed.md (exported for tests).
 * Returns null when there is nothing usable cached — the caller then falls
 * back to live parsing. Never throws.
 */
export async function readCachedParsedMarkdown(
  env: Env,
  ctx: Identity,
  fileId: string
): Promise<{ fileId: string; name: string; mime: string; text: string; truncatedChars: number; engine: string } | null> {
  try {
    const doc = await env.DB.prepare(
      `SELECT d.parsed_md_uri AS parsedMdUri, d.parser_version AS parserVersion,
              u.name, u.mime
         FROM documents d
         JOIN agent_uploads u ON u.id = d.file_id AND u.org_id = d.org_id
        WHERE d.file_id = ? AND d.org_id IN (?, ?) AND d.user_id = ? AND d.status = ?`
    )
      .bind(fileId, ...uploadOwnerOrgIds(ctx), ctx.sub, 'ready')
      .first<{ parsedMdUri: string | null; parserVersion: string | null; name: string; mime: string }>();
    if (!doc?.parsedMdUri) return null;
    const key = doc.parsedMdUri.replace(/^s3:\/\/[^/]+\//, '');
    if (!key) return null;
    const bytes = await readAttachmentBytes(env, key);
    const raw = cleanMarkdownText(new TextDecoder().decode(bytes)).replace(/\s+$/, '');
    if (!raw.trim() || isBinaryGarbageText(raw)) return null;
    const engine = doc.parserVersion ? `${doc.parserVersion} (cached)` : 'cached';
    if (raw.length > ATTACHMENT_DOC_TEXT_CAP) {
      const dropped = raw.length - ATTACHMENT_DOC_TEXT_CAP;
      return {
        fileId,
        name: doc.name,
        mime: doc.mime,
        text: `${raw.slice(0, ATTACHMENT_DOC_TEXT_CAP)}…[truncated ${dropped} chars]`,
        truncatedChars: dropped,
        engine
      };
    }
    return { fileId, name: doc.name, mime: doc.mime, text: raw, truncatedChars: 0, engine };
  } catch {
    return null;
  }
}

/**
 * Agent-tool entry for `read_upload_document`: read one persisted upload
 * document by fileId or file name. Needs no data connection (MinIO + catalog
 * only), so tools.ts dispatches it before connection resolution and binds it
 * in file-only mode. Returns the capped text for the model; the tool-call
 * audit row keeps its standard 1000-char summary.
 */
export async function runReadUploadDocument(
  env: Env,
  ctx: Identity,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const fileId = typeof args.fileId === 'string' ? args.fileId : undefined;
  const name = typeof args.name === 'string' ? args.name : undefined;
  const doc = await readUploadDocument(env, ctx, { fileId, name });
  return {
    file: { fileId: doc.fileId, name: doc.name, mime: doc.mime, engine: doc.engine },
    text: doc.text,
    truncatedChars: doc.truncatedChars,
    announcement: `Read "${doc.name}" via ${doc.engine} (${doc.text.length.toLocaleString()} chars${doc.truncatedChars > 0 ? `, ${doc.truncatedChars.toLocaleString()} chars truncated` : ''}). Summarize it from this text — do not guess beyond it.`
  };
}

export interface KnowledgeHit {
  documentTitle: string;
  fileId: string;
  /** Source MIME (image/* for captioned images) — lets callers render thumbnails/links. */
  mime: string | null;
  headingPath: string | null;
  content: string;
  /** 0..1 cosine-ish relevance (vector order); reranked score when rerank ran. */
  score: number;
  reranked: boolean;
}

/**
 * True when the caller has at least one searchable chunk (ready document
 * with a non-NULL embedding). Gates the "Knowledge base" prompt hint so
 * unindexed-only callers never see a tool that can only return empty hits.
 */
export async function hasIndexedDocuments(env: Env, ctx: Identity): Promise<boolean> {
  try {
    const orgs = uploadOwnerOrgIds(ctx);
    const row = await env.DB.prepare(
      `SELECT 1 AS one FROM document_chunks c
         JOIN documents d ON d.id = c.document_id
        WHERE c.org_id IN (?, ?) AND d.user_id = ? AND d.status = ?
          AND c.embedding IS NOT NULL LIMIT 1`
    )
      .bind(orgs[0], orgs[1], ctx.sub, 'ready')
      .first<{ one: number }>();
    return !!row;
  } catch {
    return false;
  }
}

const SEARCH_DEFAULT_TOP_K = 5;
const SEARCH_MAX_TOP_K = 10;
/** Vector candidates fetched before rerank (rerank needs a pool to choose from). */
const SEARCH_RERANK_POOL_MULTIPLE = 3;

/**
 * Semantic search over the caller's indexed document chunks (P1 retrieval).
 * Embeds the query, takes the nearest vectors restricted to the caller's own
 * ready documents, then reranks (best-effort, vector order kept on failure).
 * Scope: org_id + owning user — the same per-user rule as every uploads
 * branch. Unembedded or non-ready rows never surface.
 */
export async function searchKnowledge(
  env: Env,
  ctx: Identity,
  input: { query: string; topK?: number; documentId?: string; rerank?: boolean }
): Promise<{ hits: KnowledgeHit[] }> {
  const query = input.query.trim();
  if (!query) throw new Error('query is required.');
  const topK = Math.min(Math.max(Math.floor(input.topK ?? SEARCH_DEFAULT_TOP_K), 1), SEARCH_MAX_TOP_K);
  const [queryVector] = await embedTexts(env, [query]);
  const poolSize = topK * SEARCH_RERANK_POOL_MULTIPLE;
  const rows = await env.DB.prepare(
    `SELECT c.content, c.heading_path AS headingPath, d.title AS documentTitle,
            d.file_id AS fileId, d.mime AS mime,
            (c.embedding <=> CAST(? AS VECTOR)) AS distance
       FROM document_chunks c
       JOIN documents d ON d.id = c.document_id
       JOIN agent_uploads u ON u.id = d.file_id AND u.org_id = d.org_id
      WHERE c.org_id IN (?, ?) AND d.user_id = ? AND d.status = ?
        AND c.embedding IS NOT NULL AND u.is_ephemeral = 0
        ${input.documentId ? 'AND c.document_id = ?' : ''}
      ORDER BY distance LIMIT ?`
  )
    .bind(
      formatVectorParam(queryVector!),
      ...uploadOwnerOrgIds(ctx),
      ctx.sub,
      'ready',
      ...(input.documentId ? [input.documentId] : []),
      poolSize
    )
    .all<{
      content: string;
      headingPath: string | null;
      documentTitle: string;
      fileId: string;
      mime: string | null;
      distance: number;
    }>();
  const candidates = rows.results.map((row) => ({
    documentTitle: row.documentTitle,
    fileId: row.fileId,
    mime: row.mime ?? null,
    headingPath: row.headingPath,
    content: row.content,
    score: Math.max(0, Math.min(1, 1 - Number(row.distance) / 2)),
    reranked: false
  }));
  const top = candidates.slice(0, topK);
  if (input.rerank === false || top.length === 0) return { hits: top };
  const reranked = await rerankPairs(
    env,
    query,
    candidates.map((hit) => hit.content)
  );
  if (!reranked) return { hits: top };
  const byIndex = new Map(reranked.map((entry) => [entry.index, entry.score]));
  return {
    hits: candidates
      .map((hit, index) => ({
        ...hit,
        score: byIndex.get(index) ?? hit.score,
        reranked: byIndex.has(index)
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, topK)
  };
}

/**
 * Agent-tool entry for `search_knowledge`: semantic search over indexed
 * uploads. Connection-free (pgvector + Workers AI only) — same dispatch as
 * `read_upload_document`, bound in file-only mode. The full hit texts ship
 * to the model; the audit row keeps its standard 1000-char summary.
 */
/**
 * Agent-tool entry for `list_knowledge_documents`: enumerate the caller's
 * uploaded documents/images (any org scope they own), newest first,
 * including not-yet-indexed rows so mid-conversation uploads are visible
 * immediately. Read-only; caller-owned only.
 */
export async function runListKnowledgeDocuments(
  env: Env,
  ctx: Identity,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const limit = typeof args.limit === 'number' ? args.limit : undefined;
  const kind = args.kind === 'document' || args.kind === 'image' ? args.kind : undefined;
  const { documents } = await listKnowledgeDocuments(env, ctx, { limit, kind });
  return {
    documents,
    announcement:
      documents.length === 0
        ? 'No uploaded documents or images found. If the user just uploaded a file, it may still be parsing — ask them to confirm the file name or re-attach it.'
        : `Found ${documents.length} uploaded document${documents.length === 1 ? '' : 's'}. Read one by name with read_upload_document, or search within with search_knowledge.`
  };
}

export async function runSearchKnowledge(
  env: Env,
  ctx: Identity,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const query = typeof args.query === 'string' ? args.query : '';
  const topK = typeof args.topK === 'number' ? args.topK : undefined;
  const documentId = typeof args.documentId === 'string' ? args.documentId : undefined;
  const { hits } = await searchKnowledge(env, ctx, { query, topK, documentId });
  return {
    hits,
    announcement:
      hits.length === 0
        ? 'No indexed passages matched. Indexed documents can be listed from the "Uploaded documents" section; unindexed files need indexing first.'
        : `Found ${hits.length} relevant passage${hits.length === 1 ? '' : 's'}. Answer from these passages and cite the document title${hits[0]!.headingPath ? ' and section' : ''} — do not guess beyond them.`
  };
}
