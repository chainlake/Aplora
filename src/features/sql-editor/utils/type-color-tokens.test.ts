/**
 * UI-002: SQL type colors must be theme tokens (appendix-A non-exempt).
 * The sibling getTypeTextClass already uses token colors; the background
 * dots follow the same mapping. Pins the exact removed hexes.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const FILE = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../sql-editor/components/explorer-metadata-utils.ts'
);

describe('UI-002 SQL type colors are tokens', () => {
  it('getTypeColorClass has no hardcoded hex', () => {
    const src = readFileSync(FILE, 'utf8');
    assert.doesNotMatch(src, /b5cea8|4fc1ff|ce9178|9cdcfe|569cd6/i, 'UI-002: hardcoded hex');
  });
});
