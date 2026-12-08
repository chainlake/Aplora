/**
 * UI-005 (option A): chart series colors come from --chart-* tokens in
 * BOTH modes. zrender can't paint raw oklch()/var(), so builders must
 * resolve through readChartToken/readToken (oklch->rgba at build time),
 * never ship light-only hex literals.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

describe('UI-005 light palette resolves through chart tokens', () => {
  it('to-echarts-option light path uses readChartToken, not bare PALETTE', () => {
    const src = readFileSync(join(HERE, 'to-echarts-option.ts'), 'utf8');
    assert.match(src, /readChartToken\(token, PALETTE\[/, 'light palette must resolve tokens');
    assert.doesNotMatch(src, /:\s*PALETTE\s*;/, 'UI-005: no light-only hex branch');
  });

  it('echarts-adapter light theme uses readToken, not bare ECHARTS_COLORS', () => {
    const src = readFileSync(join(HERE, '..', 'utils', 'echarts-adapter.ts'), 'utf8');
    assert.match(src, /readToken\(t, ECHARTS_COLORS\[/, 'UI-005: light theme must resolve tokens');
  });
});
