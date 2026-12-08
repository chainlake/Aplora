import assert from 'node:assert';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

// Guards the 2026-11-11 UI audit fixes:
//  - transport/developer messages stop leading the UI (folded into details)
//  - shared primitives ship localized accessible labels
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      out.push(...walk(p));
    } else if (name.endsWith('.tsx')) {
      out.push(p);
    }
  }
  return out;
}

const files = walk(join(root, 'src')).map((p) => ({ path: p, code: readFileSync(p, 'utf-8') }));
const rel = (p: string) => p.slice(root.length + 1);

describe('error surfaces do not render raw transport messages', () => {
  it('no JSX renders `{…error.message}` directly', () => {
    const offenders = files
      .filter(({ code }) => /\{\s*[A-Za-z_$][\w.$]*error\.message\s*\}/i.test(code))
      .map(({ path }) => rel(path));
    assert.deepStrictEqual(offenders, []);
  });

  it('ErrorState folds the raw detail into <details> + technicalDetail', () => {
    const code = readFileSync(join(root, 'src/components/ui/error-state.tsx'), 'utf-8');
    assert.match(code, /technicalDetail/);
    assert.match(code, /<details/);
    assert.match(code, /common\.technicalDetails/);
  });

  it('userFacingError classifies technical + generic messages', () => {
    const code = readFileSync(join(root, 'src/lib/user-error.ts'), 'utf-8');
    assert.match(code, /TECHNICAL/);
    assert.match(code, /GENERIC_PREFIX/);
    assert.match(code, /export function userFacingError/);
  });
});

describe('shared primitives use i18n for accessible labels', () => {
  it('dialog and sheet close labels go through t()', () => {
    for (const file of ['src/components/ui/dialog.tsx', 'src/components/ui/sheet.tsx']) {
      const code = readFileSync(join(root, file), 'utf-8');
      assert.match(code, /common\.close/, `${file} must localize the close label`);
      assert.doesNotMatch(code, /<span className='sr-only'>Close<\/span>/, file);
    }
  });

  it('en and zh expose the shared error/accessibility copy', () => {
    for (const locale of ['en', 'zh']) {
      const json = JSON.parse(readFileSync(join(root, `src/locales/${locale}.json`), 'utf-8')) as {
        common: Record<string, string>;
      };
      for (const key of [
        'errorTitle',
        'errorDescription',
        'technicalDetails',
        'noAccessPage',
        'morePages',
        'skipToContent'
      ]) {
        assert.ok(json.common[key], `${locale}.common.${key} missing`);
      }
    }
  });
});
