// needsPrepHint matrix: only unreadable/empty caller tables flag;
// everything else (healthy, non-tables, in-flight, ephemerals) stays quiet.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { needsPrepHint } from './prep-hint.ts';

const base = {
  kind: 'table',
  status: 'ready',
  sheets: [{ name: 'Sheet1', table: 'slug' }],
  rowCount: 12,
  isEphemeral: false
} as const;

describe('needsPrepHint', () => {
  test('flags failed tables and ready tables with no sheets as unreadable', () => {
    assert.equal(needsPrepHint({ ...base, status: 'failed', sheets: [] }), 'unreadable');
    assert.equal(needsPrepHint({ ...base, sheets: [] }), 'unreadable');
    assert.equal(needsPrepHint({ ...base, status: 'failed' }), 'unreadable');
  });

  test('flags zero-row tables with sheets as empty', () => {
    assert.equal(needsPrepHint({ ...base, rowCount: 0 }), 'empty');
  });

  test('stays quiet for healthy tables and non-table kinds', () => {
    assert.equal(needsPrepHint(base), null);
    assert.equal(needsPrepHint({ ...base, kind: 'document' }), null);
    assert.equal(needsPrepHint({ ...base, kind: 'image' }), null);
  });

  test('stays quiet for in-flight and ephemeral rows', () => {
    assert.equal(needsPrepHint({ ...base, status: 'processing', sheets: [] }), null);
    assert.equal(needsPrepHint({ ...base, isEphemeral: true, sheets: [] }), null);
  });
});
