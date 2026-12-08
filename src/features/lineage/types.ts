// Lineage graph domain types — mirror the Batch D `GET /api/lineage` response.
//
// The console never imports the gateway package directly (separate repo), so
// these shapes are re-declared here to match the contract in
// chainlake-gateway/src/api/lineage.ts. Keep the field names in lock-step with
// that file; the gateway is the source of truth for what travels over the wire.

export type LineageResourceType = 'table' | 'model' | 'metric' | 'chart' | 'dashboard';

export type LineageDirection = 'upstream' | 'downstream' | 'both';

/** Provenance, mirroring ModelSource / MetricSource. Only model + metric nodes carry it. */
export type LineageNodeSource = 'ai_agent' | 'manual';

export interface LineageNode {
  /** `${type}:${resourceId}` — the frontend's React Flow node id / graph key. */
  id: string;
  type: LineageResourceType;
  label: string;
  source?: LineageNodeSource;
  isCenter: boolean;
  isBoundary: boolean;
  /** Optional secondary line shown under the label (e.g. db.schema, project,
   * source). Forwarded to the node; if the gateway ever ships it, it'll show
   * up automatically. */
  secondary?: string;
  /** Optional metric chips for the node footer (e.g. row count, size).
   * Each entry: `{ label: string; value: string }`. Rendered as small tags. */
  metrics?: { label: string; value: string }[];
}

export interface LineageEdge {
  /** `${from}->${to}` — always points upstream -> downstream. */
  id: string;
  from: string;
  to: string;
}

export interface LineageResponse {
  nodes: LineageNode[];
  edges: LineageEdge[];
}
