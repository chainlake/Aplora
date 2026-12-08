/**
 * Deterministic DSL v1 -> DashboardSpec v2 conversion (server-side).
 *
 * The agent keeps authoring the familiar sections/row DSL; what gets stored
 * (and what the console renders for new dashboards) is always v2. The mapping
 * is template-driven so the same DSL always yields the same grid:
 *
 * - top-level section order is preserved, stacked vertically on a 12-col grid;
 * - `row` sections distribute columns evenly (2 -> 6+6, 3 -> 4+4+4);
 * - lone chart -> full width; table -> full width, taller;
 * - chart sections with a Phase-1 `query` become executable cards (no inline
 *   rows — v2 renders by executing the QuerySpec);
 * - chart sections WITHOUT a query become snapshot cards (frozen rows, marked
 *   stale by the renderer) so legacy agent output stays viewable;
 * - stat_cards/text map 1:1.
 *
 * Pure function, unit-tested. No DB reads: modelIds are intentionally left
 * absent — the executor resolves the model from the metric rows.
 */

import type { DashboardDSL } from './dashboard-dsl';
import type {
  DashboardCard,
  DashboardLayoutItem,
  DashboardSpecV2,
  QueryFilter,
  QuerySpec,
  VizSpec
} from './dashboard-spec';

type DslSection = NonNullable<DashboardDSL['sections']>[number];
type DslChartSection = Extract<DslSection, { type: 'chart' }>;

function chartTypeOf(section: DslChartSection): VizSpec['type'] {
  // v1 has exactly bar/line/area/pie/scatter — all valid v2 types.
  return section.chart_type;
}

function queryOf(section: DslChartSection): QuerySpec | undefined {
  const query = section.query;
  if (!query) return undefined;
  if ('sql' in query) return { kind: 'sql', sql: query.sql };
  return {
    kind: 'metric',
    metrics: [query.metric.metricId],
    groupBy: query.metric.groupBy ?? [],
    filters: (query.metric.filters ?? []) as QueryFilter[],
    orderBy: []
  };
}

/** Positional mapping fallback: x = first group-by dim, y left to the renderer. */
function mappingOf(section: DslChartSection): VizSpec['mapping'] {
  const query = section.query;
  if (query && 'metric' in query && query.metric.groupBy?.length) {
    return { x: query.metric.groupBy[0] };
  }
  return {};
}

interface FrozenSnapshot {
  columns: Array<{ name: string; type?: string }>;
  rows: Array<Record<string, unknown>>;
}

function snapshotOf(section: DslChartSection): FrozenSnapshot | undefined {
  const data = section.data;
  if (!data || data.series.length === 0) return undefined;
  const columns = [
    { name: 'category', type: 'string' as const },
    ...data.series.map((s) => ({ name: s.name, type: 'number' as const }))
  ];
  const length = Math.max(data.categories?.length ?? 0, ...data.series.map((s) => s.data.length));
  const rows: Array<Record<string, unknown>> = [];
  for (let i = 0; i < length; i++) {
    const row: Record<string, unknown> = {
      category: data.categories?.[i] ?? `row ${i + 1}`
    };
    for (const s of data.series) row[s.name] = s.data[i] ?? null;
    rows.push(row);
  }
  return { columns, rows };
}

let cardSeq = 0;

function nextId(prefix: string): string {
  cardSeq += 1;
  return `${prefix}-${cardSeq}`;
}

function chartCard(section: DslChartSection, title?: string): { card: DashboardCard; height: number } {
  const query = queryOf(section);
  const snapshot = query === undefined ? snapshotOf(section) : undefined;
  const card: DashboardCard = {
    id: nextId('card'),
    ...(title !== undefined ? { title } : section.title ? { title: section.title } : {}),
    kind: 'chart',
    inline: {
      ...(query !== undefined ? { query } : {}),
      viz: { type: chartTypeOf(section), mapping: mappingOf(section), options: {} },
      ...(snapshot !== undefined ? { snapshot } : {})
    }
  };
  return { card, height: 6 };
}

function tableCard(section: Extract<DslSection, { type: 'table' }>): { card: DashboardCard; height: number } {
  return {
    card: {
      id: nextId('card'),
      title: section.title,
      kind: 'chart',
      inline: {
        viz: { type: 'table', mapping: {}, options: {} },
        snapshot: {
          columns: section.columns.map((c) => ({ name: c.key, type: 'string' as const })),
          rows: section.rows.map((row) => ({ ...row }))
        }
      }
    },
    height: 8
  };
}

function leafCards(section: DslSection): Array<{ card: DashboardCard; height: number }> {
  switch (section.type) {
    case 'chart':
      return [chartCard(section, section.title)];
    case 'table':
      return [tableCard(section)];
    case 'text':
      return [
        {
          card: { id: nextId('card'), kind: 'text', markdown: section.content },
          height: 2
        }
      ];
    case 'stat_cards':
      return section.cards.map((stat) => ({
        card: {
          id: nextId('card'),
          kind: 'stat' as const,
          label: stat.label,
          value: stat.value,
          ...(stat.delta !== undefined ? { delta: stat.delta } : {})
        },
        height: 3
      }));
    case 'row':
      return [];
  }
}

export function dslToSpecV2(dsl: DashboardDSL): DashboardSpecV2 {
  cardSeq = 0;
  const cards: DashboardCard[] = [];
  const layout: DashboardLayoutItem[] = [];
  let y = 0;
  let tabSeq = 0;

  const placeRow = (
    built: Array<{ card: DashboardCard; height: number }>,
    widths: number[],
    tabId: string | undefined
  ) => {
    let x = 0;
    let rowH = 0;
    for (let i = 0; i < built.length; i++) {
      const w = widths[Math.min(i, widths.length - 1)];
      const { card, height } = built[i];
      if (tabId !== undefined) card.tabId = tabId;
      cards.push(card);
      layout.push({ cardId: card.id, x, y, w, h: height, minW: 2, minH: 2 });
      x += w;
      rowH = Math.max(rowH, height);
    }
    y += rowH;
  };

  const convertSections = (sections: DslSection[], tabId: string | undefined) => {
    for (const section of sections) {
      if (section.type === 'row') {
        const colWidth = section.columns.length === 3 ? 4 : 6;
        const startY = y;
        let rowH = 0;
        section.columns.forEach((col, colIndex) => {
          const built = col.flatMap((child) => leafCards(child));
          let cy = startY;
          for (const { card, height } of built) {
            if (tabId !== undefined) card.tabId = tabId;
            cards.push(card);
            layout.push({ cardId: card.id, x: colIndex * colWidth, y: cy, w: colWidth, h: height, minW: 2, minH: 2 });
            cy += height;
          }
          rowH = Math.max(rowH, cy - startY);
        });
        y = startY + rowH;
        continue;
      }
      const built = leafCards(section);
      const fullWidth = section.type === 'table' || section.type === 'chart';
      placeRow(built, [fullWidth ? 12 : 12], tabId);
    }
  };

  const tabs =
    dsl.tabs?.map((tab) => ({ id: tab.id || `tab-${++tabSeq}`, label: tab.label })) ?? [];
  if (dsl.tabs?.length) {
    for (let i = 0; i < dsl.tabs.length; i++) {
      convertSections(dsl.tabs[i].sections, tabs[i].id);
    }
  } else {
    convertSections(dsl.sections ?? [], undefined);
  }

  const description =
    [dsl.description, dsl.footnote].filter((part) => part && part.length > 0).join('\n\n') || undefined;

  return {
    version: 2,
    title: dsl.title,
    ...(description !== undefined ? { description } : {}),
    tabs,
    cards,
    layout,
    filters: []
  };
}
