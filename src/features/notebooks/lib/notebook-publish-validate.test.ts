// Client-side publish gate: malformed (e.g. Agent-constructed) notebooks
// fail here instead of failing late at the Gateway.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { NotebookCell } from '../api/types.ts';
import { validateNotebookForPublish } from './notebook-publish-validate.ts';

// Structural source refs — the validator only reads .id, so the test does
// not pull the data-prep feature in (no-features-cross-import).
const sources: Array<{ id: string }> = [{ id: 'orders' }];

function cell(overrides: Partial<NotebookCell> = {}): NotebookCell {
  return { id: 'c1', kind: 'sql', content: 'SELECT 1', ...overrides };
}

describe('validateNotebookForPublish', () => {
  test('accepts a well-formed notebook', () => {
    const result = validateNotebookForPublish(
      [cell(), { id: 'c2', kind: 'markdown', content: '# Notes' }],
      sources
    );
    assert.equal(result.valid, true);
    assert.deepEqual(result.errors, []);
  });

  test('requires a non-empty sql cell and at least one source', () => {
    assert.deepEqual(validateNotebookForPublish([], sources).errors, ['no-sql-cells']);
    assert.deepEqual(validateNotebookForPublish([], []).errors, ['no-sql-cells', 'no-sources']);
    assert.deepEqual(
      validateNotebookForPublish([{ id: 'c1', kind: 'markdown', content: '# Notes' }], sources)
        .errors,
      ['no-sql-cells']
    );
    assert.deepEqual(validateNotebookForPublish([cell({ content: '   ' })], sources).errors, [
      'no-sql-cells'
    ]);
  });

  test('rejects unknown kinds, bad ids, and duplicates', () => {
    const badKind = validateNotebookForPublish(
      [{ id: 'c1', kind: 'python', content: 'print(1)' } as unknown as NotebookCell],
      sources
    );
    assert.equal(badKind.valid, false);
    assert.ok(badKind.errors.includes('bad-cell-kind'));
    assert.ok(
      validateNotebookForPublish([cell({ id: 'no spaces!' })], sources).errors.includes(
        'bad-cell-id'
      )
    );
    assert.ok(
      validateNotebookForPublish([cell(), cell({ content: 'SELECT 2' })], sources).errors.includes(
        'duplicate-cell-id'
      )
    );
  });

  test('rejects oversized cells and payloads', () => {
    assert.ok(
      validateNotebookForPublish([cell({ content: 'x'.repeat(100_001) })], sources).errors.includes(
        'cell-too-large'
      )
    );
    const many = Array.from({ length: 201 }, (_, index) => cell({ id: `c${index}` }));
    assert.ok(validateNotebookForPublish(many, sources).errors.includes('too-many-cells'));
  });

  test('rejects external-connection cells: they cannot be materialized', () => {
    const result = validateNotebookForPublish([cell({ connectionId: 'conn-1' })], sources);
    assert.equal(result.valid, false);
    assert.ok(result.errors.includes('external-cell'));
    // Markdown/output cells never execute, so a connection pin on them is inert.
    assert.equal(
      validateNotebookForPublish(
        [cell(), { id: 'c2', kind: 'markdown', content: '# Notes', connectionId: 'conn-1' }],
        sources
      ).valid,
      true
    );
  });
});
