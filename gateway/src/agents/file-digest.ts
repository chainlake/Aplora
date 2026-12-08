import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { Env, Identity } from '../types';
import { fetchAttachmentDocText, isBinaryGarbageText, readAttachmentBytes } from './attachment-docs';
import type { VerifiedAttachment } from '../api/agent';
import { captionImage } from '../lib/embeddings';

/**
 * P2 file digests: compact per-file summaries generated async after upload
 * (never blocks the 201), cached in `agent_uploads.digest_json`, with
 * paged text in S3 for documents.
 *
 * - Tables reuse the already-stored `schema_json` (no recompute, P0).
 * - Documents use connector `engine:"fast"` (never docling) + paginate.
 * - Images reuse `captionImage` (async, one vision call, provider fallback).
 * - `summary` (LLM) is lazy: only on first full `read_file` or Knowledge
 *   save, at most one successful generation per file.
 */

// Total digest JSON cap per file (task: bounded; ~1k CJK chars of signal,
// small enough to inline several digests into the turn manifest).
export const FILE_DIGEST_JSON_CAP = 4000;
// Sample cell truncation inside digests.
export const DIGEST_CELL_CHARS = 200;
// Target chars per stored text page (pypdf page breaks preferred).
export const DIGEST_PAGE_TARGET_CHARS = 6000;
// LLM summary cap (<= N chars cached in digest.summary).
export const DIGEST_SUMMARY_MAX_CHARS = 300;
// Outline entry cap.
export const DIGEST_OUTLINE_MAX = 12;
// Lazy-summary attempts per file (failures retry until one success, bounded).
export const DIGEST_SUMMARY_MAX_ATTEMPTS = 3;
/** F4: digest auto-retry backoff. First retry after 5min (covers transient
 *  connector blips), doubling each time, capped at 4h. After
 *  DIGEST_MAX_AUTO_ATTEMPTS the digest stays `failed` until a manual retry
 *  (workspace retry button) or force — ~8.5h of automatic coverage, i.e.
 *  transient outages inside one workday heal without attention. */
export const DIGEST_RETRY_BASE_MS = 5 * 60 * 1000;
export const DIGEST_RETRY_MAX_MS = 4 * 60 * 60 * 1000;
export const DIGEST_MAX_AUTO_ATTEMPTS = 8;

/** Next-retry delay for the n-th consecutive failure (1-based). */
export function digestRetryDelayMs(attempts: number): number {
  return Math.min(DIGEST_RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1), DIGEST_RETRY_MAX_MS);
}

/** Max auto-triggered enqueues per workspace GET (storm guard). */
export const DIGEST_GET_ENQUEUE_CAP = 5;
/** Default OCR running-state TTL: above the 20-min fetch budget + margin,
 *  below the 70-min enhance stale window (same order of magnitude). */
export const DEFAULT_OCR_RUNNING_TIMEOUT_MS = 60 * 60 * 1000;
// Max concurrent lazy-summary LLM calls per isolate.
export const DIGEST_SUMMARY_CONCURRENCY = 3;

export const DIGEST_TEXT_KEY_PREFIX = 'derived';

export function digestTextKey(orgId: string, fileId: string): string {
  return `${DIGEST_TEXT_KEY_PREFIX}/${orgId}/session/${fileId}/text.json`;
}

export interface DigestTextPage {
  page: number;
  /** 'page' (pdf/text), 'section' (docx/html/md), 'slide' (pptx). */
  kind: string;
  text: string;
}

export interface DigestTextDoc {
  version: 1;
  paged: boolean;
  totalChars: number;
  pages: DigestTextPage[];
}

export interface FileDigest {
  version: 1;
  kind: string;
  pages?: number;
  chars?: number;
  title?: string;
  outline?: string[];
  likelyScanned?: boolean;
  likelyGarbled?: boolean;
  needsOcr?: boolean;
  language?: string;
  sheets?: { name: string; rows: number; columns: string[]; samples: Record<string, unknown>[] }[];
  caption?: string;
  transcriptHead?: string;
  /** Lazy LLM summary (<= DIGEST_SUMMARY_MAX_CHARS), absent until generated. */
  summary?: string;
  summaryAttempts?: number;
  engine?: string;
  truncated?: boolean;
  /** P3/F3 session OCR lifecycle (temporary files; Knowledge uses documents rows). */
  ocr?: { status: 'none' | 'queued' | 'running' | 'ready' | 'failed'; updatedAt?: string; pages?: number; error?: string };
}

type S3Like = {
  send(command: unknown): Promise<unknown>;
};

let testDigestS3Client: S3Like | undefined;
export function __setDigestS3ClientForTests(client: S3Like | undefined): void {
  testDigestS3Client = client;
}

function digestS3For(env: Env): S3Like {
  if (testDigestS3Client) return testDigestS3Client;
  return new S3Client({
    endpoint: env.MINIO_ENDPOINT,
    region: env.S3_REGION || 'us-east-1',
    forcePathStyle: true,
    credentials: {
      accessKeyId: env.MINIO_ACCESS_KEY ?? '',
      secretAccessKey: env.MINIO_SECRET_KEY ?? ''
    }
  }) as unknown as S3Like;
}

function digestBucketFor(env: Env): string {
  return env.MINIO_BUCKET || 'chainlake-agent-files';
}

function truncateCell(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  return value.length > DIGEST_CELL_CHARS ? `${value.slice(0, DIGEST_CELL_CHARS)}…` : value;
}

function capDigest(digest: FileDigest): FileDigest {
  let json = JSON.stringify(digest);
  if (json.length <= FILE_DIGEST_JSON_CAP) return digest;
  // Shed in order: samples, outline, caption/transcript, summary.
  const slim: FileDigest = { ...digest, truncated: true };
  if (slim.sheets) slim.sheets = slim.sheets.map((s) => ({ ...s, samples: s.samples.slice(0, 1) }));
  json = JSON.stringify(slim);
  if (json.length <= FILE_DIGEST_JSON_CAP) return slim;
  const slimmer: FileDigest = { ...slim, outline: slim.outline?.slice(0, 4) };
  delete slimmer.caption;
  delete slimmer.transcriptHead;
  json = JSON.stringify(slimmer);
  if (json.length <= FILE_DIGEST_JSON_CAP) return slimmer;
  delete slimmer.summary;
  return slimmer;
}

/** Split text into pages: honor form-feed page breaks, else chunk at newlines. */
export function paginateText(text: string, kind: string): { pages: DigestTextPage[]; paged: boolean } {
  const rawPages = text.split('\f').map((p) => p.trim()).filter(Boolean);
  if (rawPages.length > 1) {
    return { pages: rawPages.map((t, i) => ({ page: i + 1, kind, text: t })), paged: true };
  }
  const source = rawPages[0] ?? text;
  if (source.length <= DIGEST_PAGE_TARGET_CHARS) {
    return { pages: [{ page: 1, kind, text: source }], paged: rawPages.length === 1 && text.includes('\f') };
  }
  const pages: DigestTextPage[] = [];
  let rest = source;
  let page = 1;
  while (rest.length > 0) {
    if (rest.length <= DIGEST_PAGE_TARGET_CHARS) {
      pages.push({ page, kind, text: rest });
      break;
    }
    let cut = rest.lastIndexOf('\n', DIGEST_PAGE_TARGET_CHARS);
    if (cut < DIGEST_PAGE_TARGET_CHARS * 0.5) cut = DIGEST_PAGE_TARGET_CHARS;
    pages.push({ page, kind, text: rest.slice(0, cut) });
    rest = rest.slice(cut).replace(/^\n+/, '');
    page += 1;
  }
  return { pages, paged: false };
}

/** Headings (markdown/atx or CJK 章节 markers) capped at DIGEST_OUTLINE_MAX. */
export function extractOutline(text: string): string[] {
  const outline: string[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const heading = trimmed.match(/^#{1,4}\s+(.{1,80})/)?.[1]
      ?? trimmed.match(/^第[一二三四五六七八九十\d]+\s*[章节部分].{0,40}/)?.[0]
      ?? trimmed.match(/^\d+(\.\d+)*\s+[^\n]{2,60}/)?.[0];
    if (heading && outline.length < DIGEST_OUTLINE_MAX && !outline.includes(heading)) {
      outline.push(heading);
    }
    if (outline.length >= DIGEST_OUTLINE_MAX) break;
  }
  return outline;
}

export function detectLanguage(text: string): string {
  let cjk = 0;
  let latin = 0;
  const sample = text.slice(0, 4000);
  for (const ch of sample) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x4e00 && code <= 0x9fff) cjk += 1;
    else if ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)) latin += 1;
  }
  if (cjk === 0 && latin === 0) return 'unknown';
  return cjk >= latin * 0.2 ? 'zh' : 'en';
}

export function digestTitle(name: string, text: string): string {
  const heading = text.split('\n').map((l) => l.trim()).find((l) => /^#{1,2}\s+/.test(l));
  if (heading) return heading.replace(/^#{1,2}\s+/, '').slice(0, 80);
  const first = text.split('\n').map((l) => l.trim()).find(Boolean);
  if (first) return first.slice(0, 80);
  return name;
}

export interface UploadRowLike {
  id: string;
  org_id: string;
  user_id: string;
  name: string;
  mime: string | null;
  kind: string | null;
  schema_json: string | null;
  digest_json: string | null;
  digest_status: string | null;
  digest_attempts?: number | null;
  digest_next_retry_at?: string | null;
  storage_key: string;
}

export function parseDigest(row: Pick<UploadRowLike, 'digest_json'>): FileDigest | null {
  if (!row.digest_json) return null;
  try {
    const parsed = JSON.parse(row.digest_json) as FileDigest;
    if (!parsed || typeof parsed !== 'object' || parsed.version !== 1) return null;
    return parsed;
  } catch {
    return null;
  }
}

function tableDigestFromSchema(schemaJson: string | null, kind: string): FileDigest | null {
  if (!schemaJson) return null;
  try {
    const schema = JSON.parse(schemaJson) as {
      sheets?: { name?: unknown; columns?: unknown; rowCount?: unknown; previewRows?: unknown }[];
    };
    const sheets = Array.isArray(schema.sheets) ? schema.sheets : [];
    if (!sheets.length) return null;
    return capDigest({
      version: 1,
      kind,
      sheets: sheets.slice(0, 8).map((s) => ({
        name: String(s.name ?? 'Sheet1'),
        rows: typeof s.rowCount === 'number' ? s.rowCount : 0,
        columns: Array.isArray(s.columns) ? s.columns.map((c) => String(c)).slice(0, 20) : [],
        samples: Array.isArray(s.previewRows)
          ? (s.previewRows as Record<string, unknown>[]).slice(0, 3).map((r) => {
              const out: Record<string, unknown> = {};
              for (const [k, v] of Object.entries(r)) out[String(k)] = truncateCell(v);
              return out;
            })
          : []
      }))
    });
  } catch {
    return null;
  }
}

async function buildDocDigest(
  env: Env,
  row: UploadRowLike
): Promise<{ digest: FileDigest; fullText: string | null; scanned: boolean }> {
  const attachment: VerifiedAttachment = { fileId: row.id, name: row.name, mime: row.mime ?? '', storageKey: row.storage_key, kind: row.kind ?? 'document', sizeBytes: 0, schemaJson: row.schema_json, pages: null };
  let text: string;
  let engine = 'bytes';
  try {
    const fetched = await fetchAttachmentDocText(env, attachment);
    text = fetched.text;
    engine = fetched.engine;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/scanned|unreadable|likely_scanned/i.test(message)) {
      return {
        digest: capDigest({ version: 1, kind: row.kind ?? 'document', needsOcr: true, likelyScanned: true, engine: 'fast' }),
        fullText: null,
        scanned: true
      };
    }
    throw error;
  }
  if (isBinaryGarbageText(text)) throw new Error('unreadable binary text');
  const kind = /presentation/i.test(row.mime ?? '') ? 'slide' : /word|html|text|markdown/i.test(row.mime ?? '') ? 'section' : 'page';
  const { pages, paged } = paginateText(text, kind);
  const key = digestTextKey(row.org_id, row.id);
  await (digestS3For(env).send as (c: unknown) => Promise<unknown>)(
    new PutObjectCommand({
      Bucket: digestBucketFor(env),
      Key: key,
      Body: new TextEncoder().encode(JSON.stringify({ version: 1, paged, totalChars: text.length, pages } satisfies DigestTextDoc)),
      ContentType: 'application/json'
    })
  );
  return {
    digest: capDigest({
      version: 1,
      kind: row.kind ?? 'document',
      pages: pages.length,
      chars: text.length,
      title: digestTitle(row.name, text),
      outline: extractOutline(text),
      language: detectLanguage(text),
      engine
    }),
    fullText: text,
    scanned: false
  };
}

async function buildImageDigest(env: Env, row: UploadRowLike): Promise<FileDigest> {
  const bytes = await readAttachmentBytes(env, row.storage_key);
  const captioned = await captionImage(env, { bytes, mime: row.mime ?? 'image/png', name: row.name });
  const text = typeof captioned.text === 'string' ? captioned.text : '';
  return capDigest({ version: 1, kind: 'image', caption: text.slice(0, 1200), engine: captioned.provider });
}

async function buildDigestForRow(env: Env, row: UploadRowLike): Promise<FileDigest> {
  const kind = (row.kind ?? '').toLowerCase();
  if (kind === 'table') {
    const table = tableDigestFromSchema(row.schema_json, kind);
    if (table) return table;
    // Table without schema (parse failed at upload): fall back to a stub so
    // describe_file can still report size; query_file will surface parse state.
    return { version: 1, kind, sheets: [] };
  }
  if (kind === 'image') return buildImageDigest(env, row);
  if (kind === 'audio') {
    return capDigest({ version: 1, kind, transcriptHead: undefined });
  }
  const { digest } = await buildDocDigest(env, row);
  return digest;
}

async function writeDigestStatus(
  env: Env,
  orgId: string,
  userId: string,
  fileId: string,
  status: 'ready' | 'failed',
  digest: FileDigest | null
): Promise<void> {
  await env.DB.prepare(
    'UPDATE agent_uploads SET digest_json = ?, digest_status = ?, digest_updated_at = ? WHERE id = ? AND org_id = ? AND user_id = ?'
  )
    .bind(digest ? JSON.stringify(digest) : null, status, new Date().toISOString(), fileId, orgId, userId)
    .run();
}

/**
 * Build + cache the digest for one file. Idempotent: skips when already
 * ready (unless `force`); concurrent callers for the same file collapse.
 * Never throws — failures persist `failed` so the file stays usable.
 */
const digestInflight = new Set<string>();
export async function ensureFileDigest(
  env: Env,
  owner: { orgId: string; userId: string },
  fileId: string,
  opts: { force?: boolean } = {}
): Promise<FileDigest | null> {
  // F4: attempts columns may not exist on legacy DBs — degrade to no backoff.
  let row: UploadRowLike | null;
  try {
    row = await env.DB.prepare(
      'SELECT id, org_id, user_id, name, mime, kind, schema_json, digest_json, digest_status, digest_attempts, digest_next_retry_at, storage_key FROM agent_uploads WHERE id = ? AND org_id = ? AND user_id = ?'
    )
      .bind(fileId, owner.orgId, owner.userId)
      .first<UploadRowLike>();
  } catch {
    row = await env.DB.prepare(
      'SELECT id, org_id, user_id, name, mime, kind, schema_json, digest_json, digest_status, storage_key FROM agent_uploads WHERE id = ? AND org_id = ? AND user_id = ?'
    )
      .bind(fileId, owner.orgId, owner.userId)
      .first<UploadRowLike>();
  }
  if (!row) return null;
  if (!opts.force && row.digest_status === 'ready' && row.digest_json) return parseDigest(row);
  if (digestInflight.has(fileId)) return parseDigest(row);
  digestInflight.add(fileId);
  // F3: preserve a live OCR sub-state across digest rebuilds — a doc OCR
  // in flight (or finished) must not be wiped by a re-parse.
  const prevOcr = (() => {
    try {
      const prev = parseDigest(row)?.ocr as { status?: unknown } | undefined;
      return prev && typeof prev.status === 'string' ? (prev as FileDigest['ocr']) : undefined;
    } catch {
      return undefined;
    }
  })();
  try {
    const digest = await buildDigestForRow(env, row);
    if (prevOcr && !digest.ocr) digest.ocr = prevOcr;
    await writeDigestStatus(env, owner.orgId, owner.userId, fileId, 'ready', digest);
    // F4: success clears the failure streak (legacy DBs ignore the columns).
    try {
      await env.DB.prepare(
        'UPDATE agent_uploads SET digest_attempts = 0, digest_next_retry_at = NULL WHERE id = ? AND org_id = ? AND user_id = ?'
      )
        .bind(fileId, owner.orgId, owner.userId)
        .run();
    } catch {
      // Legacy databases predate the attempts columns.
    }
    return digest;
  } catch (error) {
    console.error('file digest failed', { fileId, error: error instanceof Error ? error.message : String(error) });
    try {
      // F4: consecutive-failure backoff (attempts+1, next retry delayed).
      const attempts = (typeof row.digest_attempts === 'number' ? row.digest_attempts : 0) + 1;
      const nextRetryAt = new Date(Date.now() + digestRetryDelayMs(attempts)).toISOString();
      try {
        await env.DB.prepare(
          'UPDATE agent_uploads SET digest_json = ?, digest_status = ?, digest_attempts = ?, digest_next_retry_at = ?, digest_updated_at = ? WHERE id = ? AND org_id = ? AND user_id = ?'
        )
          .bind(JSON.stringify(parseDigest(row) ?? null), 'failed', attempts, nextRetryAt, new Date().toISOString(), fileId, owner.orgId, owner.userId)
          .run();
      } catch {
        await writeDigestStatus(env, owner.orgId, owner.userId, fileId, 'failed', parseDigest(row));
      }
    } catch {
      // Status write is best-effort; the file itself stays usable.
    }
    return parseDigest(row);
  } finally {
    digestInflight.delete(fileId);
  }
}

/** Fire-and-forget digest scheduling (never blocks callers).
 * `force` rebuilds even a ready digest (manual retry path). */
export function enqueueFileDigest(
  env: Env,
  owner: { orgId: string; userId: string },
  fileId: string,
  opts: { force?: boolean } = {}
): void {
  void ensureFileDigest(env, owner, fileId, opts).catch(() => {
    // ensureFileDigest never throws; this is belt-and-braces.
  });
}

// ── Lazy LLM summary (≤1 success per file, bounded attempts + concurrency) ──

const summaryInflight = new Set<string>();
let summaryActive = 0;

async function generateDigestSummary(env: Env, name: string, text: string): Promise<string> {
  const model = (env.DIGEST_SUMMARY_MODEL || '').trim();
  const baseUrl = (env.LITELLM_PROXY_URL || '').trim().replace(/\/+$/, '');
  const apiKey = (env.LITELLM_MASTER_KEY || '').trim();
  if (!model || !baseUrl || !apiKey) throw new Error('DIGEST_SUMMARY_MODEL/LITELLM proxy not configured.');
  const input = text.length > 12000 ? `${text.slice(0, 12000)}…` : text;
  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      messages: [
        // Reply language follows the document: summaries stay usable in
        // either UI locale because the manifest quotes them verbatim.
        { role: 'system', content: `Summarize this document in one sentence (at most ${DIGEST_SUMMARY_MAX_CHARS} characters). Write in the same language as the document itself. Content only, no preamble.` },
        { role: 'user', content: `File name: ${name}\n\n${input}` }
      ],
      temperature: 0.2,
      max_tokens: 512
    }),
    signal: AbortSignal.timeout(60000)
  });
  if (!response.ok) throw new Error(`Digest summary LLM failed (${response.status}).`);
  const payload = (await response.json()) as { choices?: { message?: { content?: unknown } }[] };
  const content = payload?.choices?.[0]?.message?.content;
  const summary = typeof content === 'string' ? content.trim() : '';
  if (!summary) throw new Error('Digest summary LLM returned empty.');
  return summary.length > DIGEST_SUMMARY_MAX_CHARS ? `${summary.slice(0, DIGEST_SUMMARY_MAX_CHARS)}…` : summary;
}

/**
 * Generate + cache `digest.summary` once per file. Called on first full
 * `read_file` or Knowledge save. No-ops when a summary exists, attempts are
 * exhausted, or another call is in flight. Never throws.
 */
export async function ensureDigestSummary(
  env: Env,
  owner: { orgId: string; userId: string },
  fileId: string,
  fullText: string
): Promise<string | null> {
  const row = await env.DB.prepare(
    'SELECT id, digest_json, digest_status FROM agent_uploads WHERE id = ? AND org_id = ? AND user_id = ?'
  )
    .bind(fileId, owner.orgId, owner.userId)
    .first<Pick<UploadRowLike, 'id' | 'digest_json' | 'digest_status'>>();
  if (!row) return null;
  const digest = parseDigest(row);
  if (digest?.summary) return digest.summary;
  if ((digest?.summaryAttempts ?? 0) >= DIGEST_SUMMARY_MAX_ATTEMPTS) return null;
  if (summaryInflight.has(fileId) || summaryActive >= DIGEST_SUMMARY_CONCURRENCY) return digest?.summary ?? null;
  summaryInflight.add(fileId);
  summaryActive += 1;
  try {
    const nameRow = await env.DB.prepare('SELECT name FROM agent_uploads WHERE id = ?').bind(fileId).first<{ name: string }>();
    const summary = await generateDigestSummary(env, nameRow?.name ?? fileId, fullText);
    const next: FileDigest = capDigest({ ...(digest ?? { version: 1 as const, kind: 'document' }), summary });
    await env.DB.prepare('UPDATE agent_uploads SET digest_json = ?, digest_updated_at = ? WHERE id = ?')
      .bind(JSON.stringify(next), new Date().toISOString(), fileId)
      .run();
    return summary;
  } catch (error) {
    console.error('digest summary failed', { fileId, error: error instanceof Error ? error.message : String(error) });
    try {
      const next: FileDigest = {
        ...(digest ?? { version: 1 as const, kind: 'document' }),
        summaryAttempts: (digest?.summaryAttempts ?? 0) + 1
      };
      await env.DB.prepare('UPDATE agent_uploads SET digest_json = ?, digest_updated_at = ? WHERE id = ?')
        .bind(JSON.stringify(next), new Date().toISOString(), fileId)
        .run();
    } catch {
      // Attempts bookkeeping is best-effort.
    }
    return null;
  } finally {
    summaryInflight.delete(fileId);
    summaryActive -= 1;
  }
}

/** Read the stored paged text for a file (null when no digest text yet). */
export async function readDigestText(env: Env, orgId: string, fileId: string): Promise<DigestTextDoc | null> {
  try {
    const output = (await (digestS3For(env).send as (c: unknown) => Promise<{ Body?: unknown }>)(
      new GetObjectCommand({ Bucket: digestBucketFor(env), Key: digestTextKey(orgId, fileId) })
    )) as { Body?: unknown };
    const body = output?.Body;
    if (!body) return null;
    let bytes: Uint8Array;
    if (body instanceof ReadableStream) {
      bytes = new Uint8Array(await new Response(body).arrayBuffer());
    } else {
      const chunks: Uint8Array[] = [];
      for await (const chunk of body as unknown as AsyncIterable<Uint8Array | string>) {
        chunks.push(typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk);
      }
      const total = chunks.reduce((n, c) => n + c.length, 0);
      bytes = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        bytes.set(c, off);
        off += c.length;
      }
    }
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as DigestTextDoc;
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.pages)) return null;
    return parsed;
  } catch {
    return null;
  }
}

// ── Lexical retrieval over stored paged text (no embedding, P2) ──

export interface LexicalHit {
  page: number;
  text: string;
  score: number;
}

function tokenizeLexical(text: string): string[] {
  const tokens: string[] = [];
  const lowered = text.toLowerCase();
  // CJK bigrams + latin words: cheap BM25-lite without a tokenizer dep.
  const latin = lowered.match(/[a-z0-9_]{2,}/g) ?? [];
  for (const w of latin) tokens.push(w);
  const cjk = lowered.match(/[\u4e00-\u9fff]/g) ?? [];
  for (let i = 0; i < cjk.length; i += 1) {
    tokens.push(cjk[i]!);
    if (i + 1 < cjk.length) tokens.push(`${cjk[i]}${cjk[i + 1]}`);
  }
  return tokens;
}

/** Pure in-memory keyword scoring over pages; deterministic, no embedding. */
export function scoreLexicalPages(query: string, pages: DigestTextPage[], topK: number): LexicalHit[] {
  const queryTokens = new Set(tokenizeLexical(query));
  if (!queryTokens.size) return [];
  const scored = pages.map((p) => {
    const pageTokens = tokenizeLexical(p.text);
    if (!pageTokens.length) return { page: p.page, text: p.text, score: 0 };
    const counts = new Map<string, number>();
    for (const t of pageTokens) counts.set(t, (counts.get(t) ?? 0) + 1);
    let score = 0;
    for (const q of queryTokens) {
      const tf = counts.get(q) ?? 0;
      if (tf > 0) score += (tf / (tf + 1.2)) * Math.log(1 + pageTokens.length / tf);
    }
    return { page: p.page, text: p.text, score: score / Math.sqrt(pageTokens.length) };
  });
  return scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(1, Math.min(topK, 10)));
}

/** F3 (post-review): OCR running-state TTL (env OCR_RUNNING_TIMEOUT_MS). */
export function ocrRunningTimeoutMs(env: Env): number {
  const raw = Number((env.OCR_RUNNING_TIMEOUT_MS ?? '').toString().trim());
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_OCR_RUNNING_TIMEOUT_MS;
}

export interface OcrRunningState {
  status?: unknown;
  updatedAt?: unknown;
}

/** True when a stored running state is still fresh. Missing/invalid
 *  updatedAt counts as stale (fail-safe: a restart must free the slot). */
export function isOcrRunningFresh(
  ocr: OcrRunningState | null | undefined,
  nowMs: number,
  timeoutMs: number
): boolean {
  if (!ocr || ocr.status !== 'running') return false;
  const updatedAt = typeof ocr.updatedAt === 'string' ? Date.parse(ocr.updatedAt) : NaN;
  if (!Number.isFinite(updatedAt)) return false;
  return nowMs - updatedAt < timeoutMs;
}
