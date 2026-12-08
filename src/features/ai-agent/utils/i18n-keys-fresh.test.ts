import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Guards the generated union (`src/lib/i18n-keys.ts`, via
// `npm run gen:i18n-keys`) against drift from `src/locales/en.json`:
// every English leaf key must be a member of the union, and every union
// member must resolve to a real English key or a plural stem
// (`items` for `items_one`/`items_other`). A failure means "regenerate".
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const PLURAL_SUFFIXES = ['_zero', '_one', '_two', '_few', '_many', '_other'];

function leaves(node: unknown, prefix: string, out: string[]): void {
  if (node !== null && typeof node === 'object' && !Array.isArray(node)) {
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      leaves(value, prefix ? `${prefix}.${key}` : key, out);
    }
    return;
  }
  if (typeof node === 'string') out.push(prefix);
}

function isPluralStem(key: string, leafSet: Set<string>): boolean {
  return PLURAL_SUFFIXES.some(
    (suffix) => leafSet.has(`${key}${suffix}`) && key.length > 0
  );
}

describe('i18n-keys freshness', () => {
  const en = JSON.parse(readFileSync(join(root, 'src', 'locales', 'en.json'), 'utf8'));
  const leafList: string[] = [];
  leaves(en, '', leafList);
  const leafSet = new Set(leafList);
  const generated = readFileSync(join(root, 'src', 'lib', 'i18n-keys.ts'), 'utf8');
  const unionKeys = [...generated.matchAll(/^\s*\|\s*'([^']+)'/gm)].map((m) => m[1]!);

  it('covers every English leaf key', () => {
    const unionSet = new Set(unionKeys);
    const missing = leafList.filter((key) => !unionSet.has(key));
    assert.deepEqual(missing, [], `${missing.length} en.json keys missing from the union`);
  });

  it('has no member outside en.json keys and plural stems', () => {
    const extra = unionKeys.filter((key) => !leafSet.has(key) && !isPluralStem(key, leafSet));
    assert.deepEqual(extra, [], `stale union members: ${extra.slice(0, 10).join(', ')}`);
  });

  it('is large enough to be the full key set (catches truncation)', () => {
    assert.ok(unionKeys.length >= leafList.length, `${unionKeys.length} < ${leafList.length}`);
    assert.ok(leafList.length > 1000, `suspiciously small en.json: ${leafList.length}`);
  });
});
