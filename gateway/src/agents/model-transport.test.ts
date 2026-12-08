import { describe, expect, test } from 'bun:test';

import { resolveTransport } from './model-transport';

describe('resolveTransport', () => {
  test('platform models always go via LiteLLM regardless of provider', () => {
    expect(resolveTransport({ tier: 'platform' })).toBe('litellm');
  });

  test('tenant opencode models NEVER enter LiteLLM (Batch 2 credential-boundary regression)', () => {
    // The pilot matched nativeProviderSlug === 'opencode' before the tier
    // check and billed tenant traffic to the platform master key.
    expect(resolveTransport({ tier: 'org', nativeProviderSlug: 'opencode' })).toBe(
      'direct-tenant'
    );
    expect(resolveTransport({ tier: 'personal', nativeProviderSlug: 'opencode' })).toBe(
      'direct-tenant'
    );
  });

  test('tenant non-opencode models stay direct', () => {
    expect(resolveTransport({ tier: 'org' })).toBe('direct-tenant');
    expect(resolveTransport({ tier: 'personal' })).toBe('direct-tenant');
  });
});
