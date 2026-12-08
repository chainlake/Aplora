// Post-review prompt-language guard: model-facing prompt files stay
// English (the reply language is controlled by the request locale, and
// Chinese fragments would bias English threads toward Chinese replies).
// Chinese survives only in: code comments (stripped before checking),
// bilingual detection regexes, and data examples explicitly whitelisted
// below with reasons.

import { describe, expect, test } from 'bun:test';

const PROMPT_FILES = [
  'src/agents/system-prompt.ts',
  'src/agents/profiles.ts',
  'src/agents/thread-manifest.ts',
  'src/agents/file-digest.ts',
  'src/agents/file-tools.ts',
  'src/agents/tools.ts',
  'src/agents/skill-runtime/skill-prompt.ts',
  'src/agents/skill-runtime/skill-tools.ts'
] as const;

const CJK = /[\u4e00-\u9fff\uf900-\ufaff\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff60\uff61-\uff65]/;

interface WhitelistEntry {
  file: string;
  pattern: RegExp;
  reason: string;
}

const ALLOWLIST: WhitelistEntry[] = [
  {
    file: 'src/agents/file-digest.ts',
    pattern: /第\[一二三四五六七八九十/,
    reason: 'CJK outline-heading matcher for Chinese documents (data-driven, not prose)'
  },
  {
    file: 'src/agents/profiles.ts',
    pattern: /全国/,
    reason: 'illustrative total-row label in a column-mapping example (translating it would break the example)'
  }
];

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => line.replace(/\/\/.*$/, ''))
    .join('\n');
}

describe('model-facing prompts stay English', () => {
  test('no CJK outside comments except whitelisted data/regex cases', async () => {
    const violations: string[] = [];
    for (const file of PROMPT_FILES) {
      const text = await Bun.file(file).text();
      const code = stripComments(text);
      code.split('\n').forEach((line, index) => {
        if (!CJK.test(line)) return;
        const allowed = ALLOWLIST.some(
          ({ file: f, pattern }) => f === file && pattern.test(line)
        );
        if (!allowed) violations.push(`${file}:${index + 1}: ${line.trim().slice(0, 90)}`);
      });
    }
    expect(violations).toEqual([]);
  });

  test('digest summary prompt constrains language without Chinese', async () => {
    const text = await Bun.file('src/agents/file-digest.ts').text();
    expect(text).toContain('same language as the document');
    const promptLine = text
      .split('\n')
      .find((line) => line.includes('Summarize this document'));
    expect(promptLine).toBeDefined();
    expect(CJK.test(promptLine ?? '')).toBe(false);
  });
});
