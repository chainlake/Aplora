/**
 * UI-004: paid-plan badge used static color-function arbitrary values in
 * light mode while dark mode already used amber tokens. Static -> tokenize.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const FILE = join(dirname(fileURLToPath(import.meta.url)), './plan-badge.tsx');

describe('UI-004 plan badge uses tokens', () => {
  it('no color-function arbitrary values', () => {
    const src = readFileSync(FILE, 'utf8');
    assert.doesNotMatch(src, /oklch/, 'UI-004: static color function');
  });
});
