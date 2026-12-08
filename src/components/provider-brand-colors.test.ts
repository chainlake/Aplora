/**
 * UI-006: vendor brand colors live in exactly one place
 * (components/provider-brand-colors.ts). The two former copies must not
 * come back. Pure source assertions (repo convention: no DOM/imports).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

describe('UI-006 single vendor color source', () => {
  it('single source covers the known slugs', () => {
    const src = readFileSync(join(HERE, 'provider-brand-colors.ts'), 'utf8');
    for (const slug of ['anthropic', 'github-copilot', 'google', 'deepseek', 'openrouter']) {
      assert.match(src, new RegExp(`['"]?${slug}['"]?:\\s*'#[0-9a-fA-F]{6}'`), `missing ${slug}`);
    }
  });

  for (const file of [
    '../features/ai-agent/aui/provider-logo.tsx',
    '../features/settings/sections/ai/ai-connections-page.tsx'
  ]) {
    it(`${file} imports the single source and has no own copy`, () => {
      const src = readFileSync(join(HERE, file), 'utf8');
      assert.match(src, /provider-brand-colors/, `${file} must import the single source`);
      assert.doesNotMatch(src, /const PROVIDER_COLORS/, `UI-006: duplicate map in ${file}`);
    });
  }
});
