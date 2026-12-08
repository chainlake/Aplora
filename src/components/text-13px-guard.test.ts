/**
 * UI-009: 13px arbitrary text (150 spots) merges into text-sm (14px, +1px per D2).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url)).split('/src/')[0];

describe('UI-009 no 13px arbitrary text size', () => {
  it('zero occurrences', () => {
    let out = '';
    try {
      out = execSync(
        `rg -l --glob '*.tsx' --glob '*.ts' --glob '!*.test.ts' 'text-\\[13px\\]' "${ROOT}/src" 2>/dev/null`,
        { encoding: 'utf8' }
      ).trim();
    } catch {
      out = '';
    }
    assert.equal(out, '', `UI-009 leftovers:\n${out}`);
  });
});
