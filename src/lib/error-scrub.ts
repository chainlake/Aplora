/**
 * Aggressive pre-send scrubbing for Sentry (`src/lib/sentry.ts`).
 *
 * Pure and dependency-free so the node suite covers it without the SDK.
 * Policy (see `docs/design/sentry-justification.md`):
 *  - SQL text: literal redaction (structure kept for grouping).
 *  - Query results / chart data / attachment contents: dropped, never sent.
 *  - Tokens (Authorization/Cookie headers, Bearer strings, key=value
 *    secrets): dropped or redacted in every string.
 *  - Tenant / workspace / org / thread IDs: caller-supplied known IDs are
 *    replaced everywhere; UUIDs in URLs are collapsed.
 *  - SSE / fetch bodies: never logged — breadcrumbs keep method + scrubbed
 *    URL + status only.
 */

export interface ScrubOptions {
  /** Tenant/workspace/org/thread/user-sub IDs that must never leave the browser. */
  knownIds?: string[];
}

const SECRET_PAIR_RE =
  /(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret|password|client[_-]?secret)\s*([:=]|=>)\s*(\S+)/gi;
const BEARER_RE = /Bearer\s+[A-Za-z0-9\-._~+/=]+/g;
const BASIC_RE = /Basic\s+[A-Za-z0-9+/=]+/g;
const SQL_STRING_RE = /'(?:[^'\\]|\\.)*?'|"[^"\\]*"|`[^`]*?`|\$\d+/g;
const SQL_NUMBER_RE = /\b\d+(?:\.\d+)?\b/g;
const SQL_KEYWORD_RE = /\b(SELECT|WITH|INSERT|UPDATE|DELETE|MERGE|FROM|WHERE|GROUP BY|ORDER BY|run_select_query)\b/i;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const SENSITIVE_QUERY_PARAM_RE = /^(token|key|api[_-]?key|secret|code|id[_-]?token|access[_-]?token)$/i;

/** Redact `Bearer …` / `Basic …` credentials and `key=value` secrets. */
export function redactSecretsText(text: string): string {
  return text
    .replace(BEARER_RE, 'Bearer [redacted]')
    .replace(BASIC_RE, 'Basic [redacted]')
    .replace(SECRET_PAIR_RE, '$1$2[redacted]');
}

/** Collapse string/number literals so SQL structure survives but data does not. */
export function redactSqlText(sql: string): string {
  return redactSecretsText(sql)
    .replace(SQL_STRING_RE, '?')
    .replace(SQL_NUMBER_RE, '?');
}

export function looksLikeSql(text: string): boolean {
  return SQL_KEYWORD_RE.test(text);
}

/** Replace every known tenant/workspace/org/thread id in a string. */
export function redactKnownIds(text: string, knownIds: string[] | undefined): string {
  if (!knownIds || knownIds.length === 0) return text;
  let next = text;
  for (const id of knownIds) {
    if (!id || id.length < 4) continue;
    next = next.split(id).join('[redacted]');
  }
  return next;
}

/** Collapse UUID path segments and redact sensitive query params in a URL. */
export function scrubUrl(raw: string, knownIds: string[] | undefined): string {
  let next = redactKnownIds(redactSecretsText(raw), knownIds);
  try {
    const parsed = new URL(next, 'http://scrub.local');
    for (const key of parsed.searchParams.keys()) {
      if (SENSITIVE_QUERY_PARAM_RE.test(key)) parsed.searchParams.set(key, '[redacted]');
    }
    next =
      parsed.origin === 'http://scrub.local'
        ? `${parsed.pathname}${parsed.search}${parsed.hash}`
        : `${parsed.origin}${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    /* not a parseable URL — fall through with the redacted raw string */
  }
  return next.replace(UUID_RE, '[redacted]');
}

function truncate(value: string, limit = 2000): string {
  return value.length > limit ? `${value.slice(0, limit)}…[truncated]` : value;
}

function scrubString(value: string, options: ScrubOptions): string {
  let next = redactSecretsText(value);
  if (looksLikeSql(next)) next = redactSqlText(next);
  next = redactKnownIds(next, options.knownIds);
  return truncate(next);
}

const RESULT_PAYLOAD_KEY_RE =
  /(query|queries|result|results|rows|chart|chartdata|spec|attachment|attachments|file|files|sql|statement|csv|dataset|body|bodies|payload)/i;

function shouldDropKey(key: string): boolean {
  return RESULT_PAYLOAD_KEY_RE.test(key);
}

/**
 * Deep-scrub a plain (JSON-cloned) value: strings get secret/SQL/ID
 * redaction, result-ish payload keys are dropped, everything else recurses.
 * `parentKey` disambiguates arrays: a list of row-like objects (all scalar
 * values, no breadcrumb `category`) is dropped; breadcrumb and other
 * structured lists recurse so `scrubBreadcrumb` still sees them.
 */
export function scrubValue(
  value: unknown,
  options: ScrubOptions,
  depth = 0,
  parentKey = ''
): unknown {
  if (typeof value === 'string') return scrubString(value, options);
  if (typeof value !== 'object' || value === null || depth > 8) return value;
  if (Array.isArray(value)) {
    if (
      value.length > 0 &&
      value.every((item) => typeof item === 'object' && item !== null) &&
      (shouldDropKey(parentKey) ||
        value.every(
          (item) =>
            !('category' in (item as Record<string, unknown>)) &&
            Object.values(item as Record<string, unknown>).every(
              (entry) =>
                entry === null ||
                typeof entry === 'string' ||
                typeof entry === 'number' ||
                typeof entry === 'boolean'
            )
        ))
    ) {
      return '[scrubbed]';
    }
    return value.map((item) => scrubValue(item, options, depth + 1, parentKey));
  }
  const record = value as Record<string, unknown>;
  const next: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    const lower = key.toLowerCase();
    if (lower === 'cookie' || lower === 'cookies' || lower === 'set-cookie') continue;
    if (lower === 'authorization' || lower === 'x-api-key' || lower === 'api-key') {
      next[key] = '[redacted]';
      continue;
    }
    if (shouldDropKey(key)) {
      next[key] = '[scrubbed]';
      continue;
    }
    next[key] = scrubValue(entry, options, depth + 1, key);
  }
  return next;
}

export interface ScrubbedBreadcrumb {
  type?: string;
  category?: string;
  message?: string;
  level?: string;
  data?: Record<string, unknown>;
}

/**
 * Breadcrumb filter: fetch/XHR entries keep method + scrubbed URL + status
 * only (SSE stream bodies and query payloads never leave the browser);
 * everything else is deep-scrubbed.
 */
export function scrubBreadcrumb(
  crumb: ScrubbedBreadcrumb,
  options: ScrubOptions
): ScrubbedBreadcrumb | null {
  const category = crumb.category ?? '';
  if (category === 'fetch' || category === 'xhr' || category === 'http') {
    const data = crumb.data ?? {};
    const url = typeof data.url === 'string' ? scrubUrl(data.url, options.knownIds) : undefined;
    const method = typeof data.method === 'string' ? data.method : undefined;
    const status = typeof data.status_code === 'number' ? data.status_code : undefined;
    return {
      ...(crumb.type ? { type: crumb.type } : {}),
      category,
      ...(method || url || status !== undefined
        ? {
            data: {
              ...(method ? { method } : {}),
              ...(url ? { url } : {}),
              ...(status !== undefined ? { status_code: status } : {})
            }
          }
        : {})
    };
  }
  if (category === 'console' && typeof crumb.message === 'string') {
    return { ...crumb, message: scrubString(crumb.message, options), data: undefined };
  }
  return {
    ...crumb,
    ...(typeof crumb.message === 'string' ? { message: scrubString(crumb.message, options) } : {}),
    ...(crumb.data ? { data: scrubValue(crumb.data, options) as Record<string, unknown> } : {})
  };
}

/** Minimal Sentry-event shape — structural, no SDK import needed. */
export interface ScrubbedEvent {
  message?: string;
  exception?: { values?: Array<{ type?: string; value?: string }> };
  request?: { url?: string; headers?: Record<string, string>; data?: unknown; cookies?: unknown };
  breadcrumbs?: ScrubbedBreadcrumb[] | { values?: ScrubbedBreadcrumb[] };
  contexts?: Record<string, unknown>;
  user?: Record<string, unknown> | null;
  [key: string]: unknown;
}

/** Full pre-send scrub of a Sentry event. Pure. */
export function scrubSentryEvent(event: ScrubbedEvent, options: ScrubOptions = {}): ScrubbedEvent {
  const next: ScrubbedEvent = { ...(scrubValue(event, options) as ScrubbedEvent) };
  if (typeof next.message === 'string') next.message = scrubString(next.message, options);
  if (next.request?.url) next.request = { ...next.request, url: scrubUrl(next.request.url, options.knownIds) };
  if (next.request && 'cookies' in next.request) {
    const { cookies: _dropped, ...rest } = next.request;
    void _dropped;
    next.request = rest;
  }
  const crumbs = Array.isArray(next.breadcrumbs)
    ? next.breadcrumbs
    : next.breadcrumbs?.values;
  if (crumbs) {
    const scrubbed = crumbs
      .map((crumb) => scrubBreadcrumb(crumb, options))
      .filter((crumb): crumb is ScrubbedBreadcrumb => crumb !== null);
    next.breadcrumbs = Array.isArray(next.breadcrumbs) ? scrubbed : { values: scrubbed };
  }
  if (next.user && typeof next.user === 'object') {
    const user = { ...(next.user as Record<string, unknown>) };
    delete user.email;
    delete user.name;
    if (typeof user.id === 'string') user.id = redactKnownIds(user.id, options.knownIds);
    next.user = user;
  }
  return next;
}
