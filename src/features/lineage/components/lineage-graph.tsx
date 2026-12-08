'use client';

// LineageGraph — the shared, read-only lineage canvas reused by the Model
// detail "Lineage" tab and the Data Explorer table "Lineage" tab.
//
// Responsibilities are split the way dbt-style lineage views split them:
//   - React Flow owns interaction (drag / zoom / pan / custom node rendering);
//   - dagre owns layout (where each node sits, left-to-right so upstream is to
//     the left of the centre and downstream to the right);
//   - Batch D owns the data (the subgraph of nodes + edges).
//
// Key behaviours:
//   - `direction` controls how far the subgraph reaches; `both` = up + down.
//   - hovering a node dims everything except its incident path;
//   - an `isBoundary` node shows a "+" to drill further out: a fresh request is
//     made with that node as the new centre (depth 1) and the result is MERGED
//     into the current graph (deduped) before re-laying-out;
//   - clicking a non-centre node only fires `onNavigateToNode` — where the click
//     lands is the caller's decision (model page vs chart page vs explorer), so
//     this component never hardcodes a route.
//   - layout direction is a UI toggle (LR ↔ TB) so the viewer can re-pose the
//     graph without re-fetching; the dagre layout re-runs in-place.

import '@xyflow/react/dist/style.css';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Background,
  BackgroundVariant,
  Controls,
  ControlButton,
  MarkerType,
  ReactFlow,
  ReactFlowProvider,
  useEdgesState,
  useNodesState,
  useReactFlow,
  type Edge,
  type NodeMouseHandler
} from '@xyflow/react';
import dagre from '@dagrejs/dagre';
import { useTheme } from 'next-themes';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

import { fetchLineage, parseLineageNodeId } from '../api/service';
import type { LineageDirection, LineageEdge, LineageNode, LineageResourceType } from '../types';
import { lineageNodeTypes, RESOURCE_CONFIG, type ResourceFlowNode } from './resource-node';
import { userFacingError } from '@/lib/user-error';

const NODE_W = 220;
const NODE_H = 88;

type LayoutDirection = 'LR' | 'TB';

const LAYOUT_CONFIG: Record<
  LayoutDirection,
  { rankdir: 'LR' | 'TB'; nodesep: number; ranksep: number }
> = {
  LR: { rankdir: 'LR', nodesep: 36, ranksep: 110 },
  TB: { rankdir: 'TB', nodesep: 40, ranksep: 80 }
};

export interface LineageGraphProps {
  /** Centre node, `${resourceType}:${resourceId}` (e.g. `model:abc`,
   * `table:analytics.orders`). */
  centerNodeId: string;
  /** Hops to load on first render. Explorer's lightweight tab passes 1. */
  initialDepth?: number;
  /** Reach of the initial subgraph. Explorer passes `downstream`. */
  direction?: LineageDirection;
  /** Called when the viewer clicks a non-centre node. The component never
   * decides the destination — the caller resolves the route. */
  onNavigateToNode?: (nodeId: string) => void;
}

export function LineageGraph({
  centerNodeId,
  initialDepth = 2,
  direction = 'both',
  onNavigateToNode
}: LineageGraphProps) {
  // The *effective* centre moves as the viewer drills into a boundary node.
  const [view, setView] = useState<{ center: string; depth: number }>({
    center: centerNodeId,
    depth: initialDepth
  });

  // Re-centre if the caller swaps the centre node (e.g. navigating between models).
  useEffect(() => {
    setView({ center: centerNodeId, depth: initialDepth });
  }, [centerNodeId, initialDepth]);

  const [graph, setGraph] = useState<{ nodes: LineageNode[]; edges: LineageEdge[] }>({
    nodes: [],
    edges: []
  });

  const { type: resourceType, resourceId } = parseLineageNodeId(view.center);
  const query = useQuery({
    queryKey: ['lineage', view.center, direction, view.depth],
    queryFn: () => fetchLineage({ resourceType, resourceId, direction, depth: view.depth })
  });

  // Merge each response into the accumulated graph. Latest flags win, so a node
  // that was a boundary in an earlier (depth-limited) view is correctly
  // downgraded once it becomes interior after a drill-down.
  useEffect(() => {
    if (!query.data) return;
    setGraph((prev) => {
      const nodeMap = new Map(prev.nodes.map((n) => [n.id, n]));
      for (const n of query.data.nodes) nodeMap.set(n.id, n);
      const edgeMap = new Map(prev.edges.map((e) => [e.id, e]));
      for (const e of query.data.edges) edgeMap.set(e.id, e);
      return { nodes: [...nodeMap.values()], edges: [...edgeMap.values()] };
    });
  }, [query.data]);

  const handleExpand = useCallback((nodeId: string) => {
    setView({ center: nodeId, depth: 1 });
  }, []);

  return (
    // Edge-to-edge canvas: the React Flow surface should fill the entire
    // tab area below the breadcrumb + tabs row with no margin / border /
    // rounded corners -- the legend, stats panel, controls, and copy
    // button all sit as overlays on top of the canvas (the canvas IS
    // the background). `size-full` lets the parent's `min-h-0 flex-1`
    // chain (data-explorer) or `TabsContent` (model detail) dictate
    // both dimensions.
    <div className='relative size-full overflow-hidden bg-card'>
      <ReactFlowProvider>
        <LineageFlow
          graph={graph}
          isLoading={query.isLoading && graph.nodes.length === 0}
          error={query.error instanceof Error ? query.error : null}
          onNavigateToNode={onNavigateToNode}
          onExpand={handleExpand}
        />
      </ReactFlowProvider>
    </div>
  );
}

function LineageFlow({
  graph,
  isLoading,
  error,
  onNavigateToNode,
  onExpand
}: {
  graph: { nodes: LineageNode[]; edges: LineageEdge[] };
  isLoading: boolean;
  error: Error | null;
  onNavigateToNode?: (nodeId: string) => void;
  onExpand: (nodeId: string) => void;
}) {
  const { t } = useTranslation();
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme === 'dark';
  const [hovered, setHovered] = useState<string | null>(null);
  const [layout, setLayout] = useState<LayoutDirection>('LR');
  const [nodes, setNodes, onNodesChange] = useNodesState<ResourceFlowNode>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
  const { fitView } = useReactFlow();

  // Hop distance from the centre node, computed once per graph change. Used to
  // feed the #N badge on each ResourceNode (chouse-ui's "step" affordance).
  // Returns undefined for unreachable nodes, which renders no badge.
  const hops = useMemo(() => computeHops(graph), [graph]);

  // Aggregate stats for the top-right HUD: total, upstream/downstream split,
  // max hop. Re-derives cheaply on every graph change.
  const stats = useMemo(() => {
    let upstream = 0;
    let downstream = 0;
    let maxHop = 0;
    for (const n of graph.nodes) {
      if (n.isCenter) continue;
      const h = hops.get(n.id);
      if (h === undefined) continue;
      if (h > maxHop) maxHop = h;
      // Heuristic: if the node has any incoming edge from a node with smaller
      // hop, treat it as downstream; if it has any outgoing edge to a node
      // with smaller hop, it's upstream. Edges between same-hop siblings are
      // ignored — they don't tell us anything about direction relative to
      // the centre.
      const incomingFromCloser = graph.edges.some(
        (e) => e.to === n.id && (hops.get(e.from) ?? Infinity) < h
      );
      const outgoingToCloser = graph.edges.some(
        (e) => e.from === n.id && (hops.get(e.to) ?? Infinity) < h
      );
      if (incomingFromCloser) downstream += 1;
      else if (outgoingToCloser) upstream += 1;
    }
    return { total: graph.nodes.length, upstream, downstream, maxHop };
  }, [graph, hops]);

  // Layout whenever the graph structure changes (initial load or drill-down)
  // OR the viewer toggles LR/TB. Positions from dagre; existing positions are
  // preserved so a manually dragged node does not snap back when a neighbour
  // is merged in.
  useEffect(() => {
    const positions = computeLayout(graph.nodes, graph.edges, layout);
    setNodes((prev) =>
      graph.nodes.map((n) => {
        const existing = prev.find((p) => p.id === n.id);
        const position = existing?.position ?? positions.get(n.id) ?? { x: 0, y: 0 };
        return {
          id: n.id,
          type: n.type,
          position,
          // Pin the node's box dimensions so React Flow can compute fitView
          // bounds on first paint — the custom `ResourceNode` paints 220x88
          // via Tailwind classes, not on the node object, which previously
          // left React Flow guessing and produced the "crammed in a corner"
          // bug. Measurement later refines the value but the initial fit
          // uses this as the floor.
          width: NODE_W,
          height: NODE_H,
          data: {
            resourceType: n.type,
            label: n.label,
            source: n.source,
            hop: hops.get(n.id),
            secondary: n.secondary,
            metrics: n.metrics,
            isCenter: n.isCenter,
            isBoundary: n.isBoundary,
            onExpand
          }
        } as ResourceFlowNode;
      })
    );
    setEdges((prev) => {
      const map = new Map(prev.map((e) => [e.id, e]));
      for (const e of graph.edges) {
        const sourceType = (graph.nodes.find((n) => n.id === e.from)?.type ??
          'table') as LineageResourceType;
        const config = RESOURCE_CONFIG[sourceType];
        const stroke =
          (isDark ? config?.colorDark : config?.color) ?? (isDark ? '#cbd5e1' : '#94a3b8');
        map.set(e.id, {
          id: e.id,
          source: e.from,
          target: e.to,
          type: 'smoothstep',
          animated: true,
          markerEnd: { type: MarkerType.ArrowClosed, color: stroke },
          style: { stroke, strokeWidth: 2 }
        });
      }
      return [...map.values()];
    });
  }, [graph, layout, hops, isDark, setNodes, setEdges, onExpand]);

  // Fit after layout or drill-down. Guards on graph.nodes.length (not the
  // React Flow `nodes` state) to avoid the stale-closure trap: the layout
  // effect and this effect both run in the same render cycle when graph
  // changes, so `nodes` still holds the previous render's array here.
  useEffect(() => {
    if (graph.nodes.length === 0) return;
    const t1 = setTimeout(() => fitView({ padding: 0.15, duration: 300 }), 50);
    const t2 = setTimeout(() => fitView({ padding: 0.15, duration: 0 }), 350);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [graph.nodes.length, layout]);

  // Dim everything except the hovered node's incident path. Runs on hover only
  // (independent of layout) so panning around does not re-fit the viewport.
  useEffect(() => {
    const active = computeActive(hovered, graph.edges);
    setNodes((prev) =>
      prev.map((n) => ({
        ...n,
        className: active && !active.has(n.id) ? 'lineage-dimmed' : undefined
      }))
    );
    setEdges((prev) =>
      prev.map((e) => ({
        ...e,
        className:
          active && !(active.has(e.source) && active.has(e.target))
            ? 'lineage-edge-dimmed'
            : undefined
      }))
    );
  }, [hovered, graph.edges, setNodes, setEdges]);

  const handleNodeClick: NodeMouseHandler = useCallback(
    (_event, node) => {
      const data = node.data as ResourceFlowNode['data'];
      if (data.isCenter) return;
      onNavigateToNode?.(node.id);
    },
    [onNavigateToNode]
  );

  return (
    <>
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={lineageNodeTypes}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onNodeClick={handleNodeClick}
        onNodeMouseEnter={(_e, node) => setHovered(node.id)}
        onNodeMouseLeave={() => setHovered(null)}
        // The smallest text in a node is the 9px type label (see
        // resource-node.tsx) and the metric chips. The main label is
        // 13px. A `minZoom` of 0.5 keeps the main label at ~6.5px
        // (the lower bound of "just visible to the naked eye") and
        // the smallest text at ~4.5px. Going below 0.5 produced a
        // smeared blob the user couldn't read and is what motivated
        // the floor.
        minZoom={0.5}
        maxZoom={2}
        nodesConnectable={false}
        proOptions={{ hideAttribution: true }}
        className='lineage-flow'
      >
        <Background variant={BackgroundVariant.Dots} gap={18} size={1} className='!bg-muted/30' />
        <Controls
          className='lineage-controls'
          showInteractive={false}
          onFitView={() => fitView({ padding: 0.2, duration: 300 })}
        >
          <ControlButton
            onClick={() => setLayout('LR')}
            title={t('lineage.horizontalLayout')}
            className={cn(layout === 'LR' && 'lineage-control-active')}
          >
            <svg
              xmlns='http://www.w3.org/2000/svg'
              width='14'
              height='14'
              viewBox='0 0 24 24'
              fill='none'
              stroke='currentColor'
              strokeWidth='2'
              strokeLinecap='round'
              strokeLinejoin='round'
              aria-hidden
            >
              <path d='M5 12h14' />
              <path d='m12 5 7 7-7 7' />
            </svg>
          </ControlButton>
          <ControlButton
            onClick={() => setLayout('TB')}
            title={t('lineage.verticalLayout')}
            className={cn(layout === 'TB' && 'lineage-control-active')}
          >
            <svg
              xmlns='http://www.w3.org/2000/svg'
              width='14'
              height='14'
              viewBox='0 0 24 24'
              fill='none'
              stroke='currentColor'
              strokeWidth='2'
              strokeLinecap='round'
              strokeLinejoin='round'
              aria-hidden
            >
              <path d='M12 5v14' />
              <path d='m19 12-7 7-7-7' />
            </svg>
          </ControlButton>
        </Controls>
        {/* MiniMap was retired: the top-right corner is now occupied by
            the Graph stats panel (see <Hud /> below), and a thumbnail
            next to a numeric HUD reads as redundant -- the user already
            has the total / up / down / depth counts. The bottom-left
            Controls (zoom +/- / fit / LR / TB) now has the full width
            of that corner to itself. */}
      </ReactFlow>

      <Hud stats={stats} graph={graph} />

      {isLoading && (
        <div className='bg-card/70 pointer-events-none absolute inset-0 flex items-center justify-center'>
          <Icons.spinner className='text-muted-foreground size-5 animate-spin' />
        </div>
      )}
      {error && (
        <div className='absolute inset-x-4 top-4 flex items-center gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive'>
          <Icons.alertCircle className='size-4 shrink-0' />
          {userFacingError(error)}
        </div>
      )}
      {!isLoading && !error && graph.nodes.length === 0 && (
        <div className='pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-1.5 text-center'>
          <Icons.share className='text-muted-foreground/60 size-8' />
          <p className='text-muted-foreground text-sm font-medium'>{t('lineage.noData')}</p>
          <p className='text-muted-foreground/70 max-w-[280px] text-xs'>
            {t('lineage.noDataHint')}
          </p>
        </div>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// HUD — top-left legend + top-right stats + bottom-right copy button.
// Three light floating panels themed via .lineage-panel in styles.css. Sits
// outside <ReactFlow> so it's not affected by zoom/pan.
// ---------------------------------------------------------------------------

function Hud({
  stats,
  graph
}: {
  stats: { total: number; upstream: number; downstream: number; maxHop: number };
  graph: { nodes: LineageNode[]; edges: LineageEdge[] };
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);

  const handleCopy = useCallback(async () => {
    const payload = JSON.stringify({ nodes: graph.nodes, edges: graph.edges }, null, 2);
    try {
      await navigator.clipboard.writeText(payload);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard API can fail in non-secure contexts; fall back silently so
      // the user still gets the visual feedback (no toast for now).
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  }, [graph]);

  return (
    <>
      {/* Legend sits at top-left, the only thing in that corner — small
          enough (~52px tall) to leave room for upstream-side nodes. */}
      <div className='pointer-events-none absolute left-3 top-3 z-10'>
        <Legend />
      </div>

      {/* StatsPanel moved to top-right after the MiniMap was removed from
          the lineage view. The old bottom-left slot was eating into the
          Controls toolbar (zoom +/- / fit / LR / TB buttons sit at the
          default bottom-left of ReactFlow and need the room). With the
          minimap gone, top-right is empty and the stats HUD becomes
          the only thing up there. */}
      <div className='pointer-events-none absolute top-3 right-3 z-10'>
        <StatsPanel stats={stats} />
      </div>

      <div className='absolute bottom-3 right-3 z-10'>
        <Button
          type='button'
          variant='outline'
          size='sm'
          onClick={handleCopy}
          className='lineage-panel h-7 rounded-md border-border bg-card px-2 font-mono text-xs uppercase tracking-[0.14em] text-muted-foreground hover:bg-muted'
        >
          {copied ? (
            <>
              <Icons.check className='mr-1 size-3 text-emerald-500 dark:text-emerald-400' />
              {t('lineage.copied')}
            </>
          ) : (
            <>
              <Icons.copy className='mr-1 size-3' />
              {t('lineage.copyJson')}
            </>
          )}
        </Button>
      </div>
    </>
  );
}

function StatsPanel({
  stats
}: {
  stats: { total: number; upstream: number; downstream: number; maxHop: number };
}) {
  const { t } = useTranslation();
  return (
    <div className='lineage-panel pointer-events-auto px-3 py-2'>
      <div className='mb-1 font-mono text-dense uppercase tracking-[0.14em] text-muted-foreground'>
        {t('lineage.graph')}
      </div>
      <div className='flex items-center gap-4'>
        <Stat label={t('lineage.statTotal')} value={stats.total} />
        <Stat label={t('lineage.statUp')} value={stats.upstream} tone='emerald' />
        <Stat label={t('lineage.statDown')} value={stats.downstream} tone='sky' />
        <Stat label={t('lineage.statDepth')} value={stats.maxHop} />
      </div>
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: number; tone?: 'emerald' | 'sky' }) {
  const valueClass =
    tone === 'emerald'
      ? 'text-emerald-600 dark:text-emerald-400'
      : tone === 'sky'
        ? 'text-sky-600 dark:text-sky-400'
        : 'text-foreground';
  return (
    <div className='text-center'>
      <div className={cn('font-mono text-base font-semibold tabular-nums', valueClass)}>
        {value}
      </div>
      <div className='mt-0.5 font-mono text-dense uppercase tracking-[0.14em] text-muted-foreground'>
        {label}
      </div>
    </div>
  );
}

function Legend() {
  const { t } = useTranslation();
  const { resolvedTheme } = useTheme();
  const entries: LineageResourceType[] = ['table', 'model', 'metric', 'chart', 'dashboard'];
  return (
    <div className='lineage-panel max-w-[260px] px-2.5 py-2'>
      <div className='mb-1.5 font-mono text-dense uppercase tracking-[0.14em] text-muted-foreground'>
        {t('lineage.resourceTypes')}
      </div>
      <div className='flex flex-wrap gap-x-2.5 gap-y-1'>
        {entries.map((t) => {
          const config = RESOURCE_CONFIG[t];
          return (
            <div key={t} className='flex items-center gap-1.5'>
              <span
                className='inline-block size-2.5 rounded-sm'
                style={{
                  backgroundColor: resolvedTheme === 'dark' ? config.colorDark : config.color
                }}
                aria-hidden
              />
              <span className='font-mono text-dense uppercase tracking-[0.12em] text-muted-foreground'>
                {t}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Layout + highlight helpers
// ---------------------------------------------------------------------------

/** Left-to-right dagre layout: upstream to the left of the centre, downstream
 * to the right. Deterministic, so re-running after a merge keeps stable nodes
 * put (only new neighbours get fresh coordinates). */
function computeLayout(
  items: LineageNode[],
  edges: LineageEdge[],
  direction: LayoutDirection
): Map<string, { x: number; y: number }> {
  const cfg = LAYOUT_CONFIG[direction];
  const g = new dagre.graphlib.Graph();
  g.setGraph({
    rankdir: cfg.rankdir,
    nodesep: cfg.nodesep,
    ranksep: cfg.ranksep,
    marginx: 16,
    marginy: 16
  });
  g.setDefaultEdgeLabel(() => ({}));
  for (const n of items) g.setNode(n.id, { width: NODE_W, height: NODE_H });
  for (const e of edges) g.setEdge(e.from, e.to);
  dagre.layout(g);

  const positions = new Map<string, { x: number; y: number }>();
  for (const n of items) {
    const d = g.node(n.id) as { x: number; y: number } | undefined;
    if (d) positions.set(n.id, { x: d.x - NODE_W / 2, y: d.y - NODE_H / 2 });
  }
  return positions;
}

/** Hop distance from the centre node, via BFS along the undirected adjacency.
 * The lineage payload points upstream -> downstream, but in practice the graph
 * is a DAG with the centre reachable from both sides, so we walk both
 * directions to colour every node. Unreachable nodes are absent from the map
 * (and therefore get no #N badge). */
function computeHops(graph: { nodes: LineageNode[]; edges: LineageEdge[] }): Map<string, number> {
  const center = graph.nodes.find((n) => n.isCenter);
  if (!center) return new Map();
  const hops = new Map<string, number>([[center.id, 0]]);
  // Build undirected adjacency — lineage edges point one way but a centre
  // node's "upstream" can be reached only by walking *backwards* on those
  // edges from the centre.
  const adj = new Map<string, Set<string>>();
  const link = (a: string, b: string) => {
    let set = adj.get(a);
    if (!set) {
      set = new Set();
      adj.set(a, set);
    }
    set.add(b);
  };
  for (const e of graph.edges) {
    link(e.from, e.to);
    link(e.to, e.from);
  }
  const queue: string[] = [center.id];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const h = hops.get(current) ?? 0;
    for (const next of adj.get(current) ?? []) {
      if (!hops.has(next)) {
        hops.set(next, h + 1);
        queue.push(next);
      }
    }
  }
  return hops;
}

/** The hovered node plus its direct neighbours; null when nothing is hovered
 * (meaning: don't dim anything). */
function computeActive(hovered: string | null, edges: LineageEdge[]): Set<string> | null {
  if (!hovered) return null;
  const adjacency = new Map<string, Set<string>>();
  const link = (a: string, b: string) => {
    let set = adjacency.get(a);
    if (!set) {
      set = new Set();
      adjacency.set(a, set);
    }
    set.add(b);
  };
  for (const e of edges) {
    link(e.from, e.to);
    link(e.to, e.from);
  }
  const active = new Set<string>([hovered]);
  for (const neighbour of adjacency.get(hovered) ?? []) active.add(neighbour);
  return active;
}
