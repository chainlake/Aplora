/**
 * Retryable provider failures for model calls (429/throttling family only).
 *
 * LiteLLM already retries upstream blips internally (num_retries: 2), so by
 * the time a 429 reaches the gateway the cell has been busy for a while —
 * but capacity sheds in seconds, and one gateway-side retry a few seconds
 * later often lands. Non-retryable failures (400/401/403/404, bad request
 * shapes) fail fast: retrying them only burns time and quota.
 *
 * Streaming callers must additionally gate on "no output yet" (see
 * runAgentLoopAiSdk): retrying after partial deltas were emitted would
 * duplicate content. generateText callers can retry unconditionally.
 */

export const DEFAULT_RETRY_DELAYS_MS = [5000, 10000];

/** True for 429, 529 and throttling/capacity signals — never for 4xx client errors. */
export function isRetryableProviderError(error: unknown): boolean {
  const status = (error as { status?: unknown })?.status;
  if (typeof status === 'number') {
    if (status === 429 || status === 529) return true;
    if (status >= 400 && status < 500) return false;
  }
  const name = error instanceof Error ? error.name : '';
  const message = error instanceof Error ? error.message : String(error ?? '');
  const text = `${name} ${message}`;
  return /ratelimit|rate limit|rate_limit|throttl|prefill_cap_refused|overloaded|temporarily overloaded|capacity/i.test(
    text
  );
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface ProviderRetryOptions {
  /** Per-retry waits; length also sets the retry budget. Defaults to [5s, 10s]. */
  delaysMs?: number[];
  /** Test hook / observability: fires before each backoff sleep. */
  onRetry?: (attempt: number, error: unknown) => void;
  /** Test hook: replaces the real sleep. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Run `run`, retrying retryable provider failures with backoff. Rethrows
 * the last error when the budget is exhausted or the error is permanent.
 */
export async function withProviderRetry<T>(
  run: () => Promise<T>,
  opts: ProviderRetryOptions = {}
): Promise<T> {
  const delays = opts.delaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const sleep = opts.sleep ?? defaultSleep;
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (attempt >= delays.length || !isRetryableProviderError(error)) throw error;
      opts.onRetry?.(attempt + 1, error);
      await sleep(delays[attempt]!);
    }
  }
}
