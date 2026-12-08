/**
 * Structural guard for the composer context meter: official
 * `ComposerContext` ring + official `ContextBreakdown` panel, both fed
 * thread-level cumulative usage — measured totals only, fixed per-turn
 * system/tools estimates documented in one place, never invented per
 * category. Renders nothing without measured usage or a known window.
 *
 * DOM behaviour is covered by the same source-reading approach as
 * trace-provider.test.ts (no browser harness in unit runs).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const METER_SRC = readFileSync(join(HERE, 'composer-context-meter.aui.tsx'), 'utf8');
const RING_SRC = readFileSync(join(HERE, 'composer-context.aui.tsx'), 'utf8');
const BREAKDOWN_SRC = readFileSync(join(HERE, 'context-breakdown.aui.tsx'), 'utf8');

describe('composer context meter uses official elements with thread-level totals', () => {
  it('composes ring + breakdown from the thread runtime', () => {
    assert.match(METER_SRC, /ComposerContext/, 'meter does not use the official ring element');
    assert.match(
      METER_SRC,
      /ContextBreakdown/,
      'meter does not use the official breakdown element'
    );
    assert.match(
      METER_SRC,
      /getThreadMessageTokenUsage\(message\)/,
      'must reduce per-message runtime usage, not invent numbers'
    );
    // Fixed per-turn estimates stay in exactly one documented place.
    assert.match(METER_SRC, /SYSTEM_TOKENS_K = 7/, 'system estimate moved or changed silently');
    assert.match(METER_SRC, /TOOLS_TOKENS_K = 18/, 'tools estimate moved or changed silently');
  });

  it('keeps per-turn stats on the messages (no separate per-turn UI)', () => {
    // No per-turn breakdown state: each turn's usage already rides on its
    // own message metadata.
    assert.doesNotMatch(
      METER_SRC,
      /lastTurn|currentTurn|perTurn/i,
      'meter must not track per-turn state'
    );
  });

  it('stays silent instead of showing a guessed window', () => {
    assert.match(
      METER_SRC,
      /if \(!measured \|\| !windowTokens \|\| windowTokens <= 0\) return null/,
      'must render nothing without measured usage and a known model window'
    );
  });

  it('is marked for inspection and localised', () => {
    assert.match(RING_SRC, /data-slot='composer-context'/, 'ring is not marked for inspection');
    assert.match(
      BREAKDOWN_SRC,
      /data-slot='context-breakdown'/,
      'breakdown is not marked for inspection'
    );
    for (const key of [
      'contextUsage',
      'contextSystem',
      'contextTools',
      'contextMessages',
      'contextTotal',
      'contextInputTotal',
      'contextOutputTotal',
      'contextHeadroom'
    ]) {
      const inRing = RING_SRC.includes(`agentV2.${key}`);
      const inBreakdown = BREAKDOWN_SRC.includes(`agentV2.${key}`);
      const inMeter = METER_SRC.includes(`agentV2.${key}`);
      assert.ok(inRing || inBreakdown || inMeter, `missing i18n key usage: ${key}`);
    }
  });

  it('is wired left of Send in the shared composer', () => {
    const THREAD_SRC = readFileSync(join(HERE, 'thread.aui.tsx'), 'utf8');
    assert.match(
      THREAD_SRC,
      /meterSlot\?: React\.ReactNode/,
      'Thread is missing the meter slot prop'
    );
    // The slot must be declared on every component that renders it:
    // ComposerAction owns the send-side row, so it needs its own prop
    // (a bare {meterSlot} in its body without the prop is a runtime
    // ReferenceError that vite build does not catch).
    assert.match(
      THREAD_SRC,
      /const ComposerAction: FC<\{[^}]*meterSlot\?: React\.ReactNode[^}]*\}> = \(\{\s*actionSlot,\s*meterSlot\s*\}\)/,
      'ComposerAction must declare and destructure meterSlot itself'
    );
    assert.match(THREAD_SRC, /\{meterSlot\}/, 'Composer does not render the meter slot');
  });
});
