/**
 * UI-007: shadows and glows must use tokens, not color-function arbitrary
 * values (appendix A5 non-exempt; shadow, ring and transparent tokens exist).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

const SITES = [
  '../../../components/assistant-ui/elements/thread.aui.tsx',
  '../../../components/ui/sidebar.tsx',
  './workspace/workspace-panel.tsx'
];

describe('UI-007 shadows use tokens', () => {
  for (const site of SITES) {
    it(`${site} has no color-function arbitrary values`, () => {
      const src = readFileSync(join(HERE, site), 'utf8');
      assert.doesNotMatch(src, /rgba/, `UI-007 in ${site}`);
      assert.doesNotMatch(src, /hsl\(var/, `UI-007 in ${site}`);
    });
  }
});
