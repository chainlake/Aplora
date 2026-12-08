/**
 * UI-015: SQL snippets use the theme font-mono stack (DESIGN D6:
 * Inter + system mono). No per-file JetBrains-first inline stacks.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url)).split('/src/')[0];

describe('UI-015 no per-file mono stacks', () => {
  it('no SQL_FONT_FAMILY const in models components', () => {
    let out = '';
    try {
      out = execSync(
        `rg -l --glob '*.tsx' --glob '!*.test.ts' 'SQL_FONT_FAMILY' "${ROOT}/src" 2>/dev/null`,
        { encoding: 'utf8' }
      ).trim();
    } catch {
      out = '';
    }
    assert.equal(out, '', `UI-015 leftovers:\n${out}`);
  });
});
