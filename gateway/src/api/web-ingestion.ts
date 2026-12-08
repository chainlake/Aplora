import { requireMfaComplianceForActiveOrg } from '../auth/mfa-enforcement';
import { DEFAULT_CONNECTOR_URL, headersFn } from '../connectors/connector';
import { failure, json } from '../lib/http';
import {
  bucketFor,
  buildTableSheets,
  classifyUploadKind,
  createWebUploadFromBytes,
  sheetsFromSchemaJson
} from './agent-files';
import { startFileReindex } from './documents';
import type { Env, Identity } from '../types';
import { uploadOwnerOrgIds } from './upload-scope';

/**
 * Plan 009: web-ingestion Gateway handlers. Thin orchestration over the
 * frozen Plan 008 `POST /web/fetch` connector contract — tools call these
 * handlers via makeJsonRequest, never the connector or storage directly.
 *
 * - POST /api/web/fetch   → validate args, call connector, cache + return
 *   the result with a Gateway resourceId (no persistence — inspect-first).
 * - POST /api/web/ingest  → persist chosen assets (knowledge and/or
 *   data_prep) as new agent_uploads rows via the existing upload path.
 * - GET  /api/web/sources → org-visible web-sourced uploads with derived
 *   status (computed, not stored).
 * - POST /api/web/refresh → re-fetch an origin URL, hash-gate, mint a new
 *   row on change (old rows stay as history; refresh never deletes).
 *
 * Decisions recorded per the plan:
 * - `origin_fetched_at` does NOT exist: fetched-at is the row's created_at
 *   (a fresh row IS the fetch).
 * - Domain allowlisting is per-call: `allowed_domains` entries are validated
 *   as bare registrable domains, and crawls default the scope to the seed
 *   URL's host when the caller passes none. There is no org-level domain
 *   list; the connector enforces the crawl scope server-side.
 * - Reads are owner-scoped (org_id + user_id), like every other uploads
 *   read path — "org-visible" means "visible to the owning caller", so
 *   cross-org access denies by construction and upload ownership stays
 *   caller-scoped (Plan 002 resolveSources is untouched).
 */

const CONNECTOR_FETCH_TIMEOUT_MS = 55_000;
const MAX_URL_LENGTH = 2000;
const MAX_LIST_LIMIT = 100;
const MAX_ALLOWED_DOMAINS = 20;
const MAX_PATTERNS = 50;
const MAX_PATTERN_LENGTH = 500;
const MAX_EXTRACT_SELECTORS = 20;

/** Stable error codes surfaced from the frozen Plan 008 contract. */
export const WEB_FETCH_ERROR_CODES = [
  'fetch_failed',
  'blocked_robots',
  'blocked_ssrf',
  'unsupported_mode',
  'budget_exceeded'
] as const;

export type WebFetchMode = 'auto' | 'static';

export interface WebFetchArgs {
  url: string;
  mode: WebFetchMode;
  maxPages: number;
  maxDepth: number;
  allowedDomains: string[];
  includePatterns: string[];
  excludePatterns: string[];
  waitForSelector?: string;
  extract: string[];
  includeLinks: boolean;
  includeTables: boolean;
}

export interface WebFetchedTable {
  columns: string[];
  rows: unknown[][];
  rowCount: number;
}

export interface WebFetchResult {
  url: string;
  finalUrl: string;
  title: string;
  fetchMode: string;
  markdown: string;
  tables: WebFetchedTable[];
  links: string[];
  warnings: string[];
  pagesFetched: number;
  pagesFailed: number;
  fetchedAt: string;
}

let webFetchForTests: typeof fetch | undefined;

/** Test hook — stub the connector fetch (mirrors __setDatasetFetchForTests). */
export function __setWebFetchForTests(fetcher: typeof fetch | undefined): void {
  webFetchForTests = fetcher;
}

interface CachedFetch {
  orgId: string;
  userId: string;
  result: WebFetchResult;
  cachedAt: number;
}

/**
 * Inspect-first resource cache: fetch persists nothing, so the resourceId
 * handed to the model resolves here at ingest time. In-memory, 15 min TTL,
 * capped at 500 entries — a miss (cross-isolate or expired) is a 404 with
 * guidance to re-fetch or pass the fetch result inline, never a silent
 * wrong-org hit (entries are org+user bound).
 */
const fetchCache = new Map<string, CachedFetch>();
const FETCH_CACHE_TTL_MS = 15 * 60 * 1000;
const FETCH_CACHE_MAX = 500;

/** Test hook — drop cached fetch results for isolation between tests. */
export function __clearWebFetchCacheForTests(): void {
  fetchCache.clear();
}

function cacheFetchResult(orgId: string, userId: string, result: WebFetchResult): string {
  const now = Date.now();
  if (fetchCache.size >= FETCH_CACHE_MAX) {
    for (const [id, entry] of fetchCache) {
      if (now - entry.cachedAt > FETCH_CACHE_TTL_MS) fetchCache.delete(id);
      if (fetchCache.size < FETCH_CACHE_MAX) break;
    }
    if (fetchCache.size >= FETCH_CACHE_MAX) {
      const oldest = fetchCache.keys().next();
      if (!oldest.done) fetchCache.delete(oldest.value);
    }
  }
  const id = crypto.randomUUID();
  fetchCache.set(id, { orgId, userId, result, cachedAt: now });
  return id;
}

function takeCachedFetch(orgId: string, userId: string, resourceId: string): WebFetchResult | null {
  const entry = fetchCache.get(resourceId);
  if (!entry) return null;
  if (Date.now() - entry.cachedAt > FETCH_CACHE_TTL_MS) {
    fetchCache.delete(resourceId);
    return null;
  }
  if (entry.orgId !== orgId || entry.userId !== userId) return null;
  return entry.result;
}

/**
 * Strict web-URL gate: absolute http(s) only, no embedded credentials.
 * Rejects buckets/keys/credentials/object URIs (s3://, minio://,
 * file://, userinfo-bearing URLs) at the schema boundary.
 */
export function parseWebUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if (!parsed.hostname) return null;
  return parsed.toString();
}

function normalizeDomainEntry(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.length > 253) return null;
  const bare = trimmed.startsWith('*.') ? trimmed.slice(2) : trimmed;
  if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(bare)) return null;
  if (bare.includes('..') || !bare.includes('.')) return null;
  if (trimmed.includes('/') || trimmed.includes(':') || trimmed.includes('?') || trimmed.includes('#')) return null;
  return trimmed;
}

function parseStringList(raw: unknown, maxItems: number, maxLength: number): string[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > maxItems) return null;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') return null;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > maxLength) return null;
    out.push(trimmed);
  }
  return out;
}

function parseFetchArgs(body: Record<string, unknown>): WebFetchArgs | null {
  const url = parseWebUrl(body.url);
  if (!url) return null;
  const mode = body.mode === undefined ? 'auto' : body.mode;
  if (mode !== 'auto' && mode !== 'static') return null;
  const maxPages = body.max_pages === undefined ? 1 : body.max_pages;
  if (!Number.isInteger(maxPages) || (maxPages as number) < 1 || (maxPages as number) > 20) return null;
  const maxDepth = body.max_depth === undefined ? 0 : body.max_depth;
  if (!Number.isInteger(maxDepth) || (maxDepth as number) < 0 || (maxDepth as number) > 2) return null;
  const includePatterns = parseStringList(body.include_patterns, MAX_PATTERNS, MAX_PATTERN_LENGTH);
  if (!includePatterns) return null;
  const excludePatterns = parseStringList(body.exclude_patterns, MAX_PATTERNS, MAX_PATTERN_LENGTH);
  if (!excludePatterns) return null;
  const extract = parseStringList(body.extract, MAX_EXTRACT_SELECTORS, MAX_PATTERN_LENGTH);
  if (!extract) return null;
  let allowedDomains: string[] | null = null;
  if (body.allowed_domains !== undefined) {
    if (!Array.isArray(body.allowed_domains) || body.allowed_domains.length > MAX_ALLOWED_DOMAINS) return null;
    allowedDomains = [];
    for (const entry of body.allowed_domains) {
      const normalized = normalizeDomainEntry(entry);
      if (!normalized) return null;
      allowedDomains.push(normalized);
    }
  }
  if (allowedDomains === null) {
    // Default crawl scope to the seed host (registrable-domain approximation:
    // the full hostname — the connector enforces the scope server-side).
    allowedDomains = (maxPages as number) > 1 || (maxDepth as number) > 0 ? [new URL(url).hostname.toLowerCase()] : [];
  }
  let waitForSelector: string | undefined;
  if (body.wait_for_selector !== undefined) {
    if (typeof body.wait_for_selector !== 'string') return null;
    const trimmed = body.wait_for_selector.trim();
    if (!trimmed || trimmed.length > MAX_PATTERN_LENGTH) return null;
    waitForSelector = trimmed;
  }
  if (body.include_links !== undefined && typeof body.include_links !== 'boolean') return null;
  if (body.include_tables !== undefined && typeof body.include_tables !== 'boolean') return null;
  return {
    url,
    mode,
    maxPages: maxPages as number,
    maxDepth: maxDepth as number,
    allowedDomains,
    includePatterns,
    excludePatterns,
    ...(waitForSelector !== undefined ? { waitForSelector } : {}),
    extract,
    includeLinks: body.include_links === undefined ? false : (body.include_links as boolean),
    includeTables: body.include_tables === undefined ? true : (body.include_tables as boolean)
  };
}

function asStringArray(value: unknown, cap: number): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.slice(0, 2000))
    .slice(0, cap);
}

function asNonNegativeInt(value: unknown): number {
  return Number.isInteger(value) && (value as number) >= 0 ? (value as number) : 0;
}

/**
 * Defensive parse of the frozen Plan 008 response. Unknown extra fields are
 * ignored; malformed table entries are dropped (never trusted blindly).
 */
export function parseConnectorFetchResult(raw: unknown): WebFetchResult | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.markdown !== 'string') return null;
  const tables: WebFetchedTable[] = [];
  if (Array.isArray(record.tables)) {
    for (const entry of record.tables.slice(0, 50)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const table = entry as Record<string, unknown>;
      if (!Array.isArray(table.columns)) continue;
      const columns = table.columns.map(String).slice(0, 200);
      if (columns.length === 0) continue;
      const rows: unknown[][] = [];
      if (Array.isArray(table.rows)) {
        for (const row of table.rows.slice(0, 5000)) {
          if (Array.isArray(row)) rows.push(row.slice(0, columns.length));
          else if (row && typeof row === 'object') {
            rows.push(columns.map((col) => (row as Record<string, unknown>)[col] ?? null));
          }
        }
      }
      const rowCount = Number.isInteger(table.row_count) && (table.row_count as number) >= 0
        ? (table.row_count as number)
        : rows.length;
      tables.push({ columns, rows, rowCount });
    }
  }
  return {
    url: typeof record.url === 'string' ? record.url.slice(0, MAX_URL_LENGTH) : '',
    finalUrl: typeof record.final_url === 'string' ? record.final_url.slice(0, MAX_URL_LENGTH) : '',
    title: typeof record.title === 'string' ? record.title.slice(0, 500) : '',
    fetchMode: typeof record.fetch_mode === 'string' ? record.fetch_mode.slice(0, 20) : '',
    markdown: record.markdown,
    tables,
    links: asStringArray(record.links, 2000),
    warnings: asStringArray(record.warnings, 50),
    pagesFetched: asNonNegativeInt(record.pages_fetched),
    pagesFailed: asNonNegativeInt(record.pages_failed),
    fetchedAt: new Date().toISOString()
  };
}

function connectorErrorCode(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const error = record.error;
  if (!error || typeof error !== 'object' || Array.isArray(error)) return null;
  const code = (error as Record<string, unknown>).code;
  if (typeof code !== 'string') return null;
  return (WEB_FETCH_ERROR_CODES as readonly string[]).includes(code) ? code : null;
}

function connectorErrorMessage(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const error = record.error;
  if (!error || typeof error !== 'object' || Array.isArray(error)) return null;
  const message = (error as Record<string, unknown>).message;
  return typeof message === 'string' && message ? message.slice(0, 500) : null;
}

function fetchDenialResponse(code: string, message: string | null): Response {
  const safeMessage = message || 'Web fetch failed.';
  switch (code) {
    case 'blocked_ssrf':
      return json({ success: false, error: { message: safeMessage, code } }, 403);
    case 'blocked_robots':
      return json({ success: false, error: { message: safeMessage, code } }, 422);
    case 'unsupported_mode':
      return json({ success: false, error: { message: safeMessage, code } }, 400);
    case 'budget_exceeded':
      return json({ success: false, error: { message: safeMessage, code } }, 504);
    default:
      return json({ success: false, error: { message: safeMessage, code: 'fetch_failed' } }, 502);
  }
}

async function callConnectorFetch(env: Env, ctx: Identity, args: WebFetchArgs): Promise<WebFetchResult | Response> {
  const origin = (env.CONNECTOR_ORIGIN || DEFAULT_CONNECTOR_URL).replace(/\/$/, '');
  let response: Response;
  try {
    response = await (webFetchForTests ?? fetch)(`${origin}/web/fetch`, {
      method: 'POST',
      headers: headersFn(env),
      body: JSON.stringify({
        url: args.url,
        mode: args.mode,
        max_pages: args.maxPages,
        max_depth: args.maxDepth,
        allowed_domains: args.allowedDomains,
        include_patterns: args.includePatterns,
        exclude_patterns: args.excludePatterns,
        ...(args.waitForSelector !== undefined ? { wait_for_selector: args.waitForSelector } : {}),
        extract: args.extract,
        include_links: args.includeLinks,
        include_tables: args.includeTables,
        org_id: ctx.orgId
      }),
      signal: AbortSignal.timeout(CONNECTOR_FETCH_TIMEOUT_MS)
    });
  } catch {
    return json({ success: false, error: { message: 'Web fetch is temporarily unavailable.', code: 'fetch_failed' } }, 502);
  }
  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const code = connectorErrorCode(payload) ?? 'fetch_failed';
    return fetchDenialResponse(code, connectorErrorMessage(payload));
  }
  // Some connectors wrap success as {success:true,data:{...}}; accept both.
  const record = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null;
  const inner = record && record.success === true && record.data !== undefined ? record.data : payload;
  const parsed = parseConnectorFetchResult(inner);
  if (!parsed) {
    return json({ success: false, error: { message: 'Web fetch returned an invalid result.', code: 'fetch_failed' } }, 502);
  }
  if (!parsed.url) parsed.url = args.url;
  if (!parsed.finalUrl) parsed.finalUrl = parsed.url;
  return parsed;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as unknown as ArrayBuffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Tracking/ad params stripped for identity (never business params like `id`). */
const TRACKING_QUERY_PARAMS = /^(utm_.*|fbclid|gclid|dclid|msclkid|mc_[a-z0-9]*|_hs.*|yclid|igshid|vero_.*|mkt_tok(_id)?)$/i;

/**
 * Conservative origin normalization for dedup identity. Lowercases the
 * host, drops the fragment, strips tracking params only, sorts the rest,
 * drops default ports. Query ORDER and business params (e.g. `id`) are
 * preserved by sorting rather than dropping — two URLs that differ only in
 * param order or tracking junk share an identity; anything else does not.
 * Returns null for non-web URLs (caller falls back to always-create rather
 * than risk merging unrelated pages).
 */
export function normalizeWebOriginUrl(raw: string): string | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  parsed.hash = '';
  parsed.hostname = parsed.hostname.toLowerCase();
  if (
    (parsed.protocol === 'http:' && parsed.port === '80') ||
    (parsed.protocol === 'https:' && parsed.port === '443')
  ) {
    parsed.port = '';
  }
  const kept: Array<[string, string]> = [];
  parsed.searchParams.forEach((value, key) => {
    if (!TRACKING_QUERY_PARAMS.test(key)) kept.push([key, value]);
  });
  kept.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  parsed.search = '';
  for (const [key, value] of kept) parsed.searchParams.append(key, value);
  return parsed.toString();
}

/**
 * Durable content identity for one ingested asset: owner scope + channel +
 * normalized origin + content hash. Knowledge Markdown and Data Prep CSV
 * from the same page differ in kind/content hash and never share an
 * identity. Null when the origin cannot be normalized (fall back to
 * always-create — never merge on a guess).
 */
export async function webIngestDedupKey(input: {
  orgId: string;
  userId: string;
  kind: string;
  originUrl: string;
  contentSha256: string;
}): Promise<string | null> {
  const origin = normalizeWebOriginUrl(input.originUrl);
  if (!origin || !input.contentSha256) return null;
  const material = ['web_ingest/v1', input.orgId, input.userId, 'web_ingest', input.kind, origin, input.contentSha256].join('\n');
  return sha256Hex(new TextEncoder().encode(material));
}

interface DedupUploadRow {
  id: string;
  name: string;
  kind: string;
  mime: string;
  storage_key: string;
  table_slug: string | null;
  schema_json: string | null;
}

async function findDedupUpload(
  env: Env,
  orgId: string,
  userId: string,
  dedupKey: string
): Promise<DedupUploadRow | null> {
  if (!dedupKey) return null;
  try {
    return (
      (await env.DB.prepare(
        'SELECT id, name, kind, mime, storage_key, table_slug, schema_json FROM agent_uploads WHERE dedup_key = ? AND org_id IN (?, ?) AND user_id = ? AND superseded_by IS NULL LIMIT 1'
      )
        .bind(dedupKey, orgId, `user:${userId}`, userId)
        .first<DedupUploadRow>()) ?? null
    );
  } catch {
    return null;
  }
}

/**
 * Lazy backfill for pre-dedup rows: same owner/channel/kind/content hash
 * with an equivalent origin adopts the new identity instead of forcing a
 * duplicate. Prefers a documents-ready row so a failed legacy asset never
 * becomes canonical over a good one; the rest are linked by
 * supersedeOlderDuplicates after ingest.
 */
async function healLegacyDuplicate(
  env: Env,
  ctx: Identity,
  input: { kind: string; contentSha256: string; originUrl: string; dedupKey: string }
): Promise<DedupUploadRow | null> {
  const norm = normalizeWebOriginUrl(input.originUrl);
  if (!norm) return null;
  let candidates: DedupUploadRow[] & { origin_url?: unknown }[];
  try {
    const rows = await env.DB.prepare(
      `SELECT id, name, kind, mime, storage_key, table_slug, schema_json, origin_url, created_at
         FROM agent_uploads
        WHERE org_id = ? AND user_id = ? AND source = 'web_ingest' AND kind = ? AND sha256 = ? AND superseded_by IS NULL
        ORDER BY created_at DESC`
    )
      .bind(ctx.orgId, ctx.sub, input.kind, input.contentSha256)
      .all<DedupUploadRow & { origin_url: string | null; created_at: string }>();
    candidates = (rows?.results ?? []).filter(
      (row) => normalizeWebOriginUrl(row.origin_url ?? '') === norm
    );
  } catch {
    return null;
  }
  if (!candidates.length) return null;
  let canonical = candidates[0]!;
  if (input.kind === 'document' && candidates.length > 1) {
    for (const candidate of candidates) {
      try {
        const doc = await env.DB.prepare(
          'SELECT status, chunk_count FROM documents WHERE file_id = ? AND org_id IN (?, ?)'
        )
          .bind(candidate.id, ...uploadOwnerOrgIds(ctx))
          .first<{ status: string; chunk_count: number | null }>();
        if (doc?.status === 'ready' && (doc.chunk_count ?? 0) > 0) {
          canonical = candidate;
          break;
        }
      } catch {
        // Ignore lookup failures — fall back to newest.
      }
    }
  }
  try {
    await env.DB.prepare('UPDATE agent_uploads SET dedup_key = ? WHERE id = ? AND dedup_key IS NULL')
      .bind(input.dedupKey, canonical.id)
      .run();
  } catch {
    // Lost a concurrent heal race — the winner is addressable by key now.
    return findDedupUpload(env, ctx.orgId, ctx.sub, input.dedupKey);
  }
  return canonical;
}

/**
 * Make an existing web asset usable again without minting a new row.
 * Documents: ready-with-chunks reuses as-is; anything else re-runs the
 * failed/stale stage on the SAME fileId (retry, not duplication). Tables:
 * sheets present reuses as-is; otherwise the sheet parse is rebuilt in
 * place from the stored bytes.
 */
async function ensureWebAssetUsable(
  env: Env,
  ctx: Identity,
  row: DedupUploadRow
): Promise<{ reused: true; reprocessed: boolean } | { error: string }> {
  if (row.kind === 'document') {
    let doc: { status: string; chunk_count: number | null } | null = null;
    try {
      doc = await env.DB.prepare('SELECT status, chunk_count FROM documents WHERE file_id = ? AND org_id IN (?, ?)')
        .bind(row.id, ...uploadOwnerOrgIds(ctx))
        .first<{ status: string; chunk_count: number | null }>();
    } catch {
      doc = null;
    }
    if (doc?.status === 'ready' && (doc.chunk_count ?? 0) > 0) return { reused: true, reprocessed: false };
    try {
      const started = await startFileReindex(env, ctx, row.id, {});
      if (!started.ok) {
        let message = 'Document reindex could not be started.';
        try {
          const payload = (await started.response.json()) as { error?: { message?: unknown } };
          if (typeof payload?.error?.message === 'string' && payload.error.message) message = payload.error.message;
        } catch {
          // Keep the generic message.
        }
        return { error: message };
      }
      return { reused: true, reprocessed: true };
    } catch (error) {
      return { error: error instanceof Error ? error.message : 'Document reindex failed.' };
    }
  }
  if (sheetsFromSchemaJson(row.schema_json).length > 0) return { reused: true, reprocessed: false };
  try {
    const built = await buildTableSheets(
      env,
      bucketFor(env),
      row.storage_key,
      row.mime,
      row.name,
      row.table_slug ? `derived/${ctx.orgId}/${row.table_slug}` : undefined
    );
    if (!built.sheets.length) return { error: `Table "${row.name}" could not be parsed from the stored bytes.` };
    await env.DB.prepare('UPDATE agent_uploads SET schema_json = ? WHERE id = ?')
      .bind(built.schemaJson, row.id)
      .run();
    return { reused: true, reprocessed: true };
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Table re-parse failed.' };
  }
}

/**
 * Lazy reconciliation: link older same-identity rows at the canonical one so
 * normal listings show a single active asset. History rows are kept (never
 * deleted); direct id reads still serve them for audit.
 */
async function supersedeOlderDuplicates(
  env: Env,
  ctx: Identity,
  canonical: { id: string; kind: string; contentSha256: string; originUrl: string }
): Promise<number> {
  try {
    const norm = normalizeWebOriginUrl(canonical.originUrl);
    if (!norm) return 0;
    const rows = await env.DB.prepare(
      `SELECT id, origin_url FROM agent_uploads
        WHERE org_id = ? AND user_id = ? AND source = 'web_ingest' AND kind = ? AND sha256 = ?
          AND id != ? AND superseded_by IS NULL`
    )
      .bind(ctx.orgId, ctx.sub, canonical.kind, canonical.contentSha256, canonical.id)
      .all<{ id: string; origin_url: string | null }>();
    let linked = 0;
    for (const row of rows?.results ?? []) {
      if (normalizeWebOriginUrl(row.origin_url ?? '') !== norm) continue;
      await env.DB.prepare('UPDATE agent_uploads SET superseded_by = ? WHERE id = ? AND superseded_by IS NULL')
        .bind(canonical.id, row.id)
        .run();
      linked += 1;
    }
    return linked;
  } catch {
    return 0;
  }
}

function csvCell(value: unknown): string {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function tableToCsv(table: WebFetchedTable): string | null {
  if (table.columns.length === 0) return null;
  const lines = [table.columns.map(csvCell).join(',')];
  for (const row of table.rows) {
    lines.push(table.columns.map((_, index) => csvCell(row[index])).join(','));
  }
  return `${lines.join('\n')}\n`;
}

function pageBaseName(result: WebFetchResult): string {
  const host = (() => {
    try {
      return new URL(result.finalUrl || result.url).hostname;
    } catch {
      return 'page';
    }
  })();
  const title = result.title.trim().slice(0, 80) || host;
  return `${title} (${host})`;
}

async function handleFetch(env: Env, ctx: Identity, request: Request): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return failure('Expected JSON body.', 400);
  }
  const args = parseFetchArgs((body ?? {}) as Record<string, unknown>);
  if (!args) return failure('Invalid web fetch arguments.', 400);
  const fetched = await callConnectorFetch(env, ctx, args);
  if (fetched instanceof Response) return fetched;
  const resourceId = cacheFetchResult(ctx.orgId, ctx.sub, fetched);
  return json({
    success: true,
    data: {
      resourceId,
      url: fetched.url,
      finalUrl: fetched.finalUrl,
      title: fetched.title,
      fetchMode: fetched.fetchMode,
      markdown: fetched.markdown,
      tables: fetched.tables,
      links: fetched.links,
      warnings: fetched.warnings,
      pagesFetched: fetched.pagesFetched,
      pagesFailed: fetched.pagesFailed,
      fetchedAt: fetched.fetchedAt
    }
  });
}

interface IngestedRef {
  fileId: string;
  name: string;
  /** True when an existing asset was reused instead of minted. */
  reused: boolean;
  /** True when reuse required re-running a failed stage on the same row. */
  reprocessed?: boolean;
}

interface IngestOrReuseInput {
  name: string;
  mime: string;
  bytes: Uint8Array;
  originUrl: string;
  tableIndex?: number;
}

/**
 * Idempotent persist-or-reuse for one web asset. Identical bytes from the
 * same owner + origin converge on one row (dedup_key unique index guards
 * the check-then-insert race); changed bytes mint a new revision row and
 * leave history untouched.
 */
async function ingestOrReuseAsset(
  env: Env,
  ctx: Identity,
  input: IngestOrReuseInput
): Promise<{ fileId: string; name: string; reused: boolean; reprocessed?: boolean } | { error: string }> {
  const contentSha = await sha256Hex(input.bytes);
  const kind = classifyUploadKind(input.mime);
  const dedupKey = await webIngestDedupKey({
    orgId: ctx.orgId,
    userId: ctx.sub,
    kind,
    originUrl: input.originUrl,
    contentSha256: contentSha
  });
  let row: DedupUploadRow | null = dedupKey ? await findDedupUpload(env, ctx.orgId, ctx.sub, dedupKey) : null;
  if (!row && dedupKey) {
    row = await healLegacyDuplicate(env, ctx, {
      kind,
      contentSha256: contentSha,
      originUrl: input.originUrl,
      dedupKey
    });
  }
  if (!row) {
    const created = await createWebUploadFromBytes(env, ctx, {
      name: input.name,
      mime: input.mime,
      bytes: input.bytes,
      originUrl: input.originUrl,
      ...(input.tableIndex !== undefined ? { tableIndex: input.tableIndex } : {}),
      ...(dedupKey ? { dedupKey } : {})
    });
    if (!created.ok) return { error: created.message };
    if (created.reused) {
      try {
        const winner = await env.DB.prepare(
          'SELECT id, name, kind, mime, storage_key, table_slug, schema_json FROM agent_uploads WHERE id = ? AND org_id IN (?, ?) AND user_id = ? LIMIT 1'
        )
          .bind(created.data.id, ...uploadOwnerOrgIds(ctx), ctx.sub)
          .first<DedupUploadRow>();
        if (winner) row = winner;
        else return { fileId: created.data.id, name: created.data.name, reused: true };
      } catch {
        return { fileId: created.data.id, name: created.data.name, reused: true };
      }
    } else {
      // Fresh row: sheet parse + index enqueue already ran inside create.
      await supersedeOlderDuplicates(env, ctx, {
        id: created.data.id,
        kind,
        contentSha256: contentSha,
        originUrl: input.originUrl
      });
      return { fileId: created.data.id, name: created.data.name, reused: false };
    }
  }
  const usable = await ensureWebAssetUsable(env, ctx, row);
  if ('error' in usable) return { error: usable.error };
  await supersedeOlderDuplicates(env, ctx, {
    id: row.id,
    kind,
    contentSha256: contentSha,
    originUrl: input.originUrl
  });
  return {
    fileId: row.id,
    name: row.name,
    reused: true,
    ...(usable.reprocessed ? { reprocessed: true as const } : {})
  };
}

async function ingestResultAs(
  env: Env,
  ctx: Identity,
  result: WebFetchResult,
  targets: Set<string>
): Promise<{ knowledge: IngestedRef[]; tables: IngestedRef[]; warnings: string[] }> {
  const knowledge: IngestedRef[] = [];
  const tables: IngestedRef[] = [];
  const warnings: string[] = [];
  const originUrl = result.finalUrl || result.url;
  const base = pageBaseName(result);

  if (targets.has('knowledge')) {
    if (!result.markdown.trim()) {
      warnings.push('Knowledge ingest skipped: the page returned no text.');
    } else {
      const asset = await ingestOrReuseAsset(env, ctx, {
        name: `${base}.md`,
        mime: 'text/markdown',
        bytes: new TextEncoder().encode(result.markdown),
        originUrl
      });
      if ('error' in asset) warnings.push(`Knowledge ingest failed: ${asset.error}`);
      else {
        knowledge.push({ fileId: asset.fileId, name: asset.name, reused: asset.reused, ...(asset.reprocessed ? { reprocessed: true as const } : {}) });
        if (asset.reused && !asset.reprocessed) warnings.push(`Knowledge reused existing document "${asset.name}" (identical content already ingested).`);
      }
    }
  }

  if (targets.has('data_prep')) {
    if (result.tables.length === 0) {
      warnings.push('Data-prep ingest skipped: the page returned no tables.');
    }
    for (const [index, table] of result.tables.entries()) {
      const csv = tableToCsv(table);
      if (csv === null) {
        warnings.push(`Table ${index + 1} skipped: no columns.`);
        continue;
      }
      const asset = await ingestOrReuseAsset(env, ctx, {
        name: `${base} - table ${index + 1}.csv`,
        mime: 'text/csv',
        bytes: new TextEncoder().encode(csv),
        originUrl,
        tableIndex: index
      });
      if ('error' in asset) warnings.push(`Table ${index + 1} ingest failed: ${asset.error}`);
      else {
        tables.push({ fileId: asset.fileId, name: asset.name, reused: asset.reused, ...(asset.reprocessed ? { reprocessed: true as const } : {}) });
        if (asset.reused && !asset.reprocessed) warnings.push(`Table ${index + 1} reused the existing upload "${asset.name}" (identical content already ingested).`);
      }
    }
  }

  return { knowledge, tables, warnings };
}

async function handleIngest(env: Env, ctx: Identity, request: Request): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return failure('Expected JSON body.', 400);
  }
  const record = (body ?? {}) as Record<string, unknown>;
  const targetsRaw = record.targets;
  if (!Array.isArray(targetsRaw) || targetsRaw.length === 0) {
    return failure("Expected {targets: ('knowledge'|'data_prep')[]} plus a fetch source.", 400);
  }
  const targets = new Set<string>();
  for (const target of targetsRaw) {
    if (target !== 'knowledge' && target !== 'data_prep') {
      return failure("Targets must be 'knowledge' and/or 'data_prep'.", 400);
    }
    targets.add(target);
  }
  const resourceIds: string[] = [];
  if (typeof record.resourceId === 'string' && record.resourceId) resourceIds.push(record.resourceId);
  else if (Array.isArray(record.resourceId)) {
    for (const id of record.resourceId) {
      if (typeof id !== 'string' || !id) return failure('Invalid resourceId.', 400);
      resourceIds.push(id);
    }
    if (resourceIds.length === 0 && record.fetch === undefined) {
      return failure('Expected {resourceId} or {fetch} with targets.', 400);
    }
  } else if (record.resourceId !== undefined) {
    return failure('Invalid resourceId.', 400);
  }
  const hasInline = record.fetch !== undefined;
  if (resourceIds.length === 0 && !hasInline) {
    return failure('Expected {resourceId} or {fetch} with targets.', 400);
  }

  const knowledge: IngestedRef[] = [];
  const tables: IngestedRef[] = [];
  const warnings: string[] = [];
  if (hasInline) {
    const parsed = parseConnectorFetchResult(record.fetch);
    if (!parsed) return failure('Invalid inline fetch result.', 400);
    const ingested = await ingestResultAs(env, ctx, parsed, targets);
    knowledge.push(...ingested.knowledge);
    tables.push(...ingested.tables);
    warnings.push(...ingested.warnings);
  }
  for (const resourceId of resourceIds) {
    const cached = takeCachedFetch(ctx.orgId, ctx.sub, resourceId);
    if (!cached) {
      return failure('Fetch result expired or not found. Re-fetch the page, or pass the fetch result inline.', 404);
    }
    const ingested = await ingestResultAs(env, ctx, cached, targets);
    knowledge.push(...ingested.knowledge);
    tables.push(...ingested.tables);
    warnings.push(...ingested.warnings);
  }
  return json({ success: true, data: { knowledge, tables, warnings } }, 201);
}

interface SourceFileRow {
  id: string;
  name: string;
  kind: string;
  mime: string;
  size_bytes: number;
  sha256: string | null;
  origin_url: string | null;
  created_at: string;
  schema_json: string | null;
}

async function derivedStatus(
  env: Env,
  orgId: string,
  row: SourceFileRow
): Promise<{
  status: string;
  chunkCount?: number;
  datasetVersions?: number;
  indexError?: { stage: string; code: string; message: string };
}> {
  if (row.kind === 'table') {
    let sheets = 0;
    try {
      const parsed: unknown = JSON.parse(row.schema_json ?? 'null');
      if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { sheets?: unknown }).sheets)) {
        sheets = (parsed as { sheets: unknown[] }).sheets.length;
      }
    } catch {
      sheets = 0;
    }
    // Dataset versions referencing this upload via source_refs_json — scan,
    // computed per read (never stored).
    let datasetVersions = 0;
    try {
      const refs = await env.DB.prepare(
        "SELECT COUNT(*) AS count FROM workspace_dataset_versions WHERE source_refs_json LIKE ? AND status = 'ready'"
      )
        .bind(`%${row.id}%`)
        .first<{ count: number }>();
      datasetVersions = refs?.count ?? 0;
    } catch {
      // workspace_dataset_versions may not exist on older databases — the
      // status stays informative without the count.
      datasetVersions = 0;
    }
    // NOTE: a table row with sheets is "ready" metadata-wise, but that does
    // not prove the object is queryable (e.g. an unreadable S3 object fails
    // only at query time). Callers must not read `ready` as "verified
    // readable" — verification happens when a query actually runs.
    return { status: sheets > 0 ? 'ready' : 'parse_failed', datasetVersions };
  }
  let doc: { status: string; chunk_count: number | null; error: string | null } | null = null;
  try {
    doc = await env.DB.prepare('SELECT status, chunk_count, error FROM documents WHERE file_id = ? AND org_id = ?')
      .bind(row.id, orgId)
      .first<{ status: string; chunk_count: number | null; error: string | null }>();
  } catch {
    doc = null;
  }
  if (!doc) return { status: 'pending', chunkCount: 0 };
  if (doc.status === 'ready') return { status: 'ready', chunkCount: doc.chunk_count ?? 0 };
  if (doc.status === 'failed') {
    // Surface the recorded failure so callers (and the Agent) see WHY
    // indexing failed instead of a bare failed/0-chunks state. Storage
    // state and indexing state stay separate fields: the upload row being
    // saved says nothing about the index.
    return {
      status: 'failed',
      chunkCount: 0,
      indexError: {
        stage: doc.status,
        code: indexErrorCode(doc.error),
        message: (doc.error ?? 'Document indexing failed.').slice(0, 500)
      }
    };
  }
  return { status: 'processing', chunkCount: doc.chunk_count ?? 0 };
}

/**
 * Stable machine-readable code for a recorded index failure. The message
 * itself stays human-readable (and storage-detail-free — write paths never
 * include bucket/key/credential material in documents.error).
 */
function indexErrorCode(message: string | null): string {
  const text = message ?? '';
  if (/Unsupported file type/i.test(text)) return 'unsupported_file_type';
  if (/timed out|timeout/i.test(text)) return 'parse_timeout';
  if (/failed \((5\d\d|429)\)|overloaded/i.test(text)) return 'parse_provider_error';
  if (/not valid UTF-8|returned no text|unavailable|not found|expired/i.test(text)) return 'parse_source_error';
  return 'index_failed';
}

async function handleSources(env: Env, ctx: Identity, url: URL): Promise<Response> {
  const params = url.searchParams;
  const q = (params.get('q') ?? '').trim().toLowerCase().slice(0, 120);
  const limit = Math.min(Math.max(Number.parseInt(params.get('limit') ?? '50', 10) || 50, 1), MAX_LIST_LIMIT);
  const now = new Date().toISOString();
  const rows = await env.DB.prepare(
    `SELECT id, name, kind, mime, size_bytes, sha256, origin_url, created_at, schema_json
       FROM agent_uploads
      WHERE org_id = ? AND user_id = ? AND source = 'web_ingest' AND superseded_by IS NULL AND (expires_at > ? OR is_ephemeral = 0)
      ORDER BY created_at DESC LIMIT 500`
  )
    .bind(ctx.orgId, ctx.sub, now)
    .all<SourceFileRow & { org_id?: string }>();
  const files = [];
  for (const row of rows.results) {
    if (q && !`${row.name} ${row.origin_url ?? ''}`.toLowerCase().includes(q)) continue;
    const derived = await derivedStatus(env, ctx.orgId, row);
    files.push({
      fileId: row.id,
      name: row.name,
      kind: row.kind,
      mime: row.mime,
      sizeBytes: row.size_bytes,
      originUrl: row.origin_url,
      fetchedAt: row.created_at,
      sha256: row.sha256,
      ...derived
    });
    if (files.length >= limit) break;
  }
  return json({ success: true, data: { files, total: files.length } });
}

async function handleRefresh(env: Env, ctx: Identity, request: Request): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return failure('Expected JSON body.', 400);
  }
  const fileId = (body as Record<string, unknown>)?.fileId;
  if (typeof fileId !== 'string' || !fileId) return failure('Expected {fileId}.', 400);

  const row = await env.DB.prepare(
    `SELECT id, name, kind, mime, size_bytes, sha256, origin_url, created_at, schema_json
       FROM agent_uploads WHERE id = ? AND org_id IN (?, ?) AND user_id = ? AND source = 'web_ingest'`
  )
    .bind(fileId, ...uploadOwnerOrgIds(ctx), ctx.sub)
    .first<SourceFileRow>();
  if (!row || !row.origin_url) return failure('Web source not found.', 404);

  // Refresh re-fetches the origin URL single-page (auto mode): the row's
  // origin_url is the page identity; crawl fan-out is an ingest-time
  // concern, not a refresh-time one.
  const refetchUrl = parseWebUrl(row.origin_url);
  if (!refetchUrl) return failure('Stored origin URL is no longer valid.', 422);
  const fetched = await callConnectorFetch(env, ctx, {
    url: refetchUrl,
    mode: 'auto',
    maxPages: 1,
    maxDepth: 0,
    allowedDomains: [],
    includePatterns: [],
    excludePatterns: [],
    extract: [],
    includeLinks: false,
    includeTables: true
  });
  if (fetched instanceof Response) return fetched;

  if (row.kind === 'table') {
    let tableIndex: number | null = null;
    try {
      const schema: unknown = JSON.parse(row.schema_json ?? 'null');
      const web = (schema as { web?: unknown } | null)?.web as { tableIndex?: unknown } | undefined;
      if (web && Number.isInteger(web.tableIndex) && (web.tableIndex as number) >= 0) {
        tableIndex = web.tableIndex as number;
      }
    } catch {
      tableIndex = null;
    }
    if (tableIndex === null || tableIndex >= fetched.tables.length) {
      return json(
        {
          success: false,
          error: {
            message: 'The page structure changed; re-ingest the page to mint new table rows. Nothing was deleted.',
            code: 'fetch_failed'
          }
        },
        409
      );
    }
    const csv = tableToCsv(fetched.tables[tableIndex]!);
    if (csv === null) {
      return json(
        {
          success: false,
          error: {
            message: 'The page structure changed; re-ingest the page to mint new table rows. Nothing was deleted.',
            code: 'fetch_failed'
          }
        },
        409
      );
    }
    const freshSha = await sha256Hex(new TextEncoder().encode(csv));
    if (freshSha === row.sha256) {
      return json({ success: true, data: { fileId: row.id, refreshed: false } });
    }
    const created = await createWebUploadFromBytes(env, ctx, {
      name: row.name,
      mime: 'text/csv',
      bytes: new TextEncoder().encode(csv),
      originUrl: row.origin_url,
      tableIndex
    });
    if (!created.ok) return failure(created.message, created.status);
    return json({ success: true, data: { fileId: created.data.id, refreshed: true, previousFileId: row.id } }, 201);
  }

  // Knowledge (document) rows: the stored bytes ARE the fetched markdown.
  const freshBytes = new TextEncoder().encode(fetched.markdown);
  const freshSha = await sha256Hex(freshBytes);
  if (freshSha === row.sha256) {
    return json({ success: true, data: { fileId: row.id, refreshed: false } });
  }
  const created = await createWebUploadFromBytes(env, ctx, {
    name: row.name,
    mime: 'text/markdown',
    bytes: freshBytes,
    originUrl: row.origin_url
  });
  if (!created.ok) {
    return failure(created.message, created.status);
  }
  return json({ success: true, data: { fileId: created.data.id, refreshed: true, previousFileId: row.id } }, 201);
}

export async function handleWebIngestion(env: Env, ctx: Identity, request: Request, url: URL): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  if (url.pathname === '/api/web/fetch' && request.method === 'POST') return handleFetch(env, ctx, request);
  if (url.pathname === '/api/web/ingest' && request.method === 'POST') return handleIngest(env, ctx, request);
  if (url.pathname === '/api/web/sources' && request.method === 'GET') return handleSources(env, ctx, url);
  if (url.pathname === '/api/web/refresh' && request.method === 'POST') return handleRefresh(env, ctx, request);
  return failure('Web ingestion endpoint not found.', 404);
}
