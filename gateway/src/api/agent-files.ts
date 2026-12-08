import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Readable } from 'node:stream';
import { requireMfaComplianceForActiveOrg } from '../auth/mfa-enforcement';
import { DEFAULT_CONNECTOR_URL, headersFn } from '../connectors/connector';
import { failure, json } from '../lib/http';
import { checkQuotaExceeded } from './org-billing';
import { workersAiToken } from '../lib/embeddings';
import type { Env, Identity } from '../types';
import { uploadOwnerOrgIds } from './upload-scope';
import { digestTextKey, enqueueFileDigest } from '../agents/file-digest';

// Composer file storage (plan 006). Objects live in MinIO; this module is
// the ownership + metadata index over the `agent_uploads` table. Every
// handler starts with the MFA guard and scopes ALL queries by org+user,
// mirroring handleAgentThreads (src/api/agent.ts).

export const AGENT_FILE_BUCKET_FALLBACK = 'chainlake-agent-files';
export const DEFAULT_UPLOAD_MAX_BYTES = 26214400;
export const DEFAULT_TRANSCRIBE_MAX_BYTES = 10485760;
/**
 * Ephemeral upload lifetime: sliding 30d of inactivity (refreshed on every
 * turn/preview that touches the file), hard-capped at 90d after creation.
 * Saved (is_ephemeral=0) uploads never expire — the purge only claims
 * ephemeral rows, and reads treat saved rows as unexpired (see the
 * `OR is_ephemeral = 0` guards on the expiry filters). Replaces the old
 * flat UPLOAD_RETENTION_DAYS=365.
 */
export const EPHEMERAL_SLIDING_DAYS = 30;
export const EPHEMERAL_MAX_DAYS = 90;
/** Stored expiry for saved files — far-future sentinel, never reached. */
export const NEVER_EXPIRES_AT = '9999-12-31T00:00:00.000Z';
const DAY_MS = 24 * 60 * 60 * 1000;

/** Expiry for a fresh ephemeral upload (created == now, so the cap never binds). */
export function ephemeralExpiryIso(nowMs: number, createdAtMs: number): string {
  return new Date(
    Math.min(nowMs + EPHEMERAL_SLIDING_DAYS * DAY_MS, createdAtMs + EPHEMERAL_MAX_DAYS * DAY_MS)
  ).toISOString();
}

/** Slide an ephemeral upload's expiry on use/preview; identity on saved rows. */
export function slideEphemeralExpiry(createdAt: string, nowMs = Date.now()): string {
  const createdAtMs = Date.parse(createdAt);
  if (!Number.isFinite(createdAtMs)) return new Date(nowMs + EPHEMERAL_SLIDING_DAYS * DAY_MS).toISOString();
  return ephemeralExpiryIso(nowMs, createdAtMs);
}

const IMAGE_UPLOAD_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const AUDIO_UPLOAD_MIMES = new Set(['audio/webm', 'audio/mp4', 'audio/mpeg', 'audio/ogg']);
// Transcribe accepts the upload set plus M4A (voice memos); WAV/FLAC stay
// out — Whisper via the gateway charges per second and the voice button
// records WebM/MP4 in practice.
const TRANSCRIBE_AUDIO_MIMES = new Set([...AUDIO_UPLOAD_MIMES, 'audio/x-m4a']);
const WHISPER_MODEL = '@cf/openai/whisper';
const DOCUMENT_UPLOAD_MIMES = new Set([
  'application/pdf',
  'application/msword',
  'application/vnd.ms-excel'
]);

export function normalizeMime(raw: string): string {
  // Browsers append codec/charset params (e.g. MediaRecorder's
  // `audio/webm;codecs=opus`; Bun's File adds `;charset=utf-8` to text/*).
  // Matching and storage always use the bare type.
  const bare = raw.split(';')[0]?.trim().toLowerCase() ?? '';
  return bare || 'application/octet-stream';
}

export function isHeicMime(mime: string): boolean {
  return mime === 'image/heic' || mime === 'image/heif';
}

export function isAllowedUploadMime(mime: string): boolean {
  if (!mime) return false;
  if (isHeicMime(mime)) return false;
  if (IMAGE_UPLOAD_MIMES.has(mime)) return true;
  if (AUDIO_UPLOAD_MIMES.has(mime)) return true;
  if (DOCUMENT_UPLOAD_MIMES.has(mime)) return true;
  if (mime.startsWith('text/')) return true;
  if (mime.startsWith('application/vnd.openxmlformats-')) return true;
  return false;
}

export type AgentFileKind = 'image' | 'document' | 'table' | 'audio' | 'other';

export function classifyUploadKind(mime: string): AgentFileKind {
  if (mime === 'text/csv') return 'table';
  if (mime === 'application/vnd.ms-excel') return 'table';
  if (mime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') return 'table';
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('audio/')) return 'audio';
  return 'document';
}

export function sanitizeFileName(name: string): string {
  const base = name.split('/').pop()?.split('\\').pop() ?? '';
  // Unicode-aware: CJK (and other language) letters survive in the display
  // name — the old ASCII-only class turned "上海市社会保险….pdf" into
  // "_….pdf". Path traversal is still stripped (slashes are cut above,
  // dot-runs collapsed below); control characters are removed explicitly
  // since \p{L} does not cover them.
  const cleaned = base
    .replace(/\.\.+/g, '_')
    .replace(/[^\p{L}\p{N}.\-()\[\] ]+/gu, '_')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F]+/g, '_')
    .trim();
  return cleaned || 'file';
}

/**
 * ASCII-only sibling for S3 object keys. DuckDB's httpfs `read_blob` and
 * the uploads-URI allowlist match on the raw key text, so non-ASCII bytes
 * in keys risk connector-side failures — the human-readable `name` column
 * keeps the Unicode form, the key does not. byte-identical to the old
 * `sanitizeFileName` for ASCII input, so existing key shapes are unchanged.
 */
export function storageKeySegment(name: string): string {
  const base = name.split('/').pop()?.split('\\').pop() ?? '';
  const cleaned = base
    .replace(/\.\.+/g, '_')
    .replace(/[^\w.\-()\[\] ]+/g, '_')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F]+/g, '_')
    .trim();
  return cleaned || 'file';
}

// Plan 010: stable per-org table identity for uploads. Lowercase, strip the
// extension, map every non-[a-z0-9] run to '_', trim leading/trailing
// underscores, fall back to 'upload', cap at 64 chars. NOTE: this is
// ASCII-divergent by design — non-ASCII names (e.g. CJK '报表.xlsx') collapse
// to the 'upload' fallback rather than attempting transliteration, so two
// distinct CJK names share one slug (same dedupe behavior as any other name
// collision under this scheme). The SQL backfill in migrations-pg/0001_init.sql
// mirrors this but keeps '' verbatim (no fallback) so pre-existing CJK dupes
// fail loudly at index creation instead of silently merging.
export function tableSlugFor(name: string): string {
  const base = name.split('/').pop()?.split('\\').pop() ?? name;
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const slug = stem.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return (slug || 'upload').slice(0, 64);
}

/**
 * F1 (post-review): single source of truth for every S3 key derived from
 * an upload. documents.ts builds docling/parsed/preview/caption keys with
 * these helpers (instead of hand-rolled template strings) so the delete
 * and purge paths can never drift from the write paths.
 */
export function uploadDerivedPrefix(orgId: string, fileName: string): string {
  return `derived/${orgId}/${tableSlugFor(fileName)}`;
}

export function doclingResultKey(orgId: string, fileName: string, ocr: boolean): string {
  return `${uploadDerivedPrefix(orgId, fileName)}/docling-result${ocr ? '-ocr' : ''}.json`;
}

export function parsedJsonKey(orgId: string, fileName: string): string {
  return `${uploadDerivedPrefix(orgId, fileName)}/parsed.json`;
}

export function parsedMdKey(orgId: string, fileName: string): string {
  return `${uploadDerivedPrefix(orgId, fileName)}/parsed.md`;
}

export function previewPdfKey(orgId: string, fileName: string): string {
  return `${uploadDerivedPrefix(orgId, fileName)}/preview.pdf`;
}

export function captionMdKey(orgId: string, fileName: string): string {
  return `${uploadDerivedPrefix(orgId, fileName)}/caption.md`;
}

export interface UploadDerivedKeys {
  /** Slug scope shared with same-org/same-name uploads. */
  slug: string;
  /** Per-file keys (uuid storage path, fileId-scoped text) — always safe. */
  exclusive: string[];
  /** Slug-scoped keys — delete only when unreferenced (see below). */
  shared: string[];
}

/**
 * F1 (post-review): every S3 key derived from an upload, split by
 * ownership. `exclusive` keys belong to exactly one file row (delete
 * unconditionally); `shared` keys live under the name slug and may still
 * serve another live upload with the same slug (delete only after
 * `slugReferencedByOthers` returns false).
 */
export function collectUploadDerivedKeys(
  orgId: string,
  upload: { id: string; name: string; storage_key: string; schema_json: string | null },
  docUris: (string | null | undefined)[]
): UploadDerivedKeys {
  const slug = tableSlugFor(upload.name);
  const exclusive = [upload.storage_key, digestTextKey(orgId, upload.id)];
  const shared: string[] = [];
  for (const sheet of sheetsFromSchemaJson(upload.schema_json)) {
    if (typeof sheet.derivedKey === 'string' && sheet.derivedKey) shared.push(sheet.derivedKey);
  }
  shared.push(doclingResultKey(orgId, upload.name, false), doclingResultKey(orgId, upload.name, true));
  // Canonical per-slug artifacts (same constructors as the writers in
  // documents.ts): parsed.json/md, preview.pdf, caption.md. Extra URIs
  // recorded on documents rows (custom prefixes) ride along via docUris.
  shared.push(parsedJsonKey(orgId, upload.name), parsedMdKey(orgId, upload.name), previewPdfKey(orgId, upload.name), captionMdKey(orgId, upload.name));
  for (const uri of docUris) {
    const key = typeof uri === 'string' ? uri.replace(/^s3:\/\/[^/]+\//, '') : '';
    if (key) shared.push(key);
  }
  return { slug, exclusive, shared };
}

/**
 * True when another live upload in the same org maps to `slug`
 * (same table_slug, or same tableSlugFor(name) for rows without one).
 * Slug-scoped derived objects must be kept while this returns true.
 */
export async function slugReferencedByOthers(
  env: Env,
  orgId: string,
  slug: string,
  excludeIds: string[]
): Promise<boolean> {
  const rows = await env.DB.prepare(
    'SELECT id, name, table_slug AS tableSlug FROM agent_uploads WHERE org_id = ?'
  )
    .bind(orgId)
    .all<{ id: string; name: string; tableSlug: string | null }>();
  const excluded = new Set(excludeIds);
  for (const row of rows.results) {
    if (excluded.has(row.id)) continue;
    if (row.tableSlug === slug || tableSlugFor(row.name) === slug) return true;
  }
  return false;
}

/** Delete keys, ignoring missing objects; other S3 errors propagate. */
export async function deleteDerivedKeysIgnoringMissing(env: Env, keys: string[]): Promise<void> {
  for (const key of keys) {
    try {
      await s3For(env).send(new DeleteObjectCommand({ Bucket: bucketFor(env), Key: key }));
    } catch (error) {
      if (!isNotFoundError(error)) throw error;
    }
  }
}

export interface BindingRow {
  id: string;
  org_id: string;
  file_id: string;
  status: 'active' | 'removed';
  created_by: string;
  created_at: string;
  updated_at: string;
}

/**
 * Idempotent knowledge-binding intent marker. No-op when an active binding
 * already exists; reactivates a removed one. Callers: knowledge upload
 * (autoIndex), save, reindex, web ingest, explicit bind.
 */
export async function ensureBinding(
  env: Env,
  orgId: string,
  fileId: string,
  actorId: string
): Promise<void> {
  const now = new Date().toISOString();
  const existing = await env.DB.prepare(
    'SELECT id, status FROM knowledge_bindings WHERE org_id = ? AND file_id = ?'
  )
    .bind(orgId, fileId)
    .first<{ id: string; status: string }>();
  if (existing) {
    if (existing.status !== 'active') {
      await env.DB.prepare('UPDATE knowledge_bindings SET status = ?, updated_at = ? WHERE id = ?')
        .bind('active', now, existing.id)
        .run();
    }
    return;
  }
  await env.DB.prepare(
    `INSERT INTO knowledge_bindings (id, org_id, file_id, status, created_by, created_at, updated_at)
     VALUES (?, ?, ?, 'active', ?, ?, ?)`
  )
    .bind(crypto.randomUUID(), orgId, fileId, actorId, now, now)
    .run();
}

export async function getBinding(
  env: Env,
  orgId: string,
  fileId: string
): Promise<BindingRow | null> {
  return env.DB.prepare('SELECT * FROM knowledge_bindings WHERE org_id = ? AND file_id = ? LIMIT 1')
    .bind(orgId, fileId)
    .first<BindingRow>();
}

export function uploadMaxBytes(env: Env): number {
  const parsed = Number.parseInt(env.AGENT_UPLOAD_MAX_BYTES ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_UPLOAD_MAX_BYTES;
}

export function transcribeMaxBytes(env: Env): number {
  const parsed = Number.parseInt(env.AGENT_TRANSCRIBE_MAX_BYTES ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_TRANSCRIBE_MAX_BYTES;
}

// Plan 009 (P3): per-sheet table metadata assembled gateway-side from
// connector `/files/parse` (CSV → single entry keyed by file stem;
// XLSX → first-sheet schema + one call per remaining sheet name).
export interface AgentFileSheet {
  name: string;
  columns: string[];
  rowCount: number;
  previewRows: unknown[][];
  derivedKey: string | null;
  /** Phase 2: user-editable column descriptions (help the Agent read fields). */
  descriptions?: Record<string, string>;
}

/** Coerce one descriptions map (PATCH input or stored JSON) to a clean record. */
export function cleanDescriptions(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [key, description] of Object.entries(value as Record<string, unknown>)) {
    if (typeof description !== 'string') continue;
    const clean = description.trim().slice(0, 500);
    if (key && clean) out[key.slice(0, 128)] = clean;
    if (Object.keys(out).length >= 100) break;
  }
  return out;
}

const MAX_PARSE_SHEETS = 20;

/** Stored sample cap per sheet: 5 rows x 20 cols, 200 chars per cell.
 * Enough for the prompt table summary and the UI fallback preview (the
 * Knowledge drawer prefers a live 100-row sample when available); keeps
 * schema_json small since preview rows otherwise ride every history load
 * and every system prompt. */
const PREVIEW_STORE_MAX_ROWS = 5;
const PREVIEW_STORE_MAX_COLS = 20;
const PREVIEW_STORE_CELL_CHARS = 200;

function capStoredPreviewRows(rows: unknown[][]): unknown[][] {
  return rows.slice(0, PREVIEW_STORE_MAX_ROWS).map((row) => {
    const cells = Array.isArray(row) ? row : [];
    return cells.slice(0, PREVIEW_STORE_MAX_COLS).map((cell) =>
      typeof cell === 'string' && cell.length > PREVIEW_STORE_CELL_CHARS
        ? `${cell.slice(0, PREVIEW_STORE_CELL_CHARS)}…`
        : cell
    );
  });
}

function fileStemMinusExtension(name: string): string {
  const base = name.split('/').pop()?.split('\\').pop() ?? name;
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  return stem || 'file';
}

async function callConnectorParse(
  env: Env,
  bucket: string,
  key: string,
  mime: string,
  sheet?: string,
  derivedPrefix?: string
): Promise<Record<string, unknown>> {
  const baseUrl = env.CONNECTOR_ORIGIN || DEFAULT_CONNECTOR_URL;
  const response = await fetch(`${baseUrl}/files/parse`, {
    method: 'POST',
    headers: headersFn(env),
    body: JSON.stringify({
      bucket,
      key,
      mime,
      ...(sheet !== undefined ? { sheet } : {}),
      ...(derivedPrefix !== undefined ? { derivedPrefix } : {})
    }),
    signal: AbortSignal.timeout(60000)
  });
  if (!response.ok) throw new Error(`Connector /files/parse failed (${response.status}).`);
  return (await response.json()) as Record<string, unknown>;
}

function toSheetEntry(name: string, parsed: Record<string, unknown>): AgentFileSheet {
  return {
    name,
    columns: Array.isArray(parsed.columns) ? (parsed.columns as unknown[]).map(String) : [],
    rowCount: typeof parsed.row_count === 'number' ? parsed.row_count : 0,
    previewRows: Array.isArray(parsed.preview_rows)
      ? capStoredPreviewRows(parsed.preview_rows as unknown[][])
      : [],
    derivedKey: typeof parsed.derived_key === 'string' ? parsed.derived_key : null
  };
}

/** Parse table workbooks at upload (exported for Knowledge table re-index). */
export async function buildTableSheets(
  env: Env,
  bucket: string,
  storageKey: string,
  mime: string,
  fileName: string,
  derivedPrefix?: string
): Promise<{ sheets: AgentFileSheet[]; schemaJson: string | null; sheetsTruncated: boolean }> {
  try {
    const first = await callConnectorParse(env, bucket, storageKey, mime, undefined, derivedPrefix);
    if (first?.kind !== 'table' || !Array.isArray(first?.columns)) throw new Error('Connector parse returned no table.');
    const sheetsMap = first.sheets as unknown;
    if (sheetsMap && typeof sheetsMap === 'object' && !Array.isArray(sheetsMap)) {
      const names = Object.keys(sheetsMap as Record<string, unknown>);
      const primary = typeof first.sheet === 'string' && first.sheet ? (first.sheet as string) : names[0]!;
      if (!primary) throw new Error('Workbook has no readable sheets.');
      const ordered = [primary, ...names.filter((candidate) => candidate !== primary)];
      const capped = ordered.slice(0, MAX_PARSE_SHEETS);
      const sheets: AgentFileSheet[] = [toSheetEntry(primary, first)];
      for (const name of capped.slice(1)) {
        const parsed = await callConnectorParse(env, bucket, storageKey, mime, name, derivedPrefix);
        sheets.push(toSheetEntry(name, parsed));
      }
      const sheetsTruncated = ordered.length > MAX_PARSE_SHEETS;
      return {
        sheets,
        schemaJson: JSON.stringify(sheetsTruncated ? { sheets, sheetsTruncated: true } : { sheets }),
        sheetsTruncated
      };
    }
    const sheets: AgentFileSheet[] = [toSheetEntry(fileStemMinusExtension(fileName), first)];
    // CSV has no derived key by contract — enforce null even if connector changes.
    sheets[0]!.derivedKey = null;
    return { sheets, schemaJson: JSON.stringify({ sheets }), sheetsTruncated: false };
  } catch (error) {
    console.error('Table parse at upload failed; storing without schema.', error);
    return { sheets: [], schemaJson: null, sheetsTruncated: false };
  }
}

// P2 attachment metadata: document page counts ride in `schema_json`
// (`{"pages": N}`) so no table migration is needed. Tables keep `{sheets}`
// there; both readers tolerate each other's shape and legacy nulls.
export function pagesFromSchemaJson(value: string | null): number | null {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed && typeof parsed === 'object' && typeof (parsed as { pages?: unknown }).pages === 'number') {
      const pages = (parsed as { pages: number }).pages;
      return Number.isFinite(pages) && pages > 0 ? Math.floor(pages) : null;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Best-effort PDF page count from raw bytes. Workers have no PDF parser
 * and the connector only sees documents on the detached index path, never
 * behind the upload request — so count `/Type /Page` objects inline (the
 * standard heuristic, accurate for the producers seen in practice).
 * Returns null when the bytes don't look like a PDF or the count is
 * implausible. Never throws.
 */
export function countPdfPages(bytes: Uint8Array): number | null {
  try {
    if (bytes.length < 5) return null;
    const head = String.fromCharCode(...bytes.subarray(0, 5));
    if (!head.startsWith('%PDF')) return null;
    // Cap the scan: page markers live in the object graph, and huge files
    // would otherwise pay a full latin1 decode on the upload path.
    const SCAN_BYTES = 8 * 1024 * 1024;
    const slice = bytes.subarray(0, Math.min(bytes.length, SCAN_BYTES));
    let text = '';
    // Chunked decode avoids spread-arg stack blowup on large slices.
    for (let i = 0; i < slice.length; i += 65536) {
      text += String.fromCharCode(...slice.subarray(i, i + 65536));
    }
    const matches = text.match(/\/Type\s*\/Page([^s]|$)/g);
    if (!matches) return null;
    const count = matches.length;
    return count >= 1 && count <= 100000 ? count : null;
  } catch {
    return null;
  }
}

export function sheetsTruncatedFromSchemaJson(value: string | null): boolean {
  if (!value) return false;
  try {
    const parsed: unknown = JSON.parse(value);
    return (
      !!parsed &&
      typeof parsed === 'object' &&
      (parsed as { sheetsTruncated?: unknown }).sheetsTruncated === true
    );
  } catch {
    return false;
  }
}

export function sheetsFromSchemaJson(value: string | null): AgentFileSheet[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { sheets?: unknown }).sheets)) {
      const out: AgentFileSheet[] = [];
      for (const entry of (parsed as { sheets: unknown[] }).sheets) {
        if (!entry || typeof entry !== 'object') continue;
        const record = entry as Record<string, unknown>;
        if (typeof record.name !== 'string' || !record.name) continue;
        out.push({
          name: record.name,
          columns: Array.isArray(record.columns) ? (record.columns as unknown[]).map(String) : [],
          rowCount: typeof record.rowCount === 'number' ? record.rowCount : 0,
          previewRows: Array.isArray(record.previewRows) ? (record.previewRows as unknown[][]) : [],
          derivedKey: typeof record.derivedKey === 'string' ? record.derivedKey : null,
          descriptions: cleanDescriptions((record as { descriptions?: unknown }).descriptions)
        });
      }
      return out;
    }
    return [];
  } catch {
    return [];
  }
}

export function isUploadExpired(expiresAt: string, nowMs = Date.now()): boolean {
  return Number.isFinite(Date.parse(expiresAt)) && Date.parse(expiresAt) <= nowMs;
}

// Minimal structural surface of S3Client used here, so tests can inject a
// stub without pulling the real client (sigv4 over fetch is untestable).
export interface S3ClientLike {
  send(command: any): Promise<any>;
}

let testS3Client: S3ClientLike | undefined;

export function __setS3ClientForTests(client: S3ClientLike | undefined): void {
  testS3Client = client;
}

export function s3For(env: Env): S3ClientLike {
  if (testS3Client) return testS3Client;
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

export function bucketFor(env: Env): string {
  return env.MINIO_BUCKET || AGENT_FILE_BUCKET_FALLBACK;
}

function storageConfigured(env: Env): boolean {
  return Boolean(env.MINIO_ENDPOINT && env.MINIO_BUCKET && env.MINIO_ACCESS_KEY && env.MINIO_SECRET_KEY);
}

function toWebBody(body: unknown): BodyInit | null {
  if (body === null || body === undefined) return null;
  if (body instanceof ReadableStream) return body;
  if (body instanceof Blob) return body;
  if (body instanceof ArrayBuffer) return body;
  if (ArrayBuffer.isView(body)) {
    // workers-types' BodyInit has no ArrayBufferView member — copy the view
    // into a freshly-owned ArrayBuffer instead.
    return Uint8Array.from(body as unknown as Uint8Array).buffer;
  }
  if (typeof body === 'string') return body;
  // AWS SDK v3 yields a Node.js Readable (e.g. ChecksumStream) in Bun/Node
  // runtimes — not a web ReadableStream. Convert so Response accepts it.
  if (body instanceof Readable) return Readable.toWeb(body as never) as unknown as BodyInit;
  return null;
}

function isNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as Record<string, unknown>;
  const name = typeof record.name === 'string' ? record.name : '';
  const code = typeof record.Code === 'string' ? (record.Code as string) : '';
  const status = typeof record.$metadata === 'object' && record.$metadata !== null
    ? (record.$metadata as Record<string, unknown>).httpStatusCode
    : undefined;
  return (
    name === 'NotFound' ||
    name === 'NoSuchKey' ||
    code === 'NotFound' ||
    code === 'NoSuchKey' ||
    status === 404
  );
}

interface AgentUploadRow {
  id: string;
  org_id: string;
  user_id: string;
  name: string;
  mime: string;
  size_bytes: number;
  storage_key: string;
  kind: string;
  status: string;
  schema_json: string | null;
  expires_at: string;
  created_at: string;
  is_ephemeral?: number | null;
}

export async function handleAgentFileUpload(env: Env, ctx: Identity, request: Request): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;
  if (!storageConfigured(env)) return failure('File storage is not configured.', 500);

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return failure('Expected multipart form with a file field.', 400);
  }
  const raw = form.get('file');
  if (!raw || typeof (raw as File).arrayBuffer !== 'function') {
    return failure('file is required.', 400);
  }
  const file = raw as File;
  // Usage-based billing: block uploads that would exceed the workspace
  // storage allowance (402 with upgrade hint).
  const quotaBlock = await checkQuotaExceeded(env, ctx.orgId, 'storage', file.size);
  if (quotaBlock) return quotaBlock;
  // Composer uploads default to ephemeral (this-conversation only, hidden
  // from Knowledge); the Knowledge page uses POST /api/knowledge/files
  // (non-ephemeral). An explicit `ephemeral=1/0` field overrides.
  const ephemeralField = form.get('ephemeral');
  const ephemeral = typeof ephemeralField === 'string' ? ephemeralField === '1' : true;
  const sourceField = form.get('source');
  // Form uploads stay restricted to the three user-facing provenances:
  // 'web_ingest' rows are programmatic only (minted by the web-ingestion
  // handlers in src/api/web-ingestion.ts) so a form client can never forge
  // scraped-content provenance onto an arbitrary upload.
  const source: UploadSource =
    sourceField === 'knowledge_page' || sourceField === 'agent_conversation' || sourceField === 'api'
      ? sourceField
      : 'agent_conversation';
  const stored = await storeSingleUpload(env, ctx, file, { source, ephemeral });
  if (!stored.ok) return stored.response;

  return json({ success: true, data: stored.data }, 201);
}

/** Upload provenance (Details tab "Source"). Legacy rows read 'api'. 'web_ingest'
 *  marks rows minted from scraped web content (Plan 009) — programmatic only,
 *  never accepted from the multipart form above. */
export type UploadSource = 'knowledge_page' | 'agent_conversation' | 'api' | 'web_ingest';

export interface StoredUpload {
  id: string;
  name: string;
  mime: string;
  sizeBytes: number;
  kind: string;
  expiresAt: string;
  sheets: AgentFileSheet[];
  sheetsTruncated: boolean;
  expired: boolean;
  pages: number | null;
  isEphemeral: boolean;
  source: UploadSource;
  sha256: string;
}

export interface StoreUploadOpts {
  source: UploadSource;
  ephemeral: boolean;
  /** Volume uploads pass false: store unbound, skip index enqueue. */
  autoIndex?: boolean;
  /** Dedup "replace": store under the existing file's name (same slug → UPSERT overwrites + re-indexes). */
  replaceFileId?: string;
  /** Dedup "keep both": uniquify the name ("name (2).ext") so a separate row is minted. */
  forceNew?: boolean;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as unknown as ArrayBuffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Append " (2)", " (3)", … until the slug is free (dedup keep-both). */
async function uniquifyName(env: Env, ctx: Identity, name: string): Promise<string> {
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let n = 2; n < 100; n++) {
    const candidate = `${stem} (${n})${ext}`;
    const hit = await env.DB.prepare('SELECT 1 AS one FROM agent_uploads WHERE org_id = ? AND table_slug = ?')
      .bind(ctx.orgId, tableSlugFor(candidate))
      .first<{ one: number }>();
    if (!hit) return candidate;
  }
  return `${stem} (${Date.now()})${ext}`;
}

/**
 * Shared single-file store used by the composer endpoint and the Knowledge
 * multi-upload endpoint. Validates, persists bytes + derived artifacts,
 * UPSERTs the registry row and enqueues indexing. Never throws validation
 * as exceptions — per-file failures return `{ ok: false }` so batch
 * callers can report them inline.
 */
export async function storeSingleUpload(
  env: Env,
  ctx: Identity,
  file: File,
  opts: StoreUploadOpts
): Promise<{ ok: true; data: StoredUpload } | { ok: false; response: Response }> {
  const maxBytes = uploadMaxBytes(env);
  // ClickHouse path (future): large table files that exceed the gateway cap
  // could stream straight to object storage via presigned PUT instead of
  // buffering through the Worker — not implemented here, the 413 stays.
  if (file.size > maxBytes) {
    return {
      ok: false,
      response: json(
        { success: false, error: { message: `File too large (max ${maxBytes} bytes).`, code: 'file_too_large', limitBytes: maxBytes } },
        413
      )
    };
  }
  const mime = normalizeMime(file.type || 'application/octet-stream');
  if (isHeicMime(mime)) {
    return { ok: false, response: failure('HEIC images are not supported; convert to PNG or JPEG first.', 415) };
  }
  if (!isAllowedUploadMime(mime)) {
    return { ok: false, response: failure(`Unsupported file type: ${mime || 'unknown'}.`, 415) };
  }

  const name = sanitizeFileName(file.name || 'file');
  const kind = classifyUploadKind(mime);
  // Dedup decisions from POST /api/knowledge/files/check (Knowledge page).
  // Replace stores under the existing file's name so the slug UPSERT below
  // overwrites that exact row and re-indexes it.
  let effectiveName = name;
  if (opts.replaceFileId) {
    const target = await env.DB.prepare('SELECT name FROM agent_uploads WHERE id = ? AND org_id IN (?, ?) AND user_id = ?')
      .bind(opts.replaceFileId, ...uploadOwnerOrgIds(ctx), ctx.sub)
      .first<{ name: string }>();
    if (!target) return { ok: false, response: failure('Replace target not found.', 404) };
    effectiveName = target.name;
  } else if (opts.forceNew) {
    effectiveName = await uniquifyName(env, ctx, name);
  }
  // Plan 010: stable per-org table identity — same-name re-uploads UPSERT
  // onto the same row. The storage key still mints a fresh uuid per upload
  // (the row keeps the newest object); derived Parquet paths are
  // deterministic per (org, slug) so re-uploads overwrite (Step 2).
  const tableSlug = tableSlugFor(effectiveName);
  const newId = crypto.randomUUID();
  const storageKey = `agent-uploads/${ctx.orgId}/${ctx.sub}/${newId}/${storageKeySegment(effectiveName)}`;
  const now = new Date().toISOString();
  const expiresAt = opts.ephemeral
    ? ephemeralExpiryIso(Date.now(), Date.now())
    : NEVER_EXPIRES_AT;
  const bytes = new Uint8Array(await file.arrayBuffer());
  const sha256 = await sha256Hex(bytes);

  // Stage timing: uploads that wedge server-side (hung S3/PG) otherwise
  // leave no trace — the client just sits at 100%. These lines pinpoint
  // the stage in wrangler tail.
  const uploadStart = Date.now();
  console.log('knowledge upload received', {
    orgId: ctx.orgId,
    name: effectiveName,
    kind,
    sizeBytes: file.size
  });

  try {
    await s3For(env).send(
      new PutObjectCommand({
        Bucket: bucketFor(env),
        Key: storageKey,
        Body: bytes,
        ContentType: mime
      })
    );
  } catch {
    return { ok: false, response: failure('File storage unavailable.', 502) };
  }
  console.log('knowledge upload stored', {
    orgId: ctx.orgId,
    name: effectiveName,
    ms: Date.now() - uploadStart
  });

  // Plan 009: tables are parsed at upload (best-effort, never fails the 201).
  // Plan 010: derived Parquet paths are deterministic per (org, slug) —
  // re-uploads overwrite the same keys instead of minting stem-derived ones.
  let sheets: AgentFileSheet[] = [];
  let schemaJson: string | null = null;
  let sheetsTruncated = false;
  if (kind === 'table') {
    const built = await buildTableSheets(
      env,
      bucketFor(env),
      storageKey,
      mime,
      effectiveName,
      `derived/${ctx.orgId}/${tableSlug}`
    );
    sheets = built.sheets;
    schemaJson = built.schemaJson;
    sheetsTruncated = built.sheetsTruncated;
  }
  // P2: PDF page counts derive inline (instant, no connector round trip on
  // the upload path) and persist in schema_json so the list + history
  // endpoints serve them without a migration. Other document kinds report
  // null until the connector's page_count flows through the index path.
  let pages: number | null = null;
  if (kind === 'document' && mime === 'application/pdf') {
    pages = countPdfPages(bytes);
    if (pages !== null) schemaJson = JSON.stringify({ pages });
  }

  // Plan 010: upload is an UPSERT on (org_id, table_slug) — the row id is
  // stable across same-name re-uploads. Applies to ALL kinds
  // (documents/images too). NOTE on the conflict target: Postgres requires
  // the index predicate (`WHERE table_slug IS NOT NULL`) on the ON CONFLICT
  // clause to match the partial unique index `uq_agent_uploads_org_slug`
  // (migrations-pg/0001_init.sql) — without it the arbiter index is not
  // inferred and the statement fails. No `updated_at` is set: the column
  // does not exist on agent_uploads (created_at is the only timestamp).
  // Ephemeral guard: a Knowledge upload/save (ephemeral=0) always un-hides;
  // a composer re-upload (ephemeral=1) keeps a saved file visible. Same
  // rule carries the provenance source.
  let id: string;
  try {
    const upserted = await env.DB.prepare(
      // Workspace flattening (D6): new uploads default to 'organization'
      // visibility at the code level (the column default stays 'project'
      // until the Batch 5 migration changes it + backfills legacy rows).
      'INSERT INTO agent_uploads (id, org_id, user_id, name, mime, size_bytes, storage_key, table_slug, kind, status, schema_json, expires_at, created_at, source, is_ephemeral, sha256, visibility) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
        'ON CONFLICT (org_id, table_slug) WHERE table_slug IS NOT NULL DO UPDATE SET ' +
        'storage_key = excluded.storage_key, name = excluded.name, mime = excluded.mime, ' +
        'size_bytes = excluded.size_bytes, kind = excluded.kind, status = excluded.status, ' +
        'schema_json = excluded.schema_json, expires_at = excluded.expires_at, sha256 = excluded.sha256, ' +
        // NOTE: bare column names are ambiguous here -- Postgres sees both
        // the target row and the `excluded` pseudo-relation, so unqualified
        // `source`/`is_ephemeral` raise 42P07 `column reference ... is
        // ambiguous` and fail EVERY upload. Qualify with the table name
        // (valid on SQLite too).
        'source = CASE WHEN excluded.is_ephemeral = 0 THEN excluded.source ELSE agent_uploads.source END, ' +
        'is_ephemeral = CASE WHEN excluded.is_ephemeral = 0 THEN 0 ELSE agent_uploads.is_ephemeral END ' +
        'RETURNING id'
    )
      .bind(newId, ctx.orgId, ctx.sub, effectiveName, mime, file.size, storageKey, tableSlug, kind, 'ready', schemaJson, expiresAt, now, opts.source, opts.ephemeral ? 1 : 0, sha256, 'organization')
      .first<{ id: string }>();
    if (!upserted) throw new Error('Upload UPSERT returned no row.');
    id = upserted.id;
    console.log('knowledge upload recorded', {
      orgId: ctx.orgId,
      name: effectiveName,
      ms: Date.now() - uploadStart
    });
  } catch (error) {
    // Log the real cause server-side: the user-facing message below is
    // intentionally generic, and without this the production failure mode
    // (missing column / missing partial unique index / arbiter mismatch)
    // is invisible in wrangler tail.
    console.error('knowledge upload UPSERT failed', {
      orgId: ctx.orgId,
      name: effectiveName,
      tableSlug,
      kind,
      error: error instanceof Error ? error.message : String(error)
    });
    // Best-effort orphan cleanup; the row is the source of truth.
    try {
      await s3For(env).send(new DeleteObjectCommand({ Bucket: bucketFor(env), Key: storageKey }));
    } catch {
      // Ignore — expired-object cleanup (plan 009) also sweeps orphans.
    }
    return { ok: false, response: failure('Could not record upload.', 500) };
  }

  // Knowledge base auto-index: only non-ephemeral uploads enter the RAG
  // index. Ephemeral composer uploads (this-conversation only) are hidden
  // from the Knowledge list and search_knowledge, so indexing them would
  // burn docling CPU + embeddings for vectors nobody can retrieve. The
  // turn path inlines document text live and passes images as pixels, and
  // indexing starts if/when the file is saved (saveKnowledgeFile).
  if (!opts.ephemeral && opts.autoIndex !== false) {
    if (kind === 'document') {
      enqueueDocumentIndex(env, { orgId: ctx.orgId, sub: ctx.sub }, id, effectiveName, mime);
    } else if (kind === 'image') {
      enqueueImageIndex(env, { orgId: ctx.orgId, sub: ctx.sub }, id, effectiveName, mime);
    }
  }

  // P2 file digest: every upload (ephemeral or saved) schedules an async
  // digest (tables reuse schema_json, docs use fast parse, images caption).
  // Fire-and-forget — never blocks the 201; failures land on digest_status.
  if (fileDigestAutoEnqueueEnabled) {
    enqueueFileDigest(env, { orgId: ctx.orgId, userId: ctx.sub }, id);
  }

  return {
    ok: true,
    data: {
      id,
      name: effectiveName,
      mime,
      sizeBytes: file.size,
      kind,
      expiresAt,
      sheets,
      sheetsTruncated,
      expired: isUploadExpired(expiresAt),
      pages,
      isEphemeral: opts.ephemeral,
      source: opts.source,
      sha256
    }
  };
}

/** Append " (2)", " (3)", … until the slug is free (web-ingest history rows). */
async function uniquifySlug(env: Env, orgId: string, base: string): Promise<string> {
  let candidate = base;
  for (let n = 2; n < 100; n++) {
    const hit = await env.DB.prepare('SELECT 1 AS one FROM agent_uploads WHERE org_id = ? AND table_slug = ?')
      .bind(orgId, candidate)
      .first<{ one: number }>();
    if (!hit) return candidate;
    candidate = `${base}__${n}`;
  }
  return `${base}__${Date.now()}`;
}

export interface WebUploadBytesInput {
  name: string;
  mime: string;
  bytes: Uint8Array;
  originUrl: string;
  /** Set for table rows re-derived from a fetched page (refresh round-trip). */
  tableIndex?: number;
  /**
   * Durable content identity (org + user + source + kind + normalized
   * origin + content hash; see web-ingestion.ts dedupKeyFor). When set, a
   * concurrent duplicate insert collides on uq_agent_uploads_dedup and the
   * loser reuses the winner instead of minting a second row. Omitted for
   * callers that intentionally version (none today — refresh passes it too
   * since identical bytes must not fork history).
   */
  dedupKey?: string;
}

export interface WebUploadCreated {
  id: string;
  name: string;
  mime: string;
  sizeBytes: number;
  kind: string;
  slug: string;
  sha256: string;
  originUrl: string;
}

/** True for unique-constraint violations on both adapters (bun:sqlite message, postgres code). */
function isUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if ((error as { code?: unknown }).code === '23505') return true;
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('UNIQUE constraint failed') || message.includes('duplicate key value');
}

/**
 * Plan 009: programmatic row creation for web-ingested content. Reuses the
 * upload classification (normalize/classify), the table sheet pipeline
 * (buildTableSheets) and the document index enqueue — but NOT the
 * storeSingleUpload UPSERT. Without a dedupKey every call mints a FRESH row
 * (new version semantics; refresh keeps old rows as history), with a
 * uniquified slug so same-title pages never collide. With a dedupKey the
 * uq_agent_uploads_dedup unique index plus the race branch below make
 * identical bytes converge on one row instead.
 *
 * Rows are always saved (is_ephemeral=0, expires_at=NEVER_EXPIRES_AT),
 * source='web_ingest', origin_url set. Documents enqueue the standard
 * document index (content-hash reuse there gives free refresh dedup);
 * tables parse at creation so Plan 002 resolveSources sees them unchanged.
 */
export async function createWebUploadFromBytes(
  env: Env,
  ctx: { orgId: string; sub: string },
  input: WebUploadBytesInput
): Promise<{ ok: true; data: WebUploadCreated; reused?: boolean } | { ok: false; message: string; status: number }> {
  const maxBytes = uploadMaxBytes(env);
  if (input.bytes.length > maxBytes) {
    return { ok: false, message: `File too large (max ${maxBytes} bytes).`, status: 413 };
  }
  const mime = normalizeMime(input.mime || 'application/octet-stream');
  if (!isAllowedUploadMime(mime)) {
    return { ok: false, message: `Unsupported file type: ${mime || 'unknown'}.`, status: 415 };
  }
  const name = sanitizeFileName(input.name || 'file');
  const kind = classifyUploadKind(mime);
  const slug = await uniquifySlug(env, ctx.orgId, tableSlugFor(name));
  const id = crypto.randomUUID();
  const storageKey = `agent-uploads/${ctx.orgId}/${ctx.sub}/${id}/${storageKeySegment(name)}`;
  const now = new Date().toISOString();
  const sha256 = await sha256Hex(input.bytes);

  try {
    await s3For(env).send(
      new PutObjectCommand({
        Bucket: bucketFor(env),
        Key: storageKey,
        Body: input.bytes,
        ContentType: mime
      })
    );
  } catch {
    return { ok: false, message: 'File storage unavailable.', status: 502 };
  }

  let schemaJson: string | null = null;
  if (kind === 'table') {
    const built = await buildTableSheets(
      env,
      bucketFor(env),
      storageKey,
      mime,
      name,
      `derived/${ctx.orgId}/${slug}`
    );
    schemaJson = built.schemaJson;
  }
  // Web provenance for refresh round-trips (tableIndex locates the table on
  // re-fetch). Merged into the existing schema_json column — no new column.
  // Readers tolerate unknown keys (sheets/pages parsers ignore them).
  if (typeof input.tableIndex === 'number') {
    let schema: Record<string, unknown> = {};
    try {
      schema = (JSON.parse(schemaJson ?? 'null') ?? {}) as Record<string, unknown>;
      if (!schema || typeof schema !== 'object' || Array.isArray(schema)) schema = {};
    } catch {
      schema = {};
    }
    schema.web = { tableIndex: input.tableIndex };
    schemaJson = JSON.stringify(schema);
  }

  try {
    await env.DB.prepare(
      'INSERT INTO agent_uploads (id, org_id, user_id, name, mime, size_bytes, storage_key, table_slug, kind, status, schema_json, expires_at, created_at, source, is_ephemeral, sha256, origin_url, visibility, dedup_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
      .bind(id, ctx.orgId, ctx.sub, name, mime, input.bytes.length, storageKey, slug, kind, 'ready', schemaJson, NEVER_EXPIRES_AT, now, 'web_ingest', 0, sha256, input.originUrl, 'organization', input.dedupKey ?? null)
      .run();
  } catch (error) {
    // Idempotency race: a concurrent ingest of identical bytes won the
    // uq_agent_uploads_dedup race. Adopt the winner instead of failing —
    // the caller's intent (this exact asset persisted) is already met.
    // Our own S3 object is orphaned by construction (fresh id in the key),
    // so remove it best-effort to honor "no duplicate objects".
    if (input.dedupKey && isUniqueViolation(error)) {
      try {
        await s3For(env).send(new DeleteObjectCommand({ Bucket: bucketFor(env), Key: storageKey }));
      } catch {
        // Ignore — expired-object cleanup sweeps orphans.
      }
      const winner = await env.DB.prepare(
        'SELECT id, name, mime, size_bytes, kind, table_slug, sha256, origin_url FROM agent_uploads WHERE dedup_key = ? AND org_id IN (?, ?) AND user_id = ? LIMIT 1'
      )
        .bind(input.dedupKey, ...uploadOwnerOrgIds(ctx), ctx.sub)
        .first<{ id: string; name: string; mime: string; size_bytes: number; kind: string; table_slug: string | null; sha256: string | null; origin_url: string | null }>();
      if (winner) {
        return {
          ok: true as const,
          data: {
            id: winner.id,
            name: winner.name,
            mime: winner.mime,
            sizeBytes: winner.size_bytes,
            kind: winner.kind,
            slug: winner.table_slug ?? '',
            sha256: winner.sha256 ?? '',
            originUrl: winner.origin_url ?? ''
          },
          reused: true as const
        };
      }
    }
    console.error('web upload INSERT failed', {
      orgId: ctx.orgId,
      name,
      error: error instanceof Error ? error.message : String(error)
    });
    try {
      await s3For(env).send(new DeleteObjectCommand({ Bucket: bucketFor(env), Key: storageKey }));
    } catch {
      // Ignore — expired-object cleanup sweeps orphans.
    }
    return { ok: false, message: 'Could not record upload.', status: 500 };
  }

  if (kind === 'document') {
    enqueueDocumentIndex(env, ctx, id, name, mime);
    await ensureBinding(env, ctx.orgId, id, ctx.sub);
  }
  if (fileDigestAutoEnqueueEnabled) {
    enqueueFileDigest(env, { orgId: ctx.orgId, userId: ctx.sub }, id);
  }
  return { ok: true, data: { id, name, mime, sizeBytes: input.bytes.length, kind, slug, sha256, originUrl: input.originUrl } };
}

/**
 * Knowledge base auto-index (P2): document uploads enqueue themselves —
 * no manual "Index now" needed. Best-effort and detached: failures land on
 * the documents row (visible in the Documents page) and the 5-min sweeper
 * heals orphaned runs. Dynamic import — documents.ts imports this module,
 * so a static import would cycle. Disabled in tests via
 * __setDocumentAutoIndexForTests (detached work would otherwise outlive the
 * per-test in-memory DB).
 */
let documentAutoIndexEnabled = true;

/** Test hook — see enqueueDocumentIndex. */
export function __setDocumentAutoIndexForTests(enabled: boolean): void {
  documentAutoIndexEnabled = enabled;
}

/**
 * P2 digest auto-enqueue switch. Same rationale as the document auto-index
 * above: detached digest work must not outlive per-test in-memory DBs.
 * Disabled in tests via this hook; production always on.
 */
let fileDigestAutoEnqueueEnabled = true;

/** Test hook — disables the fire-and-forget `enqueueFileDigest` on upload. */
export function __setFileDigestAutoEnqueueForTests(enabled: boolean): void {
  fileDigestAutoEnqueueEnabled = enabled;
}

/** Freshness window mirroring documents.ts ORPHAN_INDEX_MS: a documents row
 * touched within this window is an in-flight run, not an orphan. */
const INDEX_FRESH_MS = 5 * 60 * 1000;

async function upsertIndexRowForUpload(
  env: Env,
  ctx: { orgId: string; sub: string },
  fileId: string,
  title: string,
  mime: string,
  ocr = false
): Promise<string> {
  const now = new Date().toISOString();
  const existing = await env.DB.prepare('SELECT id FROM documents WHERE org_id = ? AND file_id = ?')
    .bind(ctx.orgId, fileId)
    .first<{ id: string }>();
  const documentId = existing?.id ?? crypto.randomUUID();
  if (existing) {
    try {
      await env.DB.prepare('UPDATE documents SET status = ?, error = NULL, attempts = 0, ocr_requested = ?, updated_at = ? WHERE id = ?')
        .bind('parsing', ocr ? 1 : 0, now, documentId)
        .run();
    } catch {
      // Legacy databases predate ocr_requested.
      await env.DB.prepare('UPDATE documents SET status = ?, error = NULL, attempts = 0, updated_at = ? WHERE id = ?')
        .bind('parsing', now, documentId)
        .run();
    }
  } else {
    try {
      await env.DB.prepare(
        `INSERT INTO documents (id, org_id, user_id, file_id, title, mime, status, ocr_requested, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(documentId, ctx.orgId, ctx.sub, fileId, title, mime, 'parsing', ocr ? 1 : 0, now, now)
        .run();
    } catch {
      // Legacy databases predate ocr_requested.
      await env.DB.prepare(
        `INSERT INTO documents (id, org_id, user_id, file_id, title, mime, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(documentId, ctx.orgId, ctx.sub, fileId, title, mime, 'parsing', now, now)
        .run();
    }
  }
  return documentId;
}

function kickIndexProcessing(
  env: Env,
  ctx: { orgId: string; sub: string },
  documentId: string,
  kind: 'document' | 'image'
): void {
  if (!documentAutoIndexEnabled) return;
  void (async () => {
    try {
      const docs = await import('./documents');
      if (kind === 'image') await docs.processImageIndex(env, ctx, documentId);
      else await docs.processDocumentIndex(env, ctx, documentId);
    } catch (error) {
      console.error(`${kind} index kick failed`, {
        documentId,
        error: error instanceof Error ? error.message : String(error)
      });
    }
  })();
}

export type UploadIndexStatus = 'ready' | 'indexing' | 'none';

/**
 * Save-path indexing (POST .../save): move a persisted upload into the RAG
 * index exactly once. Idempotent —
 * - documents row `ready` → returns 'ready', row untouched;
 * - row in a fresh non-terminal state → returns 'indexing', row untouched
 *   (a run is already in flight; re-enqueueing would reset its attempts);
 * - otherwise (no row / failed / stale) → create-or-reset the row to
 *   `parsing` and kick detached processing, returns 'indexing'.
 * 'none' for kinds the text index never covers (table/audio/...): only the
 * ephemeral flag flips. Hash-dedup is inherited: the kicked pipeline
 * reuses a ready same-sha256 sibling via tryReuseIndexedDocument instead
 * of re-parsing (see processDocumentIndex/processImageIndex).
 * Nothing throws: the detached kick logs internally like enqueue*.
 */
export async function ensureUploadIndexed(
  env: Env,
  ctx: { orgId: string; sub: string },
  file: { id: string; kind: string; name: string; mime: string },
  opts: { ocr?: boolean } = {}
): Promise<UploadIndexStatus> {
  if (file.kind !== 'document' && file.kind !== 'image') return 'none';
  const existing = await env.DB.prepare(
    'SELECT id, status, updated_at AS updatedAt FROM documents WHERE org_id = ? AND file_id = ?'
  )
    .bind(ctx.orgId, file.id)
    .first<{ id: string; status: string; updatedAt: string }>();
  if (existing?.status === 'ready') return 'ready';
  if (
    existing &&
    (existing.status === 'parsing' || existing.status === 'chunking' || existing.status === 'embedding') &&
    Number.isFinite(Date.parse(existing.updatedAt)) &&
    Date.now() - Date.parse(existing.updatedAt) < INDEX_FRESH_MS
  ) {
    return 'indexing';
  }
  const documentId = await upsertIndexRowForUpload(env, ctx, file.id, file.name, file.mime, opts.ocr === true);
  kickIndexProcessing(env, ctx, documentId, file.kind === 'image' ? 'image' : 'document');
  return 'indexing';
}

export function enqueueDocumentIndex(
  env: Env,
  ctx: { orgId: string; sub: string },
  fileId: string,
  title: string,
  mime: string
): void {
  if (!documentAutoIndexEnabled) return;
  void (async () => {
    try {
      const documentId = await upsertIndexRowForUpload(env, ctx, fileId, title, mime);
      kickIndexProcessing(env, ctx, documentId, 'document');
    } catch (error) {
      console.error('document auto-index enqueue failed', {
        fileId,
        error: error instanceof Error ? error.message : String(error)
      });
    }
  })();
}

/**
 * Image RAG auto-index (P2): image uploads caption themselves via Workers
 * AI vision, then flow through the same chunk -> embed -> ready pipeline as
 * documents (same documents row + status/attempts machine, so the sweeper,
 * manual re-index and status polling work unchanged). Best-effort and
 * detached like its document sibling; the live turn path keeps vision
 * passthrough regardless.
 */
export function enqueueImageIndex(
  env: Env,
  ctx: { orgId: string; sub: string },
  fileId: string,
  title: string,
  mime: string
): void {
  if (!documentAutoIndexEnabled) return;
  void (async () => {
    try {
      const documentId = await upsertIndexRowForUpload(env, ctx, fileId, title, mime);
      kickIndexProcessing(env, ctx, documentId, 'image');
    } catch (error) {
      console.error('image auto-index enqueue failed', {
        fileId,
        error: error instanceof Error ? error.message : String(error)
      });
    }
  })();
}

export async function handleAgentFileContent(
  env: Env,
  ctx: Identity,
  id: string,
  request: Request
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;
  if (!storageConfigured(env)) return failure('File storage is not configured.', 500);

  const row = await env.DB.prepare(
    'SELECT id, org_id, user_id, name, mime, size_bytes, storage_key, kind, status, schema_json, expires_at, created_at, is_ephemeral FROM agent_uploads WHERE id = ? AND org_id IN (?, ?) AND user_id = ?'
  )
    .bind(id, ...uploadOwnerOrgIds(ctx), ctx.sub)
    .first<AgentUploadRow>();
  if (!row) return failure('File not found.', 404);
  if ((row.is_ephemeral ?? 1) !== 0 && isUploadExpired(row.expires_at)) {
    const expired = failure('File expired.', 410);
    expired.headers.set('X-File-Expired', '1');
    return expired;
  }

  let output: any;
  try {
    output = await s3For(env).send(new GetObjectCommand({ Bucket: bucketFor(env), Key: row.storage_key }));
  } catch {
    return failure('File storage unavailable.', 502);
  }
  const body = toWebBody(output?.Body);
  if (!body) return failure('File content unavailable.', 502);
  const safeName = row.name.replace(/["\\\r\n]/g, '_');
  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': row.mime || 'application/octet-stream',
      'Content-Disposition': `inline; filename="${safeName}"`,
      'Cache-Control': 'no-store'
    }
  });
}

export async function handleAgentFileDelete(
  env: Env,
  ctx: Identity,
  id: string,
  request: Request
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;
  if (!storageConfigured(env)) return failure('File storage is not configured.', 500);

  const deleted = await deleteUploadFile(env, ctx, id);
  if (!deleted.ok) return deleted.response;
  return json({ success: true });
}

/**
 * Shared delete core (composer endpoint + Knowledge endpoints + batch).
 * Removes MinIO bytes, derived Parquet, parsed artifacts + preview, the
 * documents row (chunks cascade) and the registry row. Returns `{ok:false}`
 * with the terminal response instead of throwing.
 */
export async function deleteUploadFile(
  env: Env,
  ctx: Identity,
  id: string
): Promise<{ ok: true } | { ok: false; response: Response }> {

  const row = await env.DB.prepare(
    'SELECT id, name, storage_key, schema_json FROM agent_uploads WHERE id = ? AND org_id IN (?, ?) AND user_id = ?'
  )
    .bind(id, ...uploadOwnerOrgIds(ctx), ctx.sub)
    .first<{ id: string; name: string; storage_key: string; schema_json: string | null }>();
  if (!row) return { ok: false, response: failure('File not found.', 404) };

  // F1 (post-review): every derived object goes through
  // collectUploadDerivedKeys — raw file + parquet + session text.json +
  // docling caches + parsed artifacts + preview. Slug-scoped keys are
  // kept while another live upload maps to the same slug.
  let docUris: (string | null)[] = [];
  try {
    const docs = await env.DB.prepare(
      'SELECT parsed_uri AS parsedUri, parsed_md_uri AS parsedMdUri, preview_uri AS previewUri FROM documents WHERE file_id = ? AND org_id IN (?, ?)'
    )
      .bind(id, ...uploadOwnerOrgIds(ctx))
      .all<{ parsedUri: string | null; parsedMdUri: string | null; previewUri: string | null }>();
    for (const doc of docs.results) docUris.push(doc.parsedUri, doc.parsedMdUri, doc.previewUri);
  } catch {
    // Registry lookup must never block the delete itself.
  }
  const derived = collectUploadDerivedKeys(ctx.orgId, { id: row.id, name: row.name, storage_key: row.storage_key, schema_json: row.schema_json }, docUris);
  try {
    await deleteDerivedKeysIgnoringMissing(env, derived.exclusive);
    if (!(await slugReferencedByOthers(env, ctx.orgId, derived.slug, [id]))) {
      await deleteDerivedKeysIgnoringMissing(env, derived.shared);
    }
  } catch {
    return { ok: false, response: failure('File storage unavailable.', 502) };
  }
  await env.DB.prepare('DELETE FROM documents WHERE file_id = ?').bind(id).run();
  await env.DB.prepare('DELETE FROM knowledge_bindings WHERE file_id = ?').bind(id).run();
  await env.DB.prepare('DELETE FROM document_chunks WHERE document_id NOT IN (SELECT id FROM documents)').run();
  await env.DB.prepare('DELETE FROM agent_uploads WHERE id = ?').bind(id).run();
  return { ok: true };
}

// GET /api/ai-chat/files — caller's own uploads, newest first.
export async function handleAgentFilesList(env: Env, ctx: Identity, request: Request): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;
  const rows = await env.DB.prepare(
    'SELECT id, name, mime, kind, size_bytes, schema_json, expires_at, source, is_ephemeral FROM agent_uploads WHERE org_id IN (?, ?) AND user_id = ? ORDER BY created_at DESC'
  ).bind(...uploadOwnerOrgIds(ctx), ctx.sub).all<{ id: string; name: string; mime: string; kind: string; size_bytes: number; schema_json: string | null; expires_at: string; source: string | null; is_ephemeral: number | null }>();
  const now = Date.now();
  const data = rows.results.map((row) => {
    const sheets = sheetsFromSchemaJson(row.schema_json);
    return { id: row.id, name: row.name, mime: row.mime, kind: row.kind, sizeBytes: row.size_bytes, sheets, sheetsTruncated: sheetsTruncatedFromSchemaJson(row.schema_json), rowCount: sheets[0]?.rowCount ?? 0, pages: pagesFromSchemaJson(row.schema_json), expiresAt: row.expires_at, expired: (row.is_ephemeral ?? 0) !== 0 && isUploadExpired(row.expires_at, now), source: row.source ?? 'api', isEphemeral: (row.is_ephemeral ?? 0) === 1 };
  });
  return json({ success: true, data });
}

// POST /api/internal/files/purge-expired — CronJob-only (INTERNAL_PURGE_TOKEN).
// Only ephemeral uploads are eligible: saved (is_ephemeral=0) files never
// expire, and the is_ephemeral guard keeps a stale expires_at on an old
// saved row from deleting live Knowledge data. Transition note: rows created
// under the old flat 365d policy keep their stored expiry; ephemeral ones
// age out on it, saved ones are now ignored by the purge.
export async function handleInternalPurgeExpired(env: Env, request: Request, url: URL): Promise<Response> {
  const presented = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '').trim() || request.headers.get('x-internal-token')?.trim() || '';
  const expected = env.INTERNAL_PURGE_TOKEN || '';
  if (!expected || presented !== expected) return json({ success: false, error: { message: 'Unauthorized.' } }, 401);
  if (!storageConfigured(env)) return failure('File storage is not configured.', 500);
  const dryRun = url.searchParams.get('dryRun') === 'true';
  const nowIso = new Date().toISOString();
  const rows = await env.DB.prepare(
    'SELECT id, org_id, user_id, name, storage_key, schema_json, size_bytes FROM agent_uploads WHERE expires_at < ? AND is_ephemeral = 1 LIMIT 500'
  ).bind(nowIso).all<{ id: string; org_id: string; user_id: string; name: string; storage_key: string; schema_json: string | null; size_bytes: number }>();
  const targets = rows.results;
  const bytes = targets.reduce((sum, row) => sum + (row.size_bytes || 0), 0);
  if (dryRun) return json({ success: true, data: { deleted: 0, bytes: 0, candidates: targets.length, candidateBytes: bytes } });
  // F1: same ownership split as deleteUploadFile. The sharing guard
  // excludes every id in this purge batch (same org), so batch-mates
  // never protect each other's keys.
  const batchIds = targets.map((row) => row.id);
  for (const row of targets) {
    let docUris: (string | null)[] = [];
    try {
      const docs = await env.DB.prepare(
        'SELECT parsed_uri AS parsedUri, parsed_md_uri AS parsedMdUri, preview_uri AS previewUri FROM documents WHERE file_id = ?'
      )
        .bind(row.id)
        .all<{ parsedUri: string | null; parsedMdUri: string | null; previewUri: string | null }>();
      for (const doc of docs.results) docUris.push(doc.parsedUri, doc.parsedMdUri, doc.previewUri);
    } catch {
      // Registry lookup must never block the purge itself.
    }
    const derived = collectUploadDerivedKeys(row.org_id, { id: row.id, name: row.name, storage_key: row.storage_key, schema_json: row.schema_json }, docUris);
    for (const key of derived.exclusive) {
      try {
        await s3For(env).send(new DeleteObjectCommand({ Bucket: bucketFor(env), Key: key }));
      } catch (error) {
        if (!isNotFoundError(error)) throw error;
      }
    }
    try {
      if (!(await slugReferencedByOthers(env, row.org_id, derived.slug, batchIds))) {
        await deleteDerivedKeysIgnoringMissing(env, derived.shared);
      }
    } catch {
      // Guard lookup must never block the purge; worst case a shared
      // slug's objects are deleted while a same-slug row still lives
      // (re-parse on next read regenerates them).
    }
  }
  for (const row of targets) {
    await env.DB.prepare('DELETE FROM documents WHERE file_id = ?').bind(row.id).run();
    // Explicit chunk delete alongside the FK cascade: SQLite test harness
    // (and any degraded schema) may not enforce ON DELETE CASCADE.
    await env.DB.prepare('DELETE FROM document_chunks WHERE document_id NOT IN (SELECT id FROM documents)').run();
    await env.DB.prepare('DELETE FROM agent_uploads WHERE id = ?').bind(row.id).run();
  }
  // P3: purged files leave no dangling workspace refs — mark their live
  // upload items out of context (the manifest skips them; the rows stay
  // for audit). Expired-but-present files are untouched (still listed
  // as "已过期" with a re-upload path).
  if (targets.length) {
    try {
      const placeholders = targets.map(() => '?').join(',');
      await env.DB.prepare(
        `UPDATE thread_items SET in_context = 0 WHERE item_type = 'upload' AND ref_id IN (${placeholders}) AND removed_at IS NULL`
      )
        .bind(...targets.map((row) => row.id))
        .run();
    } catch {
      // Marking is best-effort; resolveWorkspaceItems already skips
      // unresolvable refs, so no dangling reference can surface.
    }
  }
  return json({ success: true, data: { deleted: targets.length, bytes } });
}

export function whisperEndpoint(env: Env): string {
  // Direct Workers AI call (NOT the AI Gateway workers-ai route — the
  // gateway answers 401/2009 there for credentials that work everywhere
  // else; verified live). Same direct pattern as lib/embeddings.ts.
  return `https://api.cloudflare.com/client/v4/accounts/${env.AI_GATEWAY_ACCOUNT_ID}/ai/run/${WHISPER_MODEL}`;
}

export async function handleAgentTranscribe(env: Env, ctx: Identity, request: Request): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return failure('Expected multipart form with an audio field.', 400);
  }
  const raw = form.get('audio');
  if (!raw || typeof (raw as File).arrayBuffer !== 'function') {
    return failure('audio is required.', 400);
  }
  const audio = raw as File;
  const maxBytes = transcribeMaxBytes(env);
  if (audio.size > maxBytes) return failure(`Audio too large (max ${maxBytes} bytes).`, 413);
  const mime = normalizeMime(audio.type || 'application/octet-stream');
  if (!TRANSCRIBE_AUDIO_MIMES.has(mime)) {
    return failure(`Unsupported audio type: ${mime}.`, 415);
  }
  if (!env.AI_GATEWAY_ACCOUNT_ID || !workersAiToken(env)) {
    return failure('Transcription is not configured.', 500);
  }

  const upstreamForm = new FormData();
  upstreamForm.append(
    'audio',
    new Blob([await audio.arrayBuffer()], { type: mime }),
    sanitizeFileName(audio.name || 'audio')
  );
  let upstream: Response;
  try {
    upstream = await fetch(whisperEndpoint(env), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${workersAiToken(env) ?? ''}`
      },
      body: upstreamForm,
      signal: AbortSignal.timeout(120000)
    });
  } catch {
    return failure('Transcription provider unavailable.', 502);
  }
  if (!upstream.ok) return failure('Transcription failed.', 502);
  let payload: unknown;
  try {
    payload = await upstream.json();
  } catch {
    return failure('Transcription failed.', 502);
  }
  // Workers AI envelope is { success, result: { text } }. Only the text
  // crosses the boundary — provider JSON is never leaked on failure.
  const text = (payload as { result?: { text?: unknown } } | null)?.result?.text;
  if (typeof text !== 'string' || !text) return failure('Transcription failed.', 502);
  return json({ success: true, data: { text } });
}
