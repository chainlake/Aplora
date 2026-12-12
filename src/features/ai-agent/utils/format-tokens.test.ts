import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { formatTokenCount } from './format-tokens.ts';

describe('formatTokenCount', () => {
  it('keeps small counts exact', () => {
    assert.equal(formatTokenCount(0), '0');
    assert.equal(formatTokenCount(950), '950');
  });

  it('abbreviates thousands and millions to one decimal', () => {
    assert.equal(formatTokenCount(1_000), '1.0k');
    assert.equal(formatTokenCount(107_400), '107.4k');
    assert.equal(formatTokenCount(2_500_000), '2.5M');
  });
});
