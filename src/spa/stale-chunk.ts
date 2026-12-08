// Self-healing for stale hashed chunks.
//
// Every deploy rotates `/assets/*.js` hashes while `/assets/*` is served
// `immutable` for a year. A browser (or an edge cache) that still holds the
// previous `index.html` asks for a chunk that no longer exists; Cloudflare
// Pages' SPA fallback answers with `index.html`, and the module loader then
// fails with either "Failed to fetch dynamically imported module" or
// `Expected a JavaScript-or-Wasm module script but the server responded with
// a MIME type of "text/html"`.
//
// Recovering is safe and idempotent: reload once to pick up the current
// `index.html`; if the same failure repeats immediately (edge cache still
// stale), re-request the entry document with a one-off query string so the
// CDN cannot answer from a cached copy. Both paths are rate-limited through
// sessionStorage so a genuinely broken deploy cannot spin a reload loop.

const ATTEMPT_KEY = 'chainlake:stale-chunk-attempt';
const LAST_AT_KEY = 'chainlake:stale-chunk-at';
const LOOP_WINDOW_MS = 30_000;
const MAX_ATTEMPTS = 2;

const STALE_CHUNK_PATTERNS = [
  /failed to fetch dynamically imported module/i,
  /error loading dynamically imported module/i,
  /importing a module script failed/i,
  /chunkloaderror/i,
  /mime type of "text\/html"/i
];

/** True when a thrown value is the "chunk from an older deploy" failure. */
export function isStaleChunkError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : String(error ?? '');
  return STALE_CHUNK_PATTERNS.some((pattern) => pattern.test(message));
}

function readAttempts(): number {
  try {
    const at = Number(window.sessionStorage.getItem(LAST_AT_KEY) ?? '0');
    // Outside the window the counter starts fresh.
    if (!Number.isFinite(at) || Date.now() - at > LOOP_WINDOW_MS) return 0;
    const attempts = Number(window.sessionStorage.getItem(ATTEMPT_KEY) ?? '0');
    return Number.isFinite(attempts) ? attempts : 0;
  } catch {
    return 0;
  }
}

function writeAttempts(attempts: number): void {
  try {
    window.sessionStorage.setItem(ATTEMPT_KEY, String(attempts));
    window.sessionStorage.setItem(LAST_AT_KEY, String(Date.now()));
  } catch {
    /* private mode / storage disabled: reload still happens, just unguarded */
  }
}

/**
 * Recover from a stale-chunk failure. Returns false when the loop guard
 * refused (already reloaded twice within the window).
 */
export function recoverFromStaleChunk(): boolean {
  const attempts = readAttempts();
  if (attempts >= MAX_ATTEMPTS) return false;
  writeAttempts(attempts + 1);
  if (attempts === 0) {
    // First failure: a plain reload usually picks up the new entry document.
    window.location.reload();
    return true;
  }
  // Second failure: the CDN still serves a stale document for this URL.
  // A unique query string defeats that cache entry.
  const url = new URL(window.location.href);
  url.searchParams.set('__fresh', String(Date.now()));
  window.location.replace(url.toString());
  return true;
}

/** Wire global listeners so router-level lazy imports self-heal too. */
export function installStaleChunkGuard(): void {
  if (typeof window === 'undefined') return;
  window.addEventListener('unhandledrejection', (event) => {
    if (isStaleChunkError((event as PromiseRejectionEvent).reason)) {
      if (recoverFromStaleChunk()) (event as PromiseRejectionEvent).preventDefault();
    }
  });
  window.addEventListener(
    'error',
    (event) => {
      const target = event as ErrorEvent;
      if (isStaleChunkError(target.error ?? target.message)) recoverFromStaleChunk();
    },
    true
  );
}
