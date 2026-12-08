import { gatewayFetch } from '@/lib/gateway-client';

import type { LineageDirection, LineageResourceType, LineageResponse } from '../types';

type ApiResponse =
  | { success: true; data: LineageResponse }
  | { success: false; error?: { message?: string } };

/** Minimal envelope/error helper, mirroring the `request` helper in the models
 * and dashboards services so the failure shape stays consistent across the
 * console. */
async function request<T>(path: string, fallbackMessage = 'Lineage request failed.'): Promise<T> {
  const response = await gatewayFetch(path);
  const payload = (await response.json()) as ApiResponse;
  if (!response.ok || !payload.success) {
    throw new Error(!payload.success ? payload.error?.message || fallbackMessage : fallbackMessage);
  }
  return payload.data as T;
}

export interface FetchLineageParams {
  resourceType: LineageResourceType;
  resourceId: string;
  direction: LineageDirection;
  /** Hop count, clamped to 1..5 by the gateway. */
  depth: number;
}

/**
 * `GET /api/lineage` — the subgraph centred on one resource. Layout is NOT
 * computed here (that is the frontend's dagre job); this returns a pure
 * node + edge list that answers "what is connected to what".
 *
 * The `resourceId` is passed verbatim: for `table` nodes it is a table-reference
 * string (`db.table`), for every other type it is the primary key. The gateway
 * normalises the table reference, so we forward it as-is.
 */
export function fetchLineage({
  resourceType,
  resourceId,
  direction,
  depth
}: FetchLineageParams): Promise<LineageResponse> {
  const params = new URLSearchParams({
    resourceType,
    resourceId,
    direction,
    depth: String(Math.min(5, Math.max(1, Math.round(depth))))
  });
  return request<LineageResponse>(`/api/lineage?${params.toString()}`);
}

/** Split a `${type}:${resourceId}` node id into its parts (the reverse of the
 * gateway's `nodeId()`). Safe against resource ids that themselves contain a
 * colon (e.g. a `db.table` reference does not, but we guard anyway). */
export function parseLineageNodeId(nodeId: string): {
  type: LineageResourceType;
  resourceId: string;
} {
  const colon = nodeId.indexOf(':');
  if (colon === -1) return { type: 'model', resourceId: nodeId };
  const type = nodeId.slice(0, colon) as LineageResourceType;
  return { type, resourceId: nodeId.slice(colon + 1) };
}
