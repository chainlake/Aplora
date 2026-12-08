/**
 * UI-003: decorative logo colors must be theme tokens (appendix A5).
 * Fix maps the variants onto the token palette; pins the removed hexes.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const FILE = join(dirname(fileURLToPath(import.meta.url)), './github-stars-button.tsx');

describe('UI-003 decorative colors are tokens', () => {
  it('github-stars-button has no hardcoded hex', () => {
    const src = readFileSync(FILE, 'utf8');
    assert.doesNotMatch(src, /0FBF3E|8534F3/i, 'UI-003: hardcoded hex');
  });
});
