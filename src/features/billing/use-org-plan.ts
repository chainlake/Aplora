import { useQuery } from '@tanstack/react-query';
import { getOrgPlan } from '@/features/organizations/org-admin-service';

/**
 * Chainlake has no real billing/plan system yet (per Mike: the first
 * real billing pass will only accept Web3 payment, and is a separate,
 * later piece of work entirely out of scope here). Until then, an org's
 * plan tier is read from Zitadel org metadata (key: 'chainlake_plan'),
 * which Mike can edit by hand from Zitadel's own console -- see
 * chainlake-gateway's src/api/org-plan.ts for the full rationale.
 *
 * This is exactly the swap this hook's original header comment said
 * would happen: every plan-gated feature (Organization Settings ->
 * Security's force-MFA toggle, so far the only caller) reads the plan
 * through this hook rather than hardcoding a plan literal at the call
 * site, so swapping the hardcoded stub for this real read required
 * changing ONLY this file -- no caller needed to change, because every
 * caller already only depended on the hook's return shape
 * (`{ plan, isLoading }`), never on how the value was obtained.
 */

export type OrgPlan = 'free' | 'pro' | 'team';

export interface UseOrgPlanResult {
  plan: OrgPlan;
  isLoading: boolean;
}

export function useOrgPlan(orgId: string | null): UseOrgPlanResult {
  const query = useQuery({
    queryKey: ['org-plan', orgId],
    queryFn: () => getOrgPlan(orgId as string),
    enabled: Boolean(orgId),
    // Plan changes happen out-of-band (Mike editing Zitadel metadata
    // directly, or -- once real billing exists -- a webhook/manual
    // action elsewhere), never through this app's own UI yet, so this
    // is a low-churn value worth caching a while rather than refetching
    // aggressively. Not worth polling like Notification Center's
    // unread-count -- an org's plan flipping mid-session is a rare,
    // deliberate testing action, not something a user needs to see
    // within seconds of it happening.
    staleTime: 5 * 60 * 1000
  });

  return {
    // Defaults to 'free' while loading or on error -- matches the
    // gateway's own fallback for a missing/unrecognized metadata value,
    // so an org with no plan set yet (every org today) renders exactly
    // the same whether the fallback happened server-side or here.
    plan: query.data?.plan ?? 'free',
    isLoading: query.isLoading
  };
}
