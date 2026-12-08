/**
 * UI-012: text-xs is exactly text-xs — use the token.
 * Mechanical replacement (11 occurrences); pins zero remainder.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url)).split('/src/')[0];

describe('UI-012 no text-xs', () => {
  it('zero text-xs occurrences in src', () => {
    let out = '';
    try {
      out = execSync(
        `rg -l --glob '*.tsx' --glob '*.ts' 'text-\\[12px\\]' "${ROOT}/src" 2>/dev/null`,
        {
          encoding: 'utf8'
        }
      ).trim();
    } catch {
      out = '';
    }
    assert.equal(out, '', `UI-012 leftovers:\n${out}`);
  });
});
