import { describe, expect, test } from 'bun:test';
import { nativeDefaultBaseUrl } from './models';

// Native catalog providers carry no base_url of their own (the catalog table
// has no URL column and the connect form doesn't ask for one), so tenant
// models fall back to these well-known endpoints. Explicit per-provider
// base_url always wins at the call site — this only covers the fallback map.
describe('nativeDefaultBaseUrl', () => {
  test('returns the well-known endpoint for OpenAI-compatible slugs', () => {
    expect(nativeDefaultBaseUrl('deepseek')).toBe('https://api.deepseek.com');
    expect(nativeDefaultBaseUrl('openai')).toBe('https://api.openai.com/v1');
    expect(nativeDefaultBaseUrl('openrouter')).toBe('https://openrouter.ai/api/v1');
  });

  test('is case-insensitive', () => {
    expect(nativeDefaultBaseUrl('DeepSeek')).toBe('https://api.deepseek.com');
  });

  test('returns undefined for slugs with no single public endpoint', () => {
    expect(nativeDefaultBaseUrl('azure-openai')).toBeUndefined();
    expect(nativeDefaultBaseUrl('amazon-bedrock')).toBeUndefined();
    expect(nativeDefaultBaseUrl('google-vertex-ai')).toBeUndefined();
    expect(nativeDefaultBaseUrl('opencode')).toBeUndefined();
    expect(nativeDefaultBaseUrl('no-such-slug')).toBeUndefined();
    expect(nativeDefaultBaseUrl(null)).toBeUndefined();
    expect(nativeDefaultBaseUrl(undefined)).toBeUndefined();
  });
});
