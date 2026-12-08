// Attached-files prompt section: current-turn images/documents must be
// acknowledged with a pixels affirmation, otherwise the caption-only rule
// for persisted uploads makes the model distrust its own vision output.

import { describe, expect, test } from 'bun:test';

import { buildAttachmentsPromptSection, formatSemanticCatalogSection, REFERENCE_RESOLUTION_RULE } from './system-prompt';
import type { VerifiedAttachment } from '../api/agent';
import type { Env } from '../types';

const env = {} as unknown as Env;

function attachment(overrides: Partial<VerifiedAttachment>): VerifiedAttachment {
  return {
    fileId: 'file-1',
    name: 'a.png',
    mime: 'image/png',
    kind: 'image',
    sizeBytes: 10,
    storageKey: 'k/a.png',
    schemaJson: null,
    pages: null,
    ...overrides
  };
}

describe('reference resolution rule', () => {
  test('new attachments win, otherwise most recent file; name the referent', () => {
    expect(REFERENCE_RESOLUTION_RULE).toContain('## Reference resolution');
    expect(REFERENCE_RESOLUTION_RULE).toContain('if the current message has new attachment(s)');
    expect(REFERENCE_RESOLUTION_RULE).toContain('most recently mentioned file');
    expect(REFERENCE_RESOLUTION_RULE).toContain('Say which file you are answering about when it is not named');
  });
});

describe('buildAttachmentsPromptSection', () => {
  test('empty without attachments', () => {
    expect(buildAttachmentsPromptSection(env, [])).toBe('');
    expect(buildAttachmentsPromptSection(env, undefined)).toBe('');
  });

  test('images are affirmed as pixels, never downgraded to captions', () => {
    const section = buildAttachmentsPromptSection(env, [
      attachment({ fileId: 'img-1', name: 'map.png', kind: 'image' })
    ]);
    expect(section).toContain('## Attached files (this turn)');
    expect(section).toContain('"map.png"');
    expect(section).toContain('full-resolution pixels');
    expect(section).toContain('never downgrade');
    expect(section).toContain('never distrust');
  });

  test('documents point at the inlined text', () => {
    const section = buildAttachmentsPromptSection(env, [
      attachment({ fileId: 'doc-1', name: 'spec.pdf', mime: 'application/pdf', kind: 'document' })
    ]);
    expect(section).toContain('"spec.pdf"');
    expect(section).toContain('inlined');
  });

  test('history-only section renders without current attachments', () => {
    const section = buildAttachmentsPromptSection(env, [], ['old.png']);
    expect(section).toContain('## Attached earlier in this thread');
    expect(section).toContain('"old.png"');
    expect(section).not.toContain('## Attached files (this turn)');
  });

  test('tables keep the query_file contract', () => {
    const section = buildAttachmentsPromptSection(env, [
      {
        fileId: 't-1',
        name: 'sales.csv',
        mime: 'text/csv',
        kind: 'table',
        sizeBytes: 10,
        storageKey: 'k/sales.csv',
        schemaJson: JSON.stringify({
          sheets: [
            {
              name: 'sales',
              columns: ['id', 'name', 'created'],
              rowCount: 1200,
              previewRows: [
                [1, 'a', '2026-01-01'],
                [2, 'b', '2026-01-02'],
                [3, 'c', null]
              ],
              derivedKey: null
            }
          ]
        }),
        pages: null
      }
    ]);
    expect(section).toContain('## Attached files (this turn)');
    expect(section).toContain('1200 rows');
    expect(section).toContain('id (number)');
    expect(section).toContain('created (date)');
    expect(section).toContain('sample rows');
    expect(section).toContain('do not give up');
  });

  test('bloated tables truncate with a marker', () => {
    const wide = Array.from({ length: 30 }, (_, i) => `c${i}`);
    const bigCell = 'x'.repeat(500);
    const section = buildAttachmentsPromptSection(env, [
      {
        fileId: 't-2',
        name: 'wide.csv',
        mime: 'text/csv',
        kind: 'table',
        sizeBytes: 10,
        storageKey: 'k/wide.csv',
        schemaJson: JSON.stringify({
          sheets: [
            {
              name: 'wide',
              columns: wide,
              rowCount: 999999,
              previewRows: [wide.map(() => bigCell)],
              derivedKey: null
            }
          ]
        }),
        pages: null
      }
    ]);
    expect(section.length).toBeLessThanOrEqual(4000 + 100);
    expect(section).toContain('[truncated]');
    expect(section).toContain('+18 more');
  });
});


describe('formatSemanticCatalogSection — relationships', () => {
  const models = [
    { id: 'm1', name: 'orders', baseTable: 'public.orders', dimensions: ['id', 'customer_id'] },
    { id: 'm2', name: 'customers', baseTable: 'public.customers', dimensions: ['id', 'region'] }
  ];
  const metrics = [
    { id: 'met1', name: 'revenue', modelId: 'm1', aggregation: 'sum', expression: 'amount' }
  ];

  test('renders relationship lines and dotted-path guidance', () => {
    const section = formatSemanticCatalogSection(models, metrics, [
      {
        id: 'rel1',
        sourceModelId: 'm1',
        sourceModelName: 'orders',
        targetModelId: 'm2',
        targetModelName: 'customers',
        sourceColumns: ['customer_id'],
        targetColumns: ['id'],
        cardinality: 'many_to_one',
        isActive: true
      }
    ]);
    expect(section).toContain('relationships: → customers (many_to_one: customer_id = id, active)');
    expect(section).toContain('customers.region');
    expect(section).toContain('sum(customers.credit)');
  });

  test('prompts define_relationship when multiple models have no edges', () => {
    const section = formatSemanticCatalogSection(models, metrics, []);
    expect(section).toContain('No relationships are defined yet');
    expect(section).toContain('define_relationship');
  });

  test('marks inactive edges', () => {
    const section = formatSemanticCatalogSection(models, metrics, [
      {
        id: 'rel1',
        sourceModelId: 'm1',
        sourceModelName: 'orders',
        targetModelId: 'm2',
        targetModelName: 'customers',
        sourceColumns: ['customer_id'],
        targetColumns: ['id'],
        cardinality: 'many_to_one',
        isActive: false
      }
    ]);
    expect(section).toContain(', inactive)');
  });
});
