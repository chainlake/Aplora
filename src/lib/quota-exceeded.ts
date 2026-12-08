/**
 * Cross-cutting "quota exceeded" signal.
 *
 * Server enforcement lives in the gateway (HTTP 402 with
 * `{error: {code: 'quota_exceeded', meter, plan}}`, see
 * chainlake-gateway/src/api/org-billing.ts). `gatewayFetch` translates a
 * 402 into this window event; a single `QuotaExceededDialog` mounted at
 * the app shell turns it into the upgrade prompt. Callers keep their own
 * error handling untouched -- this channel is advisory, never a second
 * error path.
 */

export interface QuotaExceededDetail {
  message: string;
  meter?: string;
  plan?: string;
}

const EVENT_NAME = 'chainlake:quota-exceeded';

export function notifyQuotaExceeded(detail: QuotaExceededDetail): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent<QuotaExceededDetail>(EVENT_NAME, { detail }));
}

export function subscribeQuotaExceeded(
  listener: (detail: QuotaExceededDetail) => void
): () => void {
  if (typeof window === 'undefined') return () => {};
  const handler = (event: Event) => {
    listener((event as CustomEvent<QuotaExceededDetail>).detail);
  };
  window.addEventListener(EVENT_NAME, handler);
  return () => window.removeEventListener(EVENT_NAME, handler);
}
