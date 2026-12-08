import { describe, expect, test } from 'bun:test';

import { DEFAULT_RETRY_DELAYS_MS, isRetryableProviderError, withProviderRetry } from './provider-retry';

describe('isRetryableProviderError', () => {
  test('429 and 529 are retryable; other 4xx fail fast', () => {
    expect(isRetryableProviderError(Object.assign(new Error('x'), { status: 429 }))).toBe(true);
    expect(isRetryableProviderError(Object.assign(new Error('x'), { status: 529 }))).toBe(true);
    for (const status of [400, 401, 403, 404, 422]) {
      expect(isRetryableProviderError(Object.assign(new Error('x'), { status }))).toBe(false);
    }
  });

  test('throttling/capacity signals are retryable without a status', () => {
    for (const message of [
      'litellm.RateLimitError: RateLimitError',
      'Upstream request failed: [prefill_cap_refused] the cell is at capacity',
      'ThrottlingException: Rate exceeded',
      'upstream temporarily overloaded, retry shortly'
    ]) {
      expect(isRetryableProviderError(new Error(message))).toBe(true);
    }
    expect(isRetryableProviderError(new Error('Context length exceeded'))).toBe(false);
    expect(isRetryableProviderError(new Error('boom'))).toBe(false);
    expect(isRetryableProviderError(null)).toBe(false);
  });
});

describe('withProviderRetry', () => {
  test('success needs no sleep', async () => {
    let sleeps = 0;
    const out = await withProviderRetry(async () => 'ok', {
      sleep: async () => {
        sleeps += 1;
      }
    });
    expect(out).toBe('ok');
    expect(sleeps).toBe(0);
  });

  test('retries 429 with the default 5s/10s backoff, then succeeds', async () => {
    const waits: number[] = [];
    let calls = 0;
    const out = await withProviderRetry(
      async () => {
        calls += 1;
        if (calls <= 2) throw Object.assign(new Error('RateLimitError'), { status: 429 });
        return 'recovered';
      },
      {
        sleep: async (ms) => {
          waits.push(ms);
        }
      }
    );
    expect(out).toBe('recovered');
    expect(waits).toEqual(DEFAULT_RETRY_DELAYS_MS);
    expect(DEFAULT_RETRY_DELAYS_MS).toEqual([5000, 10000]);
  });

  test('permanent errors throw immediately without sleeping', async () => {
    let sleeps = 0;
    await expect(
      withProviderRetry(
        async () => {
          throw Object.assign(new Error('bad request'), { status: 400 });
        },
        {
          sleep: async () => {
            sleeps += 1;
          }
        }
      )
    ).rejects.toThrow('bad request');
    expect(sleeps).toBe(0);
  });

  test('gives up after the budget and rethrows the last error', async () => {
    const seen: number[] = [];
    await expect(
      withProviderRetry(
        async () => {
          throw Object.assign(new Error('still throttled'), { status: 429 });
        },
        {
          delaysMs: [1, 2],
          sleep: async (ms) => {
            seen.push(ms);
          }
        }
      )
    ).rejects.toThrow('still throttled');
    expect(seen).toEqual([1, 2]);
  });
});
