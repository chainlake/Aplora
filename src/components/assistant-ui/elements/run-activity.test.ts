/**
 * Structural guard for the Run activity disclosure: a long multi-step run must
 * never grow the transcript without bound.
 *
 * These are DOM behaviours (max-height scroll box, tail-follow on new content,
 * released when the reader scrolls up), so the check reads the component
 * source — same approach as trace-provider.test.ts. Keeps a future cleanup
 * from silently dropping the cap and re-introducing an endless column.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = readFileSync(join(HERE, 'run-activity.tsx'), 'utf8');

describe('Run activity disclosure is height-capped and scrolls', () => {
  it('caps the expanded entry list and makes it the scroll container', () => {
    // Matches the composer `@` context menu (max-h-68 / 272px) so both
    // popovers share one density language.
    assert.match(SRC, /ENTRIES_MAX_HEIGHT = 'max-h-68'/, 'entry list lost its height cap');
    assert.match(SRC, /overflow-y-auto/, 'entry list is not scrollable');
    // Wheel at an edge must stay inside the disclosure.
    assert.match(SRC, /overscroll-y-contain/, 'missing overscroll containment');
    assert.match(
      SRC,
      /data-slot='run-activity-entries'/,
      'the capped scroll container is not marked for inspection/E2E'
    );
  });

  it('follows the newest entry, but yields to the reader', () => {
    assert.match(SRC, /scrollTop = node\.scrollHeight/, 'no tail-follow');
    assert.match(SRC, /pinnedRef\.current = distance <=/, 'no scroll-position guard');
    // Expanding re-arms following and jumps to the newest activity.
    assert.match(SRC, /if \(!open\) return;\s*pinnedRef\.current = true;/, 'open does not re-arm');
  });

  it('header hover is a background tint with a pointer, never a text-color swap', () => {
    assert.match(SRC, /hover:bg-accent/, 'header hover lost its background tint');
    assert.match(SRC, /cursor-pointer/, 'header is not a pointer target');
    assert.doesNotMatch(
      SRC,
      /hover:text-foreground/,
      'header must not change text color on hover (background only)'
    );
  });

  it('keeps the answer outside the capped region', () => {
    // `children` (final answer + cards) must render after the disclosure.
    const entriesIndex = SRC.indexOf("data-slot='run-activity-entries'");
    const childrenIndex = SRC.indexOf('{children}');
    assert.ok(entriesIndex > 0 && childrenIndex > 0, 'expected both slots');
    assert.ok(
      childrenIndex > entriesIndex,
      'the answer must not be nested inside the scrolling disclosure'
    );
  });
});
