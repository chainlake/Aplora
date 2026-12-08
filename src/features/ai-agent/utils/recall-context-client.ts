'use client';

import { gatewayFetch } from '@/lib/gateway-client';

import type { GroundingBundle, RecallRequest } from './recall-context';

/**
 * Try the Gateway recall endpoint. Returns the bundle on success, `null`
 * on any failure (404 today — the endpoint is a Gateway follow-up, see
 * `plans/016-agent-recall-design.md` handoff spec). Never throws: grounding
 * is advisory, not load-bearing. Not covered by `node:test` (imports the
 * `@/` client); exercised through mocked e2e.
 */
export async function fetchRecallContext(request: RecallRequest): Promise<GroundingBundle | null> {
  try {
    const response = await gatewayFetch('/api/context/recall', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request)
    });
    if (!response.ok) return null;
    const payload = (await response.json()) as
      | { success: true; data: Omit<GroundingBundle, 'v' | 'source'> }
      | { success: false };
    if (!payload || payload.success !== true) return null;
    return { v: 1, source: 'gateway', ...payload.data };
  } catch {
    return null;
  }
}
