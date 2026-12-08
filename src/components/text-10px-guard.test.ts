/**
 * UI-011: 10px arbitrary text (59 spots) merges into text-xs (12px, +2px).
 * Squeeze risk in dense tables (knowledge-table) is flagged for the
 * Verifier's screenshot check; code change is mechanical.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url)).split('/src/')[0];

describe('UI-011 no 10px arbitrary text size', () => {
  it('zero occurrences', () => {
    let out = '';
    try {
      out = execSync(
        `rg -l --glob '*.tsx' --glob '*.ts' --glob '!*.test.ts' 'text-\\[10px\\]' "${ROOT}/src" 2>/dev/null`,
        { encoding: 'utf8' }
      ).trim();
    } catch {
      out = '';
    }
    assert.equal(out, '', `UI-011 leftovers:\n${out}`);
  });
});
