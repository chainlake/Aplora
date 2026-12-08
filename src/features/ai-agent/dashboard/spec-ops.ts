/**
 * Unified Chart/Dashboard Spec v2 — CONSOLE MIRROR.
 *
 * Canonical source: chainlake-gateway `src/agents/dashboard-ops.ts`.
 * This file MUST stay semantically identical to the canonical file (only this
 * header and import paths/extensions differ); the consistency test
 * (`spec-v2.consistency.test.ts`) compares both schemas structurally and
 * fails on any drift. To change: edit the gateway canonical first, then run
 * `npm run sync:dashboard-spec`.
 */

import { z } from 'zod';

import {
  DashboardCardSchema,
  DashboardFilterSchema,
  DashboardLayoutItemSchema,
  DashboardSpecV2Schema,
  DashboardTabSchema,
  QuerySpecSchema,
  VizSpecSchema,
  type DashboardCard,
  type DashboardLayoutItem,
  type DashboardSpecV2
} from './spec-v2.ts';

// ---------------------------------------------------------------------------
// Op schemas (13 required + set_card_tab, which remove_tab's inverse needs)
// ---------------------------------------------------------------------------

const CardIdSchema = z.object({ cardId: z.string().min(1) });

export const PatchOpSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('add_card'),
    card: DashboardCardSchema,
    layout: DashboardLayoutItemSchema.optional()
  }),
  z.object({ op: z.literal('remove_card') }).merge(CardIdSchema),
  z
    .object({ op: z.literal('move_card'), x: z.number().int().min(0), y: z.number().int().min(0) })
    .merge(CardIdSchema),
  z
    .object({
      op: z.literal('resize_card'),
      w: z.number().int().min(1),
      h: z.number().int().min(1)
    })
    .merge(CardIdSchema),
  z.object({ op: z.literal('update_card_viz'), viz: VizSpecSchema }).merge(CardIdSchema),
  z
    .object({ op: z.literal('update_card_query'), query: QuerySpecSchema.optional() })
    .merge(CardIdSchema),
  z.object({ op: z.literal('update_text'), markdown: z.string() }).merge(CardIdSchema),
  z
    .object({ op: z.literal('set_card_tab'), tabId: z.string().min(1).nullable().optional() })
    .merge(CardIdSchema),
  z.object({ op: z.literal('add_tab'), tab: DashboardTabSchema }),
  z.object({ op: z.literal('rename_tab'), tabId: z.string().min(1), label: z.string().min(1) }),
  z.object({ op: z.literal('remove_tab'), tabId: z.string().min(1) }),
  z.object({ op: z.literal('set_filter'), filter: DashboardFilterSchema }),
  z.object({ op: z.literal('remove_filter'), filterId: z.string().min(1) }),
  z.object({ op: z.literal('set_title'), title: z.string().min(1) })
]);
export type PatchOp = z.infer<typeof PatchOpSchema>;

export interface ApplyOpsResult {
  spec: DashboardSpecV2;
  /** Ops that restore the input spec, in application order. */
  inverse: PatchOp[];
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function findCard(spec: DashboardSpecV2, cardId: string): DashboardCard {
  const card = spec.cards.find((c) => c.id === cardId);
  if (!card) throw new Error(`Unknown card "${cardId}".`);
  return card;
}

function layoutOf(spec: DashboardSpecV2, cardId: string): DashboardLayoutItem | undefined {
  return spec.layout.find((item) => item.cardId === cardId);
}

/** Default placement for add_card without an explicit layout: first free row. */
function autoLayout(spec: DashboardSpecV2): Omit<DashboardLayoutItem, 'cardId'> {
  const bottom = spec.layout.reduce((max, item) => Math.max(max, item.y + item.h), 0);
  return { x: 0, y: bottom, w: 6, h: 6, minW: 2, minH: 2 };
}

function asChartCard(
  card: DashboardCard,
  cardId: string
): Extract<DashboardCard, { kind: 'chart' }> {
  if (card.kind !== 'chart') throw new Error(`Card "${cardId}" is not a chart card.`);
  return card;
}

function asTextCard(card: DashboardCard, cardId: string): Extract<DashboardCard, { kind: 'text' }> {
  if (card.kind !== 'text') throw new Error(`Card "${cardId}" is not a text card.`);
  return card;
}

/**
 * Apply ops to a spec, returning the new spec plus inverse ops.
 * Throws on schema violations (bad spec, bad op) and on semantic violations
 * (unknown card/tab/filter ids, duplicate ids on add). Pure: inputs untouched.
 */
export function applyOps(specInput: unknown, opsInput: unknown): ApplyOpsResult {
  const spec = clone(DashboardSpecV2Schema.parse(specInput));
  const ops = z.array(PatchOpSchema).parse(opsInput);
  const inverse: PatchOp[] = [];

  for (const op of ops) {
    switch (op.op) {
      case 'add_card': {
        if (spec.cards.some((c) => c.id === op.card.id)) {
          throw new Error(`Card "${op.card.id}" already exists.`);
        }
        spec.cards.push(clone(op.card));
        spec.layout.push({ ...(op.layout ?? autoLayout(spec)), cardId: op.card.id });
        inverse.unshift({ op: 'remove_card', cardId: op.card.id });
        break;
      }
      case 'remove_card': {
        const card = findCard(spec, op.cardId);
        const layout = layoutOf(spec, op.cardId);
        spec.cards = spec.cards.filter((c) => c.id !== op.cardId);
        spec.layout = spec.layout.filter((item) => item.cardId !== op.cardId);
        inverse.unshift(
          layout
            ? { op: 'add_card', card: clone(card), layout: clone(layout) }
            : { op: 'add_card', card: clone(card) }
        );
        break;
      }
      case 'move_card': {
        findCard(spec, op.cardId);
        const item = layoutOf(spec, op.cardId);
        if (!item) throw new Error(`Card "${op.cardId}" has no layout entry.`);
        const prev = { x: item.x, y: item.y };
        item.x = op.x;
        item.y = op.y;
        inverse.unshift({ op: 'move_card', cardId: op.cardId, ...prev });
        break;
      }
      case 'resize_card': {
        findCard(spec, op.cardId);
        const item = layoutOf(spec, op.cardId);
        if (!item) throw new Error(`Card "${op.cardId}" has no layout entry.`);
        const prev = { w: item.w, h: item.h };
        item.w = op.w;
        item.h = op.h;
        inverse.unshift({ op: 'resize_card', cardId: op.cardId, ...prev });
        break;
      }
      case 'update_card_viz': {
        const card = asChartCard(findCard(spec, op.cardId), op.cardId);
        if (!card.inline)
          throw new Error(`Card "${op.cardId}" references an asset and has no inline viz.`);
        const prev = clone(card.inline.viz);
        card.inline.viz = clone(op.viz);
        inverse.unshift({ op: 'update_card_viz', cardId: op.cardId, viz: prev });
        break;
      }
      case 'update_card_query': {
        const card = asChartCard(findCard(spec, op.cardId), op.cardId);
        if (!card.inline)
          throw new Error(`Card "${op.cardId}" references an asset and has no inline query.`);
        const hadQuery = card.inline.query !== undefined;
        const prev = hadQuery ? clone(card.inline.query) : undefined;
        if (op.query === undefined) delete card.inline.query;
        else card.inline.query = clone(op.query);
        inverse.unshift(
          prev === undefined
            ? { op: 'update_card_query', cardId: op.cardId }
            : { op: 'update_card_query', cardId: op.cardId, query: prev }
        );
        break;
      }
      case 'update_text': {
        const card = asTextCard(findCard(spec, op.cardId), op.cardId);
        const prev = card.markdown;
        card.markdown = op.markdown;
        inverse.unshift({ op: 'update_text', cardId: op.cardId, markdown: prev });
        break;
      }
      case 'set_card_tab': {
        const card = findCard(spec, op.cardId);
        if (op.tabId != null && !spec.tabs.some((t) => t.id === op.tabId)) {
          throw new Error(`Unknown tab "${op.tabId}".`);
        }
        const prev = card.tabId;
        if (op.tabId == null) delete card.tabId;
        else card.tabId = op.tabId;
        inverse.unshift(
          prev === undefined
            ? { op: 'set_card_tab', cardId: op.cardId, tabId: null }
            : { op: 'set_card_tab', cardId: op.cardId, tabId: prev }
        );
        break;
      }
      case 'add_tab': {
        if (spec.tabs.some((t) => t.id === op.tab.id)) {
          throw new Error(`Tab "${op.tab.id}" already exists.`);
        }
        spec.tabs.push(clone(op.tab));
        inverse.unshift({ op: 'remove_tab', tabId: op.tab.id });
        break;
      }
      case 'rename_tab': {
        const tab = spec.tabs.find((t) => t.id === op.tabId);
        if (!tab) throw new Error(`Unknown tab "${op.tabId}".`);
        const prev = tab.label;
        tab.label = op.label;
        inverse.unshift({ op: 'rename_tab', tabId: op.tabId, label: prev });
        break;
      }
      case 'remove_tab': {
        const tab = spec.tabs.find((t) => t.id === op.tabId);
        if (!tab) throw new Error(`Unknown tab "${op.tabId}".`);
        const displaced = spec.cards.filter((c) => c.tabId === op.tabId);
        spec.tabs = spec.tabs.filter((t) => t.id !== op.tabId);
        for (const card of displaced) delete card.tabId;
        for (const card of displaced) {
          inverse.unshift({ op: 'set_card_tab', cardId: card.id, tabId: op.tabId });
        }
        inverse.unshift({ op: 'add_tab', tab: clone(tab) });
        break;
      }
      case 'set_filter': {
        const existing = spec.filters.find((f) => f.id === op.filter.id);
        const prev = existing === undefined ? undefined : clone(existing);
        if (existing) spec.filters[spec.filters.indexOf(existing)] = clone(op.filter);
        else spec.filters.push(clone(op.filter));
        inverse.unshift(
          prev === undefined
            ? { op: 'remove_filter', filterId: op.filter.id }
            : { op: 'set_filter', filter: prev }
        );
        break;
      }
      case 'remove_filter': {
        const existing = spec.filters.find((f) => f.id === op.filterId);
        if (!existing) throw new Error(`Unknown filter "${op.filterId}".`);
        spec.filters = spec.filters.filter((f) => f.id !== op.filterId);
        inverse.unshift({ op: 'set_filter', filter: clone(existing) });
        break;
      }
      case 'set_title': {
        const prev = spec.title;
        spec.title = op.title;
        inverse.unshift({ op: 'set_title', title: prev });
        break;
      }
      default: {
        const exhaustive: never = op;
        throw new Error(`Unsupported op: ${JSON.stringify(exhaustive)}.`);
      }
    }
  }

  // Re-validate the result so a legal-looking op sequence can never produce
  // an illegal spec (defense in depth; e.g. layout/cardId drift).
  const validated = DashboardSpecV2Schema.parse(spec);
  return { spec: validated, inverse };
}

export type {
  DashboardCard,
  DashboardFilter,
  DashboardLayoutItem,
  DashboardSpecV2,
  DashboardTab
} from './spec-v2.ts';
