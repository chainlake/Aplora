import assert from 'node:assert';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { describe, it } from 'node:test';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import i18next from 'i18next';

// i18n guard (post-review): user-visible text must go through locales.
// 1. No CJK outside comments except whitelisted bilingual spots.
// 2. No bare English sentences in JSX text or user-facing attrs.
// 3. en/zh key sets identical (plural-suffix aware); no single-brace or
//    ICU placeholders; key strings render without leftover braces.
// Runs in the normal unit suite (node:test, no DOM). Whitelist with
// reasons inline below; add new entries only with a reason. Templates
// with ${...} interpolations (aria-labels built from props) are still
// user-facing and must be i18n keys — the scan flags them.

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

const CJK =
  /[\u4e00-\u9fff\uf900-\ufaff\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff60\uff61-\uff65\u3000-\u303f]/;

// Files allowed to contain CJK, with reasons (checked per matched line).
const CJK_ALLOW: Array<{ file: string; pattern: RegExp; reason: string }> = [
  { file: 'src/lib/i18n.ts', pattern: /简体中文/, reason: 'language picker label' },
  {
    file: 'src/features/ai-agent/utils/helpers.ts',
    pattern: /好的|让我|首先|需要|应该|来|我|将|先/,
    reason: 'bilingual thinking-summary heuristic regex'
  },
  {
    file: 'src/features/ai-agent/utils/helpers.ts',
    pattern: /。！？/,
    reason: 'CJK sentence-boundary punctuation in the same heuristic regex'
  }
];

// Bare-English heuristic: user-facing attribute/JSX text that starts with a
// letter, contains a space, and is at least this long. Short labels
// ("Dashboard", "Save", aria names) stay out to avoid noise.
const EN_MIN_LEN = 16;
const EN_SKIP = /^(extends|import|export|from)\b|React\.|^typeof\b/;

function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => '\n'.repeat(m.split('\n').length - 1))
    .split('\n')
    .map((line) => line.replace(/\/\/.*$/, ''))
    .join('\n');
}

function walkSrc(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) {
        if (name === 'locales') continue;
        walk(p);
        continue;
      }
      if (/\.test\.(ts|tsx)$/.test(name)) continue;
      if (name.endsWith('.ts') || name.endsWith('.tsx')) out.push(p);
    }
  };
  walk(join(root, 'src'));
  return out;
}

function findCjkViolations(): string[] {
  const violations: string[] = [];
  for (const file of walkSrc()) {
    const rel = file.slice(root.length + 1);
    const code = stripComments(readFileSync(file, 'utf-8'));
    code.split('\n').forEach((line, idx) => {
      if (!CJK.test(line)) return;
      const allowed = CJK_ALLOW.some(({ file: f, pattern }) => rel === f && pattern.test(line));
      if (!allowed) violations.push(`${rel}:${idx + 1}: ${line.trim().slice(0, 90)}`);
    });
  }
  return violations;
}

function findBareEnglish(): string[] {
  const hits: string[] = [];
  const attrRe = /(?:title|aria-label|placeholder|alt)\s*=\s*\{?\s*["'`]([^"'`]*?)["'`]/g;
  for (const file of walkSrc()) {
    if (!file.endsWith('.tsx')) continue;
    const rel = file.slice(root.length + 1);
    const code = stripComments(readFileSync(file, 'utf-8'));
    const lines = code.split('\n');
    lines.forEach((line, idx) => {
      if (line.includes('t(')) return;
      let m: RegExpExecArray | null;
      attrRe.lastIndex = 0;
      while ((m = attrRe.exec(line)) !== null) {
        const v = m[1] ?? '';
        if (v.length >= EN_MIN_LEN && /^[A-Za-z]/.test(v) && /\s/.test(v) && !EN_SKIP.test(v)) {
          hits.push(`${rel}:${idx + 1}: [attr] ${v.slice(0, 70)}`);
        }
      }
      // Short labels ("Close", "Loading", "Remove file") are exactly what
      // shared primitives tend to leak; the 16-char floor above misses them.
      if (!line.includes('t(')) {
        for (const am of line.matchAll(
          /(?:aria-label|title|placeholder|alt)\s*=\s*["']([^"']+)["']/g
        )) {
          const v = am[1] ?? '';
          if (
            v.length >= 4 &&
            /^[A-Z][A-Za-z0-9 ,.'!?…-]*$/.test(v) &&
            !/^https?:/.test(v) &&
            !/^[a-z0-9-]+$/.test(v)
          ) {
            hits.push(`${rel}:${idx + 1}: [attr-short] ${v.slice(0, 70)}`);
          }
        }
      }
      for (const tm of line.matchAll(/>\s*([^<>{}]+?)\s*</g)) {
        const t = (tm[1] ?? '').trim();
        if (!t || t === '...' || t === '|') continue;
        // Code fragments, not prose: calls, expressions, comparisons.
        if (/[()=><]/.test(t) || /\b(const|let|var|return|import|from|new|typeof)\b/.test(t))
          continue;
        const srOnly = /sr-only/.test(line);
        if (
          /^[A-Za-z].*\s/.test(t) &&
          (t.length >= EN_MIN_LEN || (srOnly && t.length >= 4)) &&
          !EN_SKIP.test(t)
        ) {
          hits.push(`${rel}:${idx + 1}: [jsx] ${t.slice(0, 70)}`);
        }
      }
      // Multi-line prose that sits alone between JSX tags (the pattern the
      // single-line tag regex cannot see), e.g. an access-denied sentence.
      const prose = line.trim();
      if (
        prose.length >= 16 &&
        /^[A-Z][A-Za-z0-9 ,.'’!?…-]+$/.test(prose) &&
        /\s/.test(prose) &&
        !/\bas\b/.test(prose) &&
        !/[,;]$/.test(prose) &&
        !line.includes('t(')
      ) {
        hits.push(`${rel}:${idx + 1}: [jsx-prose] ${prose.slice(0, 70)}`);
      }
    });
  }
  return hits;
}

function readJson(rel: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(root, rel), 'utf-8')) as Record<string, unknown>;
}

const normKey = (k: string): string => k.replace(/_(zero|one|two|few|many|other)$/, '');

describe('i18n guard', () => {
  it('no CJK outside comments except whitelisted bilingual spots', () => {
    assert.deepStrictEqual(findCjkViolations(), []);
  });

  it('no bare English sentences in JSX text or user-facing attrs', () => {
    assert.deepStrictEqual(findBareEnglish(), []);
  });

  it('en/zh keys match; no single-brace or ICU placeholders', () => {
    const en = readJson('src/locales/en.json');
    const zh = readJson('src/locales/zh.json');
    const enKeys = new Set<string>();
    const zhKeys = new Set<string>();
    const bad: string[] = [];
    const walk = (node: unknown, path: string, keys: Set<string>): void => {
      if (node && typeof node === 'object' && !Array.isArray(node)) {
        for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
          walk(v, path ? `${path}.${k}` : k, keys);
        }
        return;
      }
      keys.add(normKey(path));
      if (typeof node === 'string') {
        for (const mm of node.matchAll(/(?<!\{)\{([^{}]+)\}(?!\})/g)) {
          bad.push(`${path}: single-brace {${mm[1]}}`);
        }
        if (node.includes(', plural,')) bad.push(`${path}: ICU plural`);
      }
    };
    walk(en, '', enKeys);
    walk(zh, '', zhKeys);
    const missingInZh = [...enKeys].filter((k) => !zhKeys.has(k));
    const missingInEn = [...zhKeys].filter((k) => !enKeys.has(k));
    assert.deepStrictEqual(bad, []);
    assert.deepStrictEqual(missingInZh, []);
    assert.deepStrictEqual(missingInEn, []);
  });

  it('renders key strings without leftover braces (en plural + zh fallback)', async () => {
    const t = i18next.createInstance();
    await (t.init as unknown as (o: unknown) => Promise<unknown>)({
      lng: 'en',
      fallbackLng: 'en',
      resources: {
        en: {
          translation: readJson('src/locales/en.json').workspace as unknown as Record<
            string,
            unknown
          >
        },
        zh: {
          translation: readJson('src/locales/zh.json').workspace as unknown as Record<
            string,
            unknown
          >
        }
      }
    });
    const tr = t.t.bind(t) as (key: string, opts?: Record<string, unknown>) => string;
    assert.strictEqual(tr('statusTempDays', { count: 3 }), 'Temporary · expires in 3 days');
    assert.strictEqual(tr('dashboardMeta', { count: 1 }), '1 chart');
    assert.strictEqual(tr('dashboardMeta', { count: 2 }), '2 charts');
    assert.strictEqual(tr('inContextCount', { count: 5 }), '5 in context');
    await (t.changeLanguage as unknown as (lng: string) => Promise<unknown>)('zh');
    assert.strictEqual(tr('statusTempDays', { count: 3 }), '临时 · 3 天后过期');
    assert.strictEqual(tr('dashboardMeta', { count: 1 }), '1 个图表');
    assert.strictEqual(tr('inContextCount', { count: 2 }), '2 项在上下文中');
    assert.strictEqual(
      tr('previewRowsNote', { count: 50, total: 200 }),
      '共 200 行，当前显示 50 行'
    );
    assert.ok(!tr('ocrDonePrompt', { name: 'a.pdf' }).includes('{'));
  });
});
