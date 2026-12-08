import { gatewayFetch, gatewayApiPath } from '@/lib/gateway-client';
import type { ConnectorType, DataConnection, TestResult, PopularConnectorType } from './types';

interface GatewayEnvelope<T> {
  success: boolean;
  data: T;
  error?: { message?: string };
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await gatewayFetch(gatewayApiPath(url, url), {
    ...init,
    headers: { 'Content-Type': 'application/json', ...init?.headers }
  });
  const payload = (await response.json()) as GatewayEnvelope<T>;
  if (!response.ok || !payload.success)
    throw new Error(payload.error?.message || `API error ${response.status}`);
  return payload.data;
}

export function getConnectorTypes(): Promise<ConnectorType[]> {
  return request('/api/connectors/types');
}

/**
 * Popular connector types for the Add Data Source dialog, ranked by the
 * gateway: platform connection usage first, then the global popularity
 * ranking (public API or built-in snapshot), then alphabetical padding.
 */
export function getPopularConnectorTypes(): Promise<PopularConnectorType[]> {
  return request('/api/connectors/popular');
}

export function testConnection(
  type: string,
  parameters: Record<string, unknown>
): Promise<TestResult> {
  return request('/api/connectors/test', {
    method: 'POST',
    body: JSON.stringify({ type, parameters })
  });
}

export function saveConnection(input: {
  name: string;
  db_type: string;
  config: Record<string, unknown>;
}): Promise<DataConnection> {
  return request('/api/data-connections', {
    method: 'POST',
    body: JSON.stringify(input)
  });
}

/**
 * Update an existing data connection (Org Admin only on the gateway).
 * Sends a partial payload — only the fields the caller wants changed.
 * `db_type` is intentionally omitted here because the gateway does not
 * allow retyping a live connection (see the data-sources-dialog edit form,
 * which keeps `db_type` read-only for the same reason).
 */
export function updateConnection(
  connectionId: string,
  input: {
    name?: string;
    db_type?: string;
    config?: Record<string, unknown>;
  }
): Promise<DataConnection> {
  return request(`/api/data-connections/${encodeURIComponent(connectionId)}`, {
    method: 'PATCH',
    body: JSON.stringify(input)
  });
}

export async function listConnections(): Promise<DataConnection[]> {
  const connections = await request<DataConnection[]>('/api/data-connections');
  // Plan 011: the synthetic "My Uploads" connection (db_type 'uploads',
  // served from agent_uploads, no DB row) is Explorer-only — it has no
  // host/credentials to edit and DELETE would 404. Every consumer of this
  // management-list helper (sidebar, model form, data-sources dialog)
  // excludes it; the Explorer sidebar reads getExplorerConnections instead
  // and keeps it.
  return (connections ?? []).filter((c) => c.db_type !== 'uploads');
}

export function deleteConnection(connectionId: string): Promise<void> {
  return request(`/api/data-connections/${encodeURIComponent(connectionId)}`, { method: 'DELETE' });
}

/**
 * Direct scope change (used by Org Admin / Platform Admin to move an
 * org-level connection between personal / org / platform scopes).
 * `project` is no longer a valid target (retired in the Batch 3–5
 * permission-model rework).
 */
export function changeConnectionScope(
  connectionId: string,
  targetScope: 'personal' | 'org' | 'platform',
  note?: string
): Promise<{ id: string; scope: string }> {
  return request(`/api/data-connections/${encodeURIComponent(connectionId)}/scope`, {
    method: 'POST',
    body: JSON.stringify({ targetScope, note })
  });
}

/**
 * Replace (or partially patch) the shared_with_users array on a data
 * source. Pass `null` to leave it unchanged.
 */
export function updateSharedWith(
  connectionId: string,
  sharedWith: { sharedWithUsers?: string[] | null }
): Promise<{ id: string; sharedWithUsers: string[] }> {
  return request(
    `/api/permissions/resources/data_source/${encodeURIComponent(connectionId)}/shared-with`,
    {
      method: 'PATCH',
      body: JSON.stringify(sharedWith)
    }
  );
}
