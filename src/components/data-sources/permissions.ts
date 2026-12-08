import { gatewayFetch, gatewayApiPath } from '@/lib/gateway-client';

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
  if (!response.ok || !payload.success) {
    throw new Error(payload.error?.message || `API error ${response.status}`);
  }
  return payload.data;
}

export interface ScopePromotionRequest {
  id: string;
  resourceType: string;
  resourceId: string;
  orgId: string;
  requestedBy: string;
  requestedScope: 'org' | 'platform';
  currentScope: 'personal' | 'org' | 'platform';
  reason: string | null;
  status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  reviewedBy: string | null;
  reviewedAt: string | null;
  reviewNote: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Create a scope promotion request. Used by non-admin creators who want to
 * share a project-level resource with the rest of the org (Batch 2 / Part 1).
 */
export function createPromotionRequest(input: {
  resourceType: string;
  resourceId: string;
  requestedScope: 'org' | 'platform';
  reason?: string;
}): Promise<ScopePromotionRequest> {
  return request('/api/permissions/promotion-requests', {
    method: 'POST',
    body: JSON.stringify(input)
  });
}
