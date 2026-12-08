import { useMutation, useQueryClient, queryOptions } from '@tanstack/react-query';
import { gatewayFetch } from '@/lib/gateway-client';

/**
 * Response shape for `GET /api/orgs/:id/billing` (chainlake-gateway).
 * Usage-based billing MVP: read-only rollups + per-tier quotas + the
 * caller's pending plan-change request, if any. No checkout, no hard
 * enforcement -- see the gateway module for the rationale.
 */
export type BillingPlan = 'free' | 'pro' | 'team';
export type MeterStatus = 'ok' | 'warning' | 'exceeded';

export interface BillingPeriod {
  start_iso: string;
  end_iso: string;
  source: 'natural-month' | 'org-cycle' | 'clerk-subscription';
}

export interface BillingUsage {
  tokens_input: number;
  tokens_output: number;
  tokens_total: number;
  invocations: number;
  /** Distinct AI sessions with token usage in the window (absorbed from the retired usage page). */
  agent_sessions: number;
  queries_run: number;
  rows_scanned: number;
  storage_bytes: number;
  seats: number;
}

export interface BillingQuotas {
  monthlyTokens: number;
  monthlyQueries: number;
  storageBytes: number;
  /** -1 means unlimited. */
  seats: number;
}

export interface BillingUpgradeRequest {
  target_plan: BillingPlan;
  status: 'pending';
  created_at: string;
}

export interface BillingData {
  plan: BillingPlan;
  period: BillingPeriod;
  usage: BillingUsage;
  quotas: BillingQuotas;
  status: {
    tokens: MeterStatus;
    queries: MeterStatus;
    storage: MeterStatus;
    seats: MeterStatus;
  };
  upgradeRequest: BillingUpgradeRequest | null;
}

export function billingQueryOptions(orgId: string | null) {
  return queryOptions<BillingData>({
    queryKey: ['org', orgId, 'billing'],
    queryFn: async () => {
      const response = await gatewayFetch(`/api/orgs/${encodeURIComponent(orgId ?? '')}/billing`);
      if (!response.ok) throw new Error('Failed to load billing');
      const json = (await response.json()) as { success: boolean; data: BillingData };
      if (!json.success) throw new Error('Failed to load billing');
      return json.data;
    },
    enabled: Boolean(orgId),
    staleTime: 60_000,
    retry: 1
  });
}

export function useRequestPlanChange(orgId: string | null) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (targetPlan: BillingPlan): Promise<void> => {
      const response = await gatewayFetch(
        `/api/orgs/${encodeURIComponent(orgId ?? '')}/plan-requests`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ target_plan: targetPlan })
        }
      );
      const json = (await response.json().catch(() => null)) as {
        success?: boolean;
        error?: { message?: string };
      } | null;
      if (!response.ok || !json?.success) {
        throw new Error(json?.error?.message || 'Failed to send the request');
      }
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['org', orgId, 'billing'] });
    }
  });
}
