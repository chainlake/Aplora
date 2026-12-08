/**
 * UI-008: Button `default` and `sm` sizes must not drift apart.
 * `sm` stays as a deprecated alias of the single COMPACT_SIZE const
 * (dozens of call sites use size='sm'); the class literal exists once.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const FILE = join(dirname(fileURLToPath(import.meta.url)), './button.tsx');

describe('UI-008 single compact button size', () => {
  it('the h-7 px-2.5 py-1 literal exists exactly once', () => {
    const src = readFileSync(FILE, 'utf8');
    const hits = src.match(/h-7 px-2\.5 py-1/g) ?? [];
    assert.equal(hits.length, 1, `UI-008: compact size literal duplicated x${hits.length}`);
    assert.match(src, /sm:\s*COMPACT_SIZE/, 'sm must alias the shared const');
  });
});
