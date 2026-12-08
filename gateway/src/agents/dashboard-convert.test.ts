// Batch 1: deterministic DSL v1 -> Spec v2 conversion.
import { describe, expect, test } from 'bun:test';

import { dslToSpecV2 } from './dashboard-convert';
import { DashboardSpecV2Schema } from './dashboard-spec';
import type { DashboardDSL } from './dashboard-dsl';

function dsl(sections: DashboardDSL['sections']): DashboardDSL {
  return { version: 1, title: 'T', sections };
}

describe('dslToSpecV2', () => {
  test('single chart with metric query becomes a full-width executable card', () => {
    const spec = dslToSpecV2(
      dsl([
        {
          type: 'chart',
          title: 'Revenue',
          chart_type: 'bar',
          query: { metric: { metricId: 'm1', groupBy: ['region'] } },
          data: { series: [] }
        }
      ])
    );
    const parsed = DashboardSpecV2Schema.parse(spec);
    expect(parsed.cards).toHaveLength(1);
    expect(parsed.layout).toEqual([
      { cardId: parsed.cards[0].id, x: 0, y: 0, w: 12, h: 6, minW: 2, minH: 2 }
    ]);
    const card = parsed.cards[0];
    expect(card.kind).toBe('chart');
    if (card.kind !== 'chart' || !card.inline?.query) throw new Error('unreachable');
    expect(card.inline.query).toMatchObject({ kind: 'metric', metrics: ['m1'], groupBy: ['region'] });
    expect(card.inline.viz.type).toBe('bar');
    expect(card.inline.viz.mapping).toMatchObject({ x: 'region' });
    expect(card.inline.snapshot).toBeUndefined();
  });

  test('chart without query becomes a snapshot card', () => {
    const spec = dslToSpecV2(
      dsl([
        {
          type: 'chart',
          title: 'Old',
          chart_type: 'line',
          data: { categories: ['a', 'b'], series: [{ name: 's1', data: [1, 2] }] }
        }
      ])
    );
    const card = DashboardSpecV2Schema.parse(spec).cards[0];
    expect(card.kind).toBe('chart');
    if (card.kind !== 'chart' || !card.inline) throw new Error('unreachable');
    expect(card.inline.query).toBeUndefined();
    expect(card.inline.snapshot?.rows).toEqual([
      { category: 'a', s1: 1 },
      { category: 'b', s1: 2 }
    ]);
  });

  test('row sections distribute columns evenly (2 -> 6+6, 3 -> 4+4+4)', () => {
    const chart = (title: string) => ({
      type: 'chart' as const,
      title,
      chart_type: 'bar' as const,
      data: { series: [{ name: 's', data: [1] }] }
    });
    const two = dslToSpecV2(dsl([{ type: 'row', columns: [[chart('a')], [chart('b')]] }]));
    expect(two.layout.map((l) => [l.x, l.w])).toEqual([
      [0, 6],
      [6, 6]
    ]);
    const three = dslToSpecV2(
      dsl([{ type: 'row', columns: [[chart('a')], [chart('b')], [chart('c')]] }])
    );
    expect(three.layout.map((l) => [l.x, l.w])).toEqual([
      [0, 4],
      [4, 4],
      [8, 4]
    ]);
  });

  test('tabs, text, stats and tables convert with tab assignment', () => {
    const spec = dslToSpecV2({
      version: 1,
      title: 'T',
      tabs: [
        {
          id: 't1',
          label: 'Main',
          sections: [
            { type: 'text', content: 'hello' },
            { type: 'stat_cards', cards: [{ label: 'KPI', value: '42', delta: '+1' }] },
            {
              type: 'table',
              title: 'Rows',
              columns: [{ key: 'a', label: 'A' }],
              rows: [{ a: 'x' }]
            }
          ]
        }
      ]
    });
    const parsed = DashboardSpecV2Schema.parse(spec);
    expect(parsed.tabs).toEqual([{ id: 't1', label: 'Main' }]);
    expect(parsed.cards.map((c) => c.kind)).toEqual(['text', 'stat', 'chart']);
    for (const card of parsed.cards) expect(card.tabId).toBe('t1');
    const table = parsed.cards[2];
    expect(table.kind).toBe('chart');
    if (table.kind !== 'chart' || !table.inline) throw new Error('unreachable');
    expect(table.inline.viz.type).toBe('table');
    expect(table.inline.snapshot?.rows).toEqual([{ a: 'x' }]);
    expect(parsed.layout.find((l) => l.cardId === table.id)?.w).toBe(12);
  });

  test('conversion is deterministic', () => {
    const input = dsl([
      {
        type: 'chart',
        title: 'R',
        chart_type: 'pie',
        query: { sql: 'SELECT 1' },
        data: { series: [] }
      }
    ]);
    expect(dslToSpecV2(input)).toEqual(dslToSpecV2(input));
  });
});
