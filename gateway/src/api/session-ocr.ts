import { failure, json } from '../lib/http';
import type { Env, Identity } from '../types';
import { requireMfaComplianceForActiveOrg } from '../auth/mfa-enforcement';
import { DEFAULT_CONNECTOR_URL, headersFn } from '../connectors/connector';
import { publishWorkspaceEvent } from '../notifications/stream-registry';
import { digestTextKey, paginateText, extractOutline, detectLanguage, digestTitle, isOcrRunningFresh, ocrRunningTimeoutMs } from '../agents/file-digest';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

type S3Like = { send(command: unknown): Promise<unknown> };
let testS3Client: S3Like | undefined;
/** Test hook — stub the text.json write without MinIO. */
export function __setSessionOcrS3ClientForTests(client: S3Like | undefined): void {
  testS3Client = client;
}
function ocrS3For(env: Env): S3Like {
  if (testS3Client) return testS3Client;
  return new S3Client({
    endpoint: env.MINIO_ENDPOINT,
    region: env.S3_REGION || 'us-east-1',
    forcePathStyle: true,
    credentials: { accessKeyId: env.MINIO_ACCESS_KEY ?? '', secretAccessKey: env.MINIO_SECRET_KEY ?? '' }
  }) as unknown as S3Like;
}

export const DEFAULT_OCR_MAX_PAGES = 200;
export const DEFAULT_OCR_MAX_RUNNING_PER_USER = 1;
export const DEFAULT_OCR_MAX_RUNNING_PER_ORG = 3;

function ocrMaxPages(env: Env): number {
  const raw = Number((env.OCR_MAX_PAGES ?? '').toString().trim());
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_OCR_MAX_PAGES;
}
function ocrMaxPerUser(env: Env): number {
  const raw = Number((env.OCR_MAX_RUNNING_PER_USER ?? '').toString().trim());
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_OCR_MAX_RUNNING_PER_USER;
}
function ocrMaxPerOrg(env: Env): number {
  const raw = Number((env.OCR_MAX_RUNNING_PER_ORG ?? '').toString().trim());
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_OCR_MAX_RUNNING_PER_ORG;
}

export interface OcrState {
  status: 'none' | 'queued' | 'running' | 'ready' | 'failed';
  updatedAt?: string;
  pages?: number;
  error?: string;
}

function readOcrState(digestJson: string | null): OcrState {
  if (!digestJson) return { status: 'none' };
  try {
    const ocr = (JSON.parse(digestJson) as { ocr?: OcrState }).ocr;
    if (ocr && (ocr.status === 'queued' || ocr.status === 'running' || ocr.status === 'ready' || ocr.status === 'failed')) {
      return ocr;
    }
  } catch {
    // Unparseable digest — treat as no OCR state.
  }
  return { status: 'none' };
}

async function writeOcrState(
  env: Env,
  orgId: string,
  userId: string,
  fileId: string,
  state: OcrState
): Promise<void> {
  const row = await env.DB.prepare('SELECT digest_json AS digestJson FROM agent_uploads WHERE id = ? AND org_id = ? AND user_id = ?')
    .bind(fileId, orgId, userId)
    .first<{ digestJson: string | null }>();
  let digest: Record<string, unknown> = {};
  try {
    digest = row?.digestJson ? (JSON.parse(row.digestJson) as Record<string, unknown>) : {};
  } catch {
    digest = {};
  }
  digest.ocr = { ...state, updatedAt: new Date().toISOString() };
  await env.DB.prepare('UPDATE agent_uploads SET digest_json = ?, digest_status = ?, digest_updated_at = ? WHERE id = ? AND org_id = ? AND user_id = ?')
    .bind(JSON.stringify(digest), 'ready', new Date().toISOString(), fileId, orgId, userId)
    .run();
}

async function countRunningOcr(env: Env, orgId: string, userId?: string): Promise<number> {
  // LIKE over the JSON blob (no JSON operators — must run on sqlite + PG).
  // JSON.stringify emits no spaces, so the compact fragment is stable.
  // F3: stale running states (older than the TTL) don't hold a slot —
  // filter them in JS (running rows are few by construction).
  const timeoutMs = ocrRunningTimeoutMs(env);
  const nowMs = Date.now();
  const pattern = '%"ocr":{"status":"running"%';
  const rows = userId
    ? await env.DB.prepare('SELECT digest_json AS digestJson FROM agent_uploads WHERE org_id = ? AND user_id = ? AND digest_json LIKE ?')
        .bind(orgId, userId, pattern)
        .all<{ digestJson: string | null }>()
    : await env.DB.prepare('SELECT digest_json AS digestJson FROM agent_uploads WHERE org_id = ? AND digest_json LIKE ?')
        .bind(orgId, pattern)
        .all<{ digestJson: string | null }>();
  let fresh = 0;
  for (const row of rows.results) {
    try {
      const ocr = row.digestJson ? (JSON.parse(row.digestJson) as { ocr?: { status?: unknown; updatedAt?: unknown } }).ocr : null;
      if (isOcrRunningFresh(ocr ?? null, nowMs, timeoutMs)) fresh += 1;
    } catch {
      // Unparseable digest — not a live run.
    }
  }
  return fresh;
}

/**
 * F3: repair my stale running states (restart/timeout leftovers) by
 * marking them failed, freeing the concurrency slot. Returns the count
 * repaired. Chosen over GET-time rewrites: no extra writes on reads;
 * display treats stale running as failed regardless (see thread-items).
 */
export async function repairStaleRunningOcr(env: Env, owner: { orgId: string; userId: string }): Promise<number> {
  const timeoutMs = ocrRunningTimeoutMs(env);
  const nowMs = Date.now();
  const pattern = '%"ocr":{"status":"running"%';
  const rows = await env.DB.prepare('SELECT id, digest_json AS digestJson FROM agent_uploads WHERE org_id = ? AND user_id = ? AND digest_json LIKE ?')
    .bind(owner.orgId, owner.userId, pattern)
    .all<{ id: string; digestJson: string | null }>();
  let repaired = 0;
  for (const row of rows.results) {
    let ocr: { status?: unknown; updatedAt?: unknown } | null = null;
    try {
      ocr = row.digestJson ? (JSON.parse(row.digestJson) as { ocr?: { status?: unknown; updatedAt?: unknown } }).ocr ?? null : null;
    } catch {
      ocr = null;
    }
    if (ocr && ocr.status === 'running' && !isOcrRunningFresh(ocr, nowMs, timeoutMs)) {
      try {
        await writeOcrState(env, owner.orgId, owner.userId, row.id, { status: 'failed', error: 'OCR run expired (service restart or timeout) — retry to run again.' });
        publishWorkspaceEvent(owner.userId, { type: 'workspace_item_updated', fileId: row.id, ocrStatus: 'failed' });
        repaired += 1;
      } catch {
        // Best-effort repair; the display path treats stale as failed anyway.
      }
    }
  }
  return repaired;
}

/**
 * F3: conditional claim — set queued only when not (fresh-)running.
 * Narrows the check-then-set race to a single UPDATE; returns false when
 * another run holds the slot. Residual TOCTOU between countRunningOcr and
 * this claim is documented (fail-closed: a duplicate claim self-reports
 * already-running instead of double-running).
 */
async function claimOcrQueued(env: Env, owner: { orgId: string; userId: string }, fileId: string): Promise<boolean> {
  const timeoutMs = ocrRunningTimeoutMs(env);
  const nowMs = Date.now();
  const row = await env.DB.prepare('SELECT digest_json AS digestJson FROM agent_uploads WHERE id = ? AND org_id = ? AND user_id = ?')
    .bind(fileId, owner.orgId, owner.userId)
    .first<{ digestJson: string | null }>();
  let ocr: { status?: unknown; updatedAt?: unknown } | null = null;
  try {
    ocr = row?.digestJson ? (JSON.parse(row.digestJson) as { ocr?: { status?: unknown; updatedAt?: unknown } }).ocr ?? null : null;
  } catch {
    ocr = null;
  }
  if (isOcrRunningFresh(ocr, nowMs, timeoutMs)) return false;
  let prev: Record<string, unknown> = {};
  try {
    prev = row?.digestJson ? (JSON.parse(row.digestJson) as Record<string, unknown>) : {};
  } catch {
    prev = {};
  }
  const queuedAt = new Date().toISOString();
  const updated = await env.DB.prepare(
    `UPDATE agent_uploads SET digest_json = ?, digest_status = ?, digest_updated_at = ? WHERE id = ? AND org_id = ? AND user_id = ? AND (digest_json IS NULL OR digest_json NOT LIKE ?)`
  )
    .bind(
      JSON.stringify({ ...prev, ocr: { status: 'queued', updatedAt: queuedAt } }),
      'ready',
      queuedAt,
      fileId,
      owner.orgId,
      owner.userId,
      '%"ocr":{"status":"running"%'
    )
    .run();
  const changes = (updated as unknown as { meta?: { changes?: number } }).meta?.changes ?? 0;
  if (changes === 0) return false;
  publishWorkspaceEvent(owner.userId, { type: 'workspace_item_updated', fileId, ocrStatus: 'queued' });
  return true;
}

/**
 * Detached session OCR: docling-with-OCR via the connector (busy-aware),
 * then overwrite the session text.json + refresh the digest (needs_ocr
 * cleared). Temporary files only — no chunks, no embeddings. Never throws;
 * completion (ready/failed/busy-backoff) publishes workspace_item_updated
 * over the notification stream (frontends that don't know the type ignore
 * it safely). The agent reads the fresh text on the NEXT turn.
 */
export async function runSessionFileOcr(env: Env, owner: { orgId: string; userId: string }, fileId: string): Promise<void> {
  const fail = async (error: string) => {
    try {
      await writeOcrState(env, owner.orgId, owner.userId, fileId, { status: 'failed', error });
      publishWorkspaceEvent(owner.userId, { type: 'workspace_item_updated', fileId, ocrStatus: 'failed', error });
    } catch {
      // Status publish is best-effort.
    }
  };
  const upload = await env.DB.prepare(
    'SELECT id, org_id AS orgId, name, mime, kind, storage_key AS storageKey, schema_json AS schemaJson, digest_json AS digestJson FROM agent_uploads WHERE id = ? AND org_id = ? AND user_id = ?'
  )
    .bind(fileId, owner.orgId, owner.userId)
    .first<{ id: string; orgId: string; name: string; mime: string; kind: string; storageKey: string; schemaJson: string | null; digestJson: string | null }>();
  if (!upload) return;
  // Page cap (env, default 200): refuse huge scans with a clear message.
  let pages = 0;
  try {
    const digest = upload.digestJson ? (JSON.parse(upload.digestJson) as { pages?: unknown }) : null;
    if (typeof digest?.pages === 'number') pages = digest.pages;
  } catch {
    pages = 0;
  }
  if (!pages) {
    try {
      const schema = upload.schemaJson ? (JSON.parse(upload.schemaJson) as { pages?: unknown }) : null;
      if (typeof schema?.pages === 'number') pages = schema.pages;
    } catch {
      pages = 0;
    }
  }
  if (pages > ocrMaxPages(env)) {
    await fail(`Too many pages (${pages}; limit ${ocrMaxPages(env)}). Split the file or ask for a smaller range.`);
    return;
  }
  await writeOcrState(env, owner.orgId, owner.userId, fileId, { status: 'running', pages: pages || undefined });
  publishWorkspaceEvent(owner.userId, { type: 'workspace_item_updated', fileId, ocrStatus: 'running' });
  const baseUrl = env.CONNECTOR_ORIGIN || DEFAULT_CONNECTOR_URL;
  const bucket = env.MINIO_BUCKET || 'chainlake-agent-files';
  let text: string;
  try {
    // 20-minute budget: docling OCR on multi-page scans is CPU-bound and
    // slow. Detached only — never behind a browser request.
    const response = await fetch(`${baseUrl}/files/parse`, {
      method: 'POST',
      headers: headersFn(env),
      body: JSON.stringify({ bucket, key: upload.storageKey, mime: upload.mime, engine: 'docling', ocr: true }),
      signal: AbortSignal.timeout(20 * 60 * 1000)
    });
    if (response.status === 503) {
      const retryAfter = response.headers.get('retry-after');
      await writeOcrState(env, owner.orgId, owner.userId, fileId, {
        status: 'queued',
        pages: pages || undefined,
        error: `Docling is busy${retryAfter ? ` (retry after ${retryAfter}s)` : ''} — queued, try again shortly.`
      });
      publishWorkspaceEvent(owner.userId, { type: 'workspace_item_updated', fileId, ocrStatus: 'queued' });
      return;
    }
    if (!response.ok) {
      const detail = await response.text().then((t) => t.slice(0, 300)).catch(() => '');
      throw new Error(`OCR parse failed (${response.status}${detail ? `: ${detail}` : ''}).`);
    }
    const payload = (await response.json()) as { text?: unknown };
    if (typeof payload?.text !== 'string' || !payload.text.trim()) throw new Error('OCR returned no text.');
    text = payload.text;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/busy|overloaded|503|retry/i.test(message)) {
      await writeOcrState(env, owner.orgId, owner.userId, fileId, { status: 'queued', pages: pages || undefined, error: 'Docling is busy — queued, try again shortly.' });
      publishWorkspaceEvent(owner.userId, { type: 'workspace_item_updated', fileId, ocrStatus: 'queued' });
      return;
    }
    // F5: transport-level failures (timeout, refused connection, DNS,
    // stalled model download) are transient — stay queued instead of
    // burning the run as failed. The connector has no dedicated
    // "model not ready" signal; the 20-min abort is the backstop.
    if (/timeout|aborterror|fetch failed|econn|enotfound|eai_again|socket|network|download/i.test(message)) {
      await writeOcrState(env, owner.orgId, owner.userId, fileId, { status: 'queued', pages: pages || undefined, error: 'OCR endpoint unreachable — queued, try again shortly.' });
      publishWorkspaceEvent(owner.userId, { type: 'workspace_item_updated', fileId, ocrStatus: 'queued' });
      return;
    }
    await fail(message.length > 300 ? `${message.slice(0, 300)}…` : message);
    return;
  }
  // Overwrite the session text + refresh the digest (OCR clears needs_ocr).
  try {
    const { pages: stored } = paginateText(text, 'page');
    const s3 = ocrS3For(env);
    await (s3.send as (c: unknown) => Promise<unknown>)(
      new PutObjectCommand({
        Bucket: bucket,
        Key: digestTextKey(owner.orgId, fileId),
        Body: new TextEncoder().encode(JSON.stringify({ version: 1, paged: stored.length > 1, totalChars: text.length, pages: stored })),
        ContentType: 'application/json'
      })
    );
    const row = await env.DB.prepare('SELECT digest_json AS digestJson FROM agent_uploads WHERE id = ?')
      .bind(fileId)
      .first<{ digestJson: string | null }>();
    let digest: Record<string, unknown> = {};
    try {
      digest = row?.digestJson ? (JSON.parse(row.digestJson) as Record<string, unknown>) : {};
    } catch {
      digest = {};
    }
    const next = {
      ...digest,
      kind: 'document',
      pages: stored.length,
      chars: text.length,
      title: digestTitle(upload.name, text),
      outline: extractOutline(text),
      language: detectLanguage(text),
      needsOcr: false,
      ocr: { status: 'ready', pages: stored.length, updatedAt: new Date().toISOString() }
    };
    await env.DB.prepare('UPDATE agent_uploads SET digest_json = ?, digest_status = ?, digest_updated_at = ? WHERE id = ?')
      .bind(JSON.stringify(next).slice(0, 4000), 'ready', new Date().toISOString(), fileId)
      .run();
    publishWorkspaceEvent(owner.userId, { type: 'workspace_item_updated', fileId, ocrStatus: 'ready', pages: stored.length });
  } catch (error) {
    await fail(error instanceof Error ? error.message : 'Could not store OCR text.');
  }
}

/** POST /api/ai-chat/files/:id/ocr — trigger OCR (ephemeral) or OCR index (saved). */
export async function handleSessionFileOcr(env: Env, ctx: Identity, fileId: string, request: Request): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;
  const upload = await env.DB.prepare(
    'SELECT id, name, kind, is_ephemeral AS isEphemeral, digest_json AS digestJson, schema_json AS schemaJson FROM agent_uploads WHERE id = ? AND org_id = ? AND user_id = ?'
  )
    .bind(fileId, ctx.orgId, ctx.sub)
    .first<{ id: string; name: string; kind: string; isEphemeral: number | null; digestJson: string | null; schemaJson: string | null }>();
  if (!upload) return failure('File not found.', 404);
  if (upload.kind !== 'document') return failure('Only documents use OCR.', 400);
  // Saved files: full index with OCR on (the Knowledge pipeline).
  if ((upload.isEphemeral ?? 1) === 0) {
    const { startFileReindex } = await import('./documents');
    const started = await startFileReindex(env, ctx, fileId, { ocr: true });
    if (!started.ok) return started.response;
    return json({ success: true, data: { fileId, mode: 'index', status: started.data.status } });
  }
  const owner = { orgId: ctx.orgId, userId: ctx.sub };
  // F3: repair my stale running states first (restart/timeout leftovers) —
  // a stale `running` on this file then falls through to a fresh start.
  await repairStaleRunningOcr(env, owner);
  const fresh = readOcrState(upload.digestJson);
  if (fresh.status === 'running' && isOcrRunningFresh(fresh, Date.now(), ocrRunningTimeoutMs(env))) {
    return json({ success: true, data: { fileId, mode: 'session', ocrStatus: 'running', alreadyRunning: true } });
  }
  if (fresh.status === 'ready') {
    return json({ success: true, data: { fileId, mode: 'session', ocrStatus: 'ready', alreadyRunning: true } });
  }
  // Limits: per-user 1 running, per-org 3 running (env-configurable).
  // Stale runs don't hold slots (filtered in countRunningOcr).
  const [userRunning, orgRunning] = await Promise.all([
    countRunningOcr(env, ctx.orgId, ctx.sub),
    countRunningOcr(env, ctx.orgId)
  ]);
  if (userRunning >= ocrMaxPerUser(env)) {
    return failure('You already have an OCR task running — wait for it to finish first.', 429);
  }
  if (orgRunning >= ocrMaxPerOrg(env)) {
    return failure('Too many OCR tasks running in this organization — try again shortly.', 429);
  }
  // Conditional claim narrows the check-then-set race to one UPDATE.
  if (!(await claimOcrQueued(env, owner, fileId))) {
    return failure('An OCR task for this file just started — wait for it to finish first.', 429);
  }
  // Detached: survives the response (same pattern as the document index).
  void runSessionFileOcr(env, owner, fileId).catch((error) => {
    console.error('session OCR worker failed', { fileId, error: error instanceof Error ? error.message : String(error) });
  });
  return json({ success: true, data: { fileId, mode: 'session', ocrStatus: 'queued' } }, 202);
}
