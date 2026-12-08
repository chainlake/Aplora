/**
 * UI-013 (triage): rounded arbitrary values alias exact token radii:
 * rounded-[12px] == rounded-xl, rounded-[2px] == rounded-xs.
 * Radius-relative (calc(var(--radius))) and inherit stay (token-derived).
 * Layout w/max-w arbitrary values stay (out of scope by triage).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url)).split('/src/')[0];

describe('UI-013 rounded aliases are tokens', () => {
  for (const cls of ['rounded-\\[12px\\]', 'rounded-\\[2px\\]']) {
    it(`no ${cls}`, () => {
      let out = '';
      try {
        out = execSync(
          `rg -l --glob '*.tsx' --glob '*.ts' --glob '!*.test.ts' '${cls}' "${ROOT}/src" 2>/dev/null`,
          { encoding: 'utf8' }
        ).trim();
      } catch {
        out = '';
      }
      assert.equal(out, '', `UI-013 leftovers for ${cls}:\n${out}`);
    });
  }
});
