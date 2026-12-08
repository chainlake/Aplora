// P2 thinking-strength picker: per-request reasoning_effort override
// validation. Absent/`default` keeps the AGENT_REASONING_EFFORT default;
// explicit values must clear both the tier allowlist and — when the
// catalog knows the model's options — that model's list.

import { describe, expect, test } from 'bun:test';

import { resolveRequestEffort } from './model-factory';

describe('resolveRequestEffort', () => {
  test('absent, empty and `default` mean no override', () => {
    expect(resolveRequestEffort(undefined, {})).toBeUndefined();
    expect(resolveRequestEffort('', {})).toBeUndefined();
    expect(resolveRequestEffort('default', {})).toBeUndefined();
    expect(resolveRequestEffort(null, {})).toBeUndefined();
    expect(resolveRequestEffort(42, {})).toBeUndefined();
  });

  test('accepts known tiers for models without catalog options', () => {
    expect(resolveRequestEffort('low', {})).toBe('low');
    expect(resolveRequestEffort('xhigh', { reasoningEffortOptions: [] })).toBe('xhigh');
  });

  test('requires membership when the catalog lists options', () => {
    const model = { reasoningEffortOptions: ['low', 'medium', 'high'] };
    expect(resolveRequestEffort('medium', model)).toBe('medium');
    expect(resolveRequestEffort('max', model)).toBeUndefined();
  });

  test('rejects unknown tiers even without catalog options', () => {
    expect(resolveRequestEffort('ultra', {})).toBeUndefined();
    expect(resolveRequestEffort(' reasoning_effort=$(x)', {})).toBeUndefined();
  });
});
