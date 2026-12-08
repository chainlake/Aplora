/**
 * Batch-3 item 1: the thread list must never crash on malformed entries.
 * sortThreadsForList feeds both the runtime adapter list and the rendered
 * rows (they must agree), so it drops non-records fail-closed instead of
 * letting `.id` reads throw into the error boundary.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { sortThreadsForList } from './thread-list-sort.ts';

const valid = (id: string, updatedAt = '2026-01-05T00:00:00Z') => ({
  id,
  userId: 'u',
  title: id,
  connectionId: null,
  createdAt: updatedAt,
  updatedAt
});

describe('sortThreadsForList fail-closed', () => {
  it('drops null/undefined/id-less entries', () => {
    const out = sortThreadsForList([
      valid('t-1'),
      null,
      undefined,
      { title: 'no id' },
      valid('t-2')
    ] as never);
    assert.deepEqual(
      out.map((t) => t.id),
      ['t-1', 't-2']
    );
  });

  it('keeps pinned-first ordering for valid entries', () => {
    const out = sortThreadsForList([
      valid('old', '2026-01-01T00:00:00Z'),
      { ...valid('pinned', '2026-01-01T00:00:00Z'), pinned: true }
    ] as never);
    assert.equal(out[0].id, 'pinned');
  });
});
