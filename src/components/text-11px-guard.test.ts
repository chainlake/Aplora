/**
 * UI-010: 11px arbitrary text (110 spots) merges into text-dense
 * (11px/16px token, same size).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url)).split('/src/')[0];

describe('UI-010 no 11px arbitrary text size', () => {
  it('zero occurrences', () => {
    let out = '';
    try {
      out = execSync(
        `rg -l --glob '*.tsx' --glob '*.ts' --glob '!*.test.ts' 'text-\\[11px\\]' "${ROOT}/src" 2>/dev/null`,
        { encoding: 'utf8' }
      ).trim();
    } catch {
      out = '';
    }
    assert.equal(out, '', `UI-010 leftovers:\n${out}`);
  });
});
