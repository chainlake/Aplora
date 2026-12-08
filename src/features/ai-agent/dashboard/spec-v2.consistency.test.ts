// Cross-repo consistency: console mirror vs gateway canonical.
//
// The console MUST NOT drift from `chainlake-gateway/src/agents/dashboard-spec.ts`
// (schemas) and `dashboard-ops.ts` (behavior). Edit the canonical files first,
// then run `npm run sync:dashboard-spec`.
//
// Why behavioral comparison instead of `z.toJSONSchema()` deep-equal:
// the two repos carry different zod v4 minors (console 4.6.x, gateway 4.4.x)
// in separate node_modules, and the JSON-Schema serializer output for
// identical schemas differs across versions (e.g. `anyOf` vs `allOf` for
// `.and()`). Comparing accept/reject behavior plus JSON-normalized parse
// output is version-proof: any schema change alters some fixture outcome.
// JSON normalization (round-trip) also erases `undefined`-vs-absent key
// artifacts, which are irrelevant on the wire.
import assert from 'node:assert';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { DashboardSpecV2Schema as MirrorSpec } from './spec-v2.ts';
import { applyOps as applyMirrorOps, type PatchOp as MirrorOp } from './spec-ops.ts';

const gatewayRoot = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  '..',
  '..',
  'chainlake-gateway'
);
// Skip (rather than fail) when the sibling repo is checked out but not
// bootstrapped: its sources import their own zod/node_modules. The runtime
// comparison still runs in CI, where both repos are installed.
const gatewayReady = existsSync(join(gatewayRoot, 'node_modules'));

let CanonicalSpec!: typeof MirrorSpec;
let applyCanonicalOps!: typeof applyMirrorOps;
if (gatewayReady) {
  // Non-literal specifiers keep tsc from pulling the sibling repo's sources
  // into this project's typecheck while preserving the runtime check.
  const specModule = (await import(join(gatewayRoot, 'src/agents/dashboard-spec.ts'))) as {
    DashboardSpecV2Schema: typeof MirrorSpec;
  };
  const opsModule = (await import(join(gatewayRoot, 'src/agents/dashboard-ops.ts'))) as {
    applyOps: typeof applyMirrorOps;
  };
  CanonicalSpec = specModule.DashboardSpecV2Schema;
  applyCanonicalOps = opsModule.applyOps;
}
const describeCanonical = gatewayReady ? describe : describe.skip;

const norm = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

const metricQuery = {
  kind: 'metric',
  modelId: 'model-1',
  metrics: ['m-revenue'],
  groupBy: ['region'],
  filters: []
};

const viz = { type: 'bar', mapping: { x: 'region', y: 'metric_value' }, options: {} };

function baseSpec() {
  // Parsed once: assertions compare parse outputs (with defaults applied),
  // so the baseline must carry defaults too. Raw-vs-parsed can never be
  // deep-strict-equal; that asymmetry is a test artifact, not drift.
  return MirrorSpec.parse({
    version: 2,
    title: 'Sales',
    cards: [{ id: 'c1', kind: 'chart', inline: { query: metricQuery, viz } }],
    layout: [{ cardId: 'c1', x: 0, y: 0, w: 12, h: 6 }]
  });
}

/** Valid documents exercising every schema branch. */
function validCorpus(): unknown[] {
  const fullMetricQuery = {
    kind: 'metric',
    modelId: 'model-1',
    metrics: ['m1', 'm2'],
    groupBy: ['region', 'day'],
    timeGrain: 'month',
    filters: [
      { dimension: 'region', op: '=', value: 'EMEA' },
      { dimension: 'status', op: 'in', value: ['a', 'b'] },
      { dimension: 'deleted', op: 'is_null' }
    ],
    orderBy: [{ field: 'metric_value_0', direction: 'desc' }],
    limit: 500
  };
  return [
    baseSpec(),
    {
      version: 2,
      title: 'Ops board',
      description: 'd',
      tabs: [{ id: 't1', label: 'Main' }],
      cards: [
        {
          id: 'c1',
          tabId: 't1',
          title: 'Chart',
          kind: 'chart',
          inline: { query: fullMetricQuery, viz },
          filterOverrides: { ignore: ['f2'], force: [] }
        },
        { id: 'c2', tabId: 't1', kind: 'chart', ref: { chartId: 'asset-1' } },
        {
          id: 'c3',
          kind: 'chart',
          inline: {
            query: { kind: 'sql', sql: 'SELECT 1', columns: [{ name: 'n', type: 'number' }] },
            viz: { type: 'table', mapping: {}, options: {} }
          }
        },
        {
          id: 'c4',
          kind: 'chart',
          inline: {
            viz: { type: 'line', mapping: {}, options: {} },
            snapshot: { columns: [{ name: 'x' }], rows: [{ x: 1 }] }
          }
        },
        { id: 'c5', kind: 'text', markdown: 'hello' },
        { id: 'c6', kind: 'stat', label: 'KPI', value: '42', delta: '+1' },
        { id: 'c7', kind: 'stat', label: 'Live', query: fullMetricQuery }
      ],
      layout: [
        { cardId: 'c1', x: 0, y: 0, w: 6, h: 6, minW: 2, minH: 2 },
        { cardId: 'c2', x: 6, y: 0, w: 6, h: 6 }
      ],
      filters: [
        {
          id: 'f1',
          name: 'Region',
          type: 'dimension_filter',
          target: { modelId: 'model-1', dimension: 'region' },
          multi: true
        },
        {
          id: 'f2',
          name: 'When',
          type: 'date_range',
          target: { dimension: 'day' },
          default: { from: '2024-01-01', to: '2024-02-01' }
        },
        { id: 'f3', name: 'Q', type: 'text', target: { dimension: 'note' } }
      ]
    }
  ];
}

/** Documents each violating rule must reject. */
function invalidCorpus(): Array<{ doc: unknown; why: string }> {
  return [
    { doc: { ...baseSpec(), title: '' }, why: 'empty title' },
    {
      doc: { ...baseSpec(), layout: [{ cardId: 'nope', x: 0, y: 0, w: 6, h: 6 }] },
      why: 'layout references unknown card'
    },
    {
      doc: { ...baseSpec(), cards: [{ id: 'c1', kind: 'chart' }] },
      why: 'chart needs ref or inline'
    },
    {
      doc: {
        ...baseSpec(),
        cards: [{ id: 'c1', kind: 'chart', ref: { chartId: 'a' }, inline: { viz } }]
      },
      why: 'chart with both ref and inline'
    },
    {
      doc: { ...baseSpec(), cards: [{ id: 'c1', tabId: 't9', kind: 'text', markdown: 'x' }] },
      why: 'unknown tab ref'
    },
    {
      doc: {
        version: 2,
        title: 'T',
        cards: [
          { id: 'c1', kind: 'text', markdown: 'a' },
          { id: 'c1', kind: 'text', markdown: 'b' }
        ]
      },
      why: 'duplicate card ids'
    },
    {
      doc: {
        ...baseSpec(),
        cards: [
          {
            id: 'c1',
            kind: 'chart',
            inline: { query: { kind: 'metric', metrics: [], groupBy: [] }, viz }
          }
        ]
      },
      why: 'empty metrics'
    },
    {
      doc: {
        ...baseSpec(),
        cards: [
          {
            id: 'c1',
            kind: 'chart',
            inline: {
              query: { kind: 'metric', metrics: ['m'], groupBy: [], limit: 0 },
              viz
            }
          }
        ]
      },
      why: 'limit zero'
    },
    {
      doc: {
        ...baseSpec(),
        cards: [
          {
            id: 'c1',
            kind: 'chart',
            inline: {
              query: {
                kind: 'metric',
                metrics: ['m'],
                groupBy: [],
                orderBy: [{ field: 'x', direction: 'sideways' }]
              },
              viz
            }
          }
        ]
      },
      why: 'bad orderBy direction'
    },
    {
      doc: {
        ...baseSpec(),
        cards: [{ id: 'c1', kind: 'chart', inline: { query: { kind: 'nosuch' }, viz } }]
      },
      why: 'unknown query kind'
    },
    {
      doc: {
        ...baseSpec(),
        cards: [{ id: 'c1', kind: 'chart', inline: { query: { kind: 'sql', sql: '' }, viz } }]
      },
      why: 'empty sql'
    }
  ];
}

describeCanonical('console mirror matches gateway canonical', () => {
  it('accepts and normalizes the same valid documents', () => {
    for (const doc of validCorpus()) {
      const mirrorOut = MirrorSpec.parse(doc);
      const canonicalOut = CanonicalSpec.parse(doc);
      assert.deepStrictEqual(
        norm(mirrorOut),
        norm(canonicalOut),
        `divergent normalization for ${JSON.stringify(doc).slice(0, 120)}`
      );
    }
  });

  it('rejects the same invalid documents', () => {
    for (const { doc, why } of invalidCorpus()) {
      assert.throws(() => MirrorSpec.parse(doc), `mirror accepts (${why})`);
      assert.throws(() => CanonicalSpec.parse(doc), `canonical accepts (${why})`);
    }
  });

  it('applyOps behaves identically on shared fixtures', () => {
    const fixtures: MirrorOp[][] = [
      [{ op: 'add_card', card: { id: 'c2', kind: 'text', markdown: 'hi' } }],
      [{ op: 'move_card', cardId: 'c1', x: 6, y: 6 }],
      [{ op: 'update_card_viz', cardId: 'c1', viz: { type: 'line', mapping: {}, options: {} } }],
      [{ op: 'update_card_query', cardId: 'c1', query: { kind: 'sql', sql: 'SELECT 1' } }],
      [
        { op: 'update_card_query', cardId: 'c1', query: { kind: 'sql', sql: 'SELECT 1' } },
        { op: 'update_card_query', cardId: 'c1' }
      ],
      [{ op: 'set_title', title: 'Q2' }],
      [
        { op: 'add_tab', tab: { id: 't1', label: 'Main' } },
        { op: 'set_card_tab', cardId: 'c1', tabId: 't1' },
        { op: 'remove_tab', tabId: 't1' }
      ],
      [
        {
          op: 'set_filter',
          filter: {
            id: 'f1',
            name: 'R',
            type: 'dimension_filter',
            target: { dimension: 'region' },
            multi: false
          }
        },
        { op: 'remove_filter', filterId: 'f1' }
      ],
      [
        { op: 'set_title', title: 'Q2' },
        { op: 'add_card', card: { id: 'c2', kind: 'text', markdown: 'note' } },
        { op: 'move_card', cardId: 'c1', x: 0, y: 6 },
        { op: 'resize_card', cardId: 'c2', w: 12, h: 4 }
      ]
    ];
    for (const ops of fixtures) {
      const mirror = applyMirrorOps(baseSpec(), ops);
      const canonical = applyCanonicalOps(
        baseSpec(),
        ops as unknown as Parameters<typeof applyCanonicalOps>[1]
      );
      assert.deepStrictEqual(norm(mirror.spec), norm(canonical.spec));
      assert.deepStrictEqual(norm(mirror.inverse), norm(canonical.inverse));
      assert.deepStrictEqual(
        norm(applyMirrorOps(mirror.spec, mirror.inverse).spec),
        norm(baseSpec())
      );
      assert.deepStrictEqual(
        norm(applyCanonicalOps(canonical.spec, canonical.inverse).spec),
        norm(baseSpec())
      );
    }
  });

  it('both reject the same illegal ops', () => {
    const illegal: MirrorOp[][] = [
      [{ op: 'remove_card', cardId: 'nope' }],
      [{ op: 'update_text', cardId: 'c1', markdown: 'x' }],
      [{ op: 'set_card_tab', cardId: 'c1', tabId: 't9' }],
      [{ op: 'add_card', card: { id: 'c1', kind: 'text', markdown: 'x' } }],
      [
        {
          op: 'update_card_query',
          cardId: 'c1',
          query: {
            kind: 'metric',
            metrics: [] as string[],
            groupBy: [] as string[],
            filters: [],
            orderBy: []
          }
        }
      ]
    ];
    for (const ops of illegal) {
      assert.throws(() => applyMirrorOps(baseSpec(), ops));
      assert.throws(() =>
        applyCanonicalOps(baseSpec(), ops as unknown as Parameters<typeof applyCanonicalOps>[1])
      );
    }
  });
});
