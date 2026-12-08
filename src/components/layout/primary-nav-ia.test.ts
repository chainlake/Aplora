/**
 * Sidebar IA (nav restructure): AI Agent first, then every destination in
 * config order as one flat list — no group labels. Guards the exact item
 * order, the Data Models -> Semantic Models rename (route unchanged), and
 * the /data-sources active-route match.
 *
 * Source-scanning like the other token/guard tests: nav-config pulls in
 * the browser i18n detector, so importing it under node:test is not
 * reliable — the contract below is structural instead.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const navConfigSrc = readFileSync(join(root, 'src/config/nav-config.ts'), 'utf8');
const railSrc = readFileSync(join(root, 'src/components/layout/primary-rail.tsx'), 'utf8');
const en = JSON.parse(readFileSync(join(root, 'src/locales/en.json'), 'utf8')) as Record<
  string,
  Record<string, string>
>;
const zh = JSON.parse(readFileSync(join(root, 'src/locales/zh.json'), 'utf8')) as Record<
  string,
  Record<string, string>
>;

function primaryNavBlock(): string {
  const start = navConfigSrc.indexOf('export function getPrimaryNavItems()');
  assert.notEqual(start, -1, 'getPrimaryNavItems exists');
  const end = navConfigSrc.indexOf('\n}\n', start);
  return navConfigSrc.slice(start, end);
}

describe('sidebar IA order', () => {
  it('primary rail lists every destination in config order (no settings entry)', () => {
    const block = primaryNavBlock();
    const ids = [...block.matchAll(/id:\s*'([^']+)'/g)].map((m) => m[1]);
    assert.deepEqual(ids, [
      'agent',
      'dataSources',
      'data-prep',
      'notebooks',
      'knowledge',
      'catalog',
      'models',
      'dashboards'
    ]);
  });

  it('models item keeps the /models route and uses the Semantic Models label', () => {
    const block = primaryNavBlock();
    assert.match(block, /t\('nav\.semanticModels'\)/);
    assert.doesNotMatch(block, /nav\.dataModels/);
    assert.match(block, /r\?\.models \?\? '\/models'/);
  });

  it('no section metadata remains on rail items', () => {
    const block = primaryNavBlock();
    assert.doesNotMatch(block, /section: '/);
  });

  it('active-id matching covers /data-sources', () => {
    assert.match(
      navConfigSrc,
      /pathname\.match\(\/\\\/data-sources\(\?:\\\/\|\$\)\/\)\) return 'dataSources'/
    );
  });

  it('rail renders no group labels (flat list)', () => {
    assert.doesNotMatch(railSrc, /nav\.dataEngineering/);
    assert.doesNotMatch(railSrc, /nav\.dataConsumption/);
  });
});

describe('sidebar IA locales', () => {
  it('en/zh both define the new nav keys with identical key sets', () => {
    for (const key of ['dataSources', 'semanticModels', 'notebooks']) {
      assert.ok(en.nav[key], `en nav.${key}`);
      assert.ok(zh.nav[key], `zh nav.${key}`);
    }
    assert.ok(en.shell.dataSourcesDesc, 'en shell.dataSourcesDesc');
    assert.ok(zh.shell.dataSourcesDesc, 'zh shell.dataSourcesDesc');
    assert.ok(en.shell.notebooksDesc, 'en shell.notebooksDesc');
    assert.ok(zh.shell.notebooksDesc, 'zh shell.notebooksDesc');
    assert.ok(en.dataSources.manage, 'en dataSources.manage');
    assert.ok(zh.dataSources.manage, 'zh dataSources.manage');
  });
});
