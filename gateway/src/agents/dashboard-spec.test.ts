// Batch 1: canonical Spec v2 + ops tests (pure, no DB).
import { describe, expect, test } from 'bun:test';

import { DashboardSpecV2Schema, type DashboardSpecV2 } from './dashboard-spec';
import { applyOps, type PatchOp } from './dashboard-ops';

const metricQuery = {
  kind: 'metric',
  modelId: 'model-1',
  metrics: ['m-revenue'],
  groupBy: ['region'],
  filters: []
} as const;

const viz = { type: 'bar', mapping: { x: 'region', y: 'metric_value' }, options: {} } as const;

function baseSpec(): DashboardSpecV2 {
  return DashboardSpecV2Schema.parse({
    version: 2,
    title: 'Sales',
    cards: [{ id: 'c1', kind: 'chart', inline: { query: metricQuery, viz } }],
    layout: [{ cardId: 'c1', x: 0, y: 0, w: 6, h: 6 }]
  });
}

describe('DashboardSpecV2Schema', () => {
  test('accepts a minimal chart card and fills defaults', () => {
    const spec = baseSpec();
    expect(spec.tabs).toEqual([]);
    expect(spec.filters).toEqual([]);
    expect(spec.layout).toHaveLength(1);
  });

  test('rejects layout entries for unknown cards', () => {
    expect(() =>
      DashboardSpecV2Schema.parse({
        version: 2,
        title: 'T',
        cards: [{ id: 'c1', kind: 'text', markdown: 'hi' }],
        layout: [{ cardId: 'nope', x: 0, y: 0, w: 6, h: 6 }]
      })
    ).toThrow(/unknown card/);
  });

  test('rejects chart cards with both/neither ref and inline', () => {
    const both = {
      version: 2,
      title: 'T',
      cards: [{ id: 'c1', kind: 'chart', ref: { chartId: 'a' }, inline: { viz } }]
    };
    expect(() => DashboardSpecV2Schema.parse(both)).toThrow(/exactly one/);
    const neither = { version: 2, title: 'T', cards: [{ id: 'c1', kind: 'chart' }] };
    expect(() => DashboardSpecV2Schema.parse(neither)).toThrow(/exactly one/);
  });

  test('rejects duplicate card ids and unknown tab refs', () => {
    const dup = {
      version: 2,
      title: 'T',
      cards: [
        { id: 'c1', kind: 'text', markdown: 'a' },
        { id: 'c1', kind: 'text', markdown: 'b' }
      ]
    };
    expect(() => DashboardSpecV2Schema.parse(dup)).toThrow(/unique/);
    const badTab = {
      version: 2,
      title: 'T',
      cards: [{ id: 'c1', tabId: 't9', kind: 'text', markdown: 'a' }]
    };
    expect(() => DashboardSpecV2Schema.parse(badTab)).toThrow(/unknown tab/);
  });

  test('metric query validation: empty metrics, bad limit, unknown kind', () => {
    const badMetrics = { ...metricQuery, metrics: [] };
    expect(() =>
      DashboardSpecV2Schema.parse({
        version: 2,
        title: 'T',
        cards: [{ id: 'c1', kind: 'chart', inline: { query: badMetrics, viz } }]
      })
    ).toThrow();
    const badLimit = { ...metricQuery, limit: 0 };
    expect(() =>
      DashboardSpecV2Schema.parse({
        version: 2,
        title: 'T',
        cards: [{ id: 'c1', kind: 'chart', inline: { query: badLimit, viz } }]
      })
    ).toThrow();
    const unknownKind = { kind: 'nosuch', sql: 'SELECT 1' };
    expect(() =>
      DashboardSpecV2Schema.parse({
        version: 2,
        title: 'T',
        cards: [{ id: 'c1', kind: 'chart', inline: { query: unknownKind, viz } }]
      })
    ).toThrow();
  });
});

describe('applyOps', () => {
  test('add_card appends card + auto layout, inverse removes it', () => {
    const card = { id: 'c2', kind: 'text', markdown: 'hello' } as const;
    const { spec, inverse } = applyOps(baseSpec(), [{ op: 'add_card', card }]);
    expect(spec.cards.map((c) => c.id)).toEqual(['c1', 'c2']);
    const added = spec.layout.find((l) => l.cardId === 'c2');
    expect(added).toMatchObject({ x: 0, y: 6, w: 6, h: 6 });
    const reverted = applyOps(spec, inverse);
    expect(reverted.spec).toEqual(baseSpec());
  });

  test('remove_card restores card + layout via inverse', () => {
    const before = baseSpec();
    const { spec, inverse } = applyOps(before, [{ op: 'remove_card', cardId: 'c1' }]);
    expect(spec.cards).toHaveLength(0);
    expect(spec.layout).toHaveLength(0);
    expect(applyOps(spec, inverse).spec).toEqual(before);
  });

  test('move/resize round-trip', () => {
    const before = baseSpec();
    const moved = applyOps(before, [{ op: 'move_card', cardId: 'c1', x: 6, y: 6 }]);
    expect(moved.spec.layout[0]).toMatchObject({ x: 6, y: 6 });
    expect(applyOps(moved.spec, moved.inverse).spec).toEqual(before);
    const resized = applyOps(before, [{ op: 'resize_card', cardId: 'c1', w: 12, h: 8 }]);
    expect(resized.spec.layout[0]).toMatchObject({ w: 12, h: 8 });
    expect(applyOps(resized.spec, resized.inverse).spec).toEqual(before);
  });

  test('update_card_viz / update_card_query / update_text round-trip', () => {
    const before = baseSpec();
    const viz2 = { type: 'line', mapping: {}, options: { smoothLine: true } } as const;
    const a = applyOps(before, [{ op: 'update_card_viz', cardId: 'c1', viz: viz2 }]);
    expect(a.spec.cards[0]).toMatchObject({ kind: 'chart' });
    expect(applyOps(a.spec, a.inverse).spec).toEqual(before);

    const q2 = { kind: 'sql', sql: 'SELECT 1' } as const;
    const b = applyOps(before, [{ op: 'update_card_query', cardId: 'c1', query: q2 }]);
    expect(applyOps(b.spec, b.inverse).spec).toEqual(before);

    const withText = applyOps(before, [
      { op: 'add_card', card: { id: 't1', kind: 'text', markdown: 'a' } }
    ]);
    const c = applyOps(withText.spec, [{ op: 'update_text', cardId: 't1', markdown: 'b' }]);
    expect(applyOps(c.spec, c.inverse).spec).toEqual(withText.spec);
  });

  test('tabs: add/rename/remove round-trip, cards untabbed then restored', () => {
    const before = baseSpec();
    const added = applyOps(before, [
      { op: 'add_tab', tab: { id: 't1', label: 'Main' } },
      { op: 'set_card_tab', cardId: 'c1', tabId: 't1' }
    ]);
    expect(added.spec.tabs).toHaveLength(1);
    expect(added.spec.cards[0].tabId).toBe('t1');
    const removed = applyOps(added.spec, [{ op: 'remove_tab', tabId: 't1' }]);
    expect(removed.spec.tabs).toHaveLength(0);
    expect(removed.spec.cards[0].tabId).toBeUndefined();
    expect(applyOps(removed.spec, removed.inverse).spec).toEqual(added.spec);
    const renamed = applyOps(added.spec, [{ op: 'rename_tab', tabId: 't1', label: 'New' }]);
    expect(applyOps(renamed.spec, renamed.inverse).spec).toEqual(added.spec);
  });

  test('filters: set/remove round-trip, set_title round-trip', () => {
    const before = baseSpec();
    const filter = {
      id: 'f1',
      name: 'Region',
      type: 'dimension_filter',
      target: { modelId: 'model-1', dimension: 'region' }
    } as const;
    const a = applyOps(before, [{ op: 'set_filter', filter }]);
    expect(a.spec.filters).toHaveLength(1);
    const b = applyOps(a.spec, [{ op: 'remove_filter', filterId: 'f1' }]);
    expect(b.spec.filters).toHaveLength(0);
    expect(applyOps(b.spec, b.inverse).spec).toEqual(a.spec);
    const t = applyOps(before, [{ op: 'set_title', title: 'Renamed' }]);
    expect(t.spec.title).toBe('Renamed');
    expect(applyOps(t.spec, t.inverse).spec).toEqual(before);
  });

  test('multi-op sequence inverts as a whole', () => {
    const before = baseSpec();
    const ops: PatchOp[] = [
      { op: 'set_title', title: 'Q2' },
      { op: 'add_card', card: { id: 'c2', kind: 'text', markdown: 'note' } },
      { op: 'move_card', cardId: 'c1', x: 0, y: 6 }
    ];
    const { spec, inverse } = applyOps(before, ops);
    expect(spec.title).toBe('Q2');
    expect(spec.cards).toHaveLength(2);
    expect(applyOps(spec, inverse).spec).toEqual(before);
  });

  test('illegal ops are rejected: unknown ids, duplicates, wrong card kinds', () => {
    const before = baseSpec();
    expect(() => applyOps(before, [{ op: 'remove_card', cardId: 'nope' }])).toThrow(/Unknown card/);
    expect(() =>
      applyOps(before, [{ op: 'add_card', card: { id: 'c1', kind: 'text', markdown: 'x' } }])
    ).toThrow(/already exists/);
    expect(() => applyOps(before, [{ op: 'update_text', cardId: 'c1', markdown: 'x' }])).toThrow(
      /not a text card/
    );
    expect(() =>
      applyOps(before, [
        { op: 'update_card_viz', cardId: 'c1', viz: { type: 'bar', mapping: {}, options: {} } }
      ])
    ).not.toThrow();
    expect(() => applyOps(before, [{ op: 'rename_tab', tabId: 't9', label: 'x' }])).toThrow(
      /Unknown tab/
    );
    expect(() => applyOps(before, [{ op: 'remove_filter', filterId: 'f9' }])).toThrow(
      /Unknown filter/
    );
    expect(() =>
      applyOps(before, [{ op: 'set_card_tab', cardId: 'c1', tabId: 't9' }])
    ).toThrow(/Unknown tab/);
    expect(() => applyOps(before, [{ op: 'nope' } as unknown as PatchOp])).toThrow();
  });
});
