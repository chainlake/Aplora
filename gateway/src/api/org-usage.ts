import { json } from '../lib/http';
import { requireMfaComplianceForActiveOrg } from '../auth/mfa-enforcement';
import { billingOrgId, getBillingWindow } from './org-billing';
import type { Env, Identity } from '../types';

/**
 * `GET /api/org/usage` — org-level rollup of AI usage for the Org Home
 * "Usage" page. Returns:
 *   - queries run in the org
 *   - AI Agent sessions started/updated
 *   - LLM token consumption (input / output / total) from
 *     `agent_model_invocations`
 *
 * Time window
 * -----------
 * Aligned with billing: per-org cycle anchored on the org's creation day
 * (see getBillingWindow in api/org-billing.ts), falling back to the
 * natural calendar month when the org row has no usable created_at.
 * `source` tells the frontend which one applied (`org-cycle` vs
 * `natural-month`). `clerk-subscription` is kept as a legacy enum value.
 * We deliberately do NOT compute USD cost — `agent_model_invocations`
 * .cost_usd is never written today (see Org Home v2 task notes).
 *
 * Scoping
 * -------
 * All counts are org-scoped (`org_id = ?` + time window). The project
 * layer is gone (workspace flattening): there are no
 * `accessible_project_ids` anymore.
 */
interface OrgUsageResponse {
  scope: {
    org_id: string;
  };
  window: {
    start_iso: string;
    end_iso: string;
    source: 'natural-month' | 'org-cycle' | 'clerk-subscription';
  };
  usage: {
    queries_run: number;
    agent_sessions: number;
    invocations: number;
    input_tokens: number;
    output_tokens: number;
    total_tokens: number;
  };
}

export async function handleOrgUsage(env: Env, ctx: Identity, request: Request): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  const orgId = ctx.organizationId ?? ctx.orgId;
  const dataOrgId = billingOrgId(ctx);

  // Billing-aligned window: per-org cycle anchored on the creation day,
  // falling back to the natural month (see getBillingWindow). Usage sums
  // run through now; the cycle end is display-only.
  const now = new Date();
  const period = await getBillingWindow(env, orgId, now);
  const startISO = period.start_iso;
  const endISO = now.toISOString();

  // Workspace flattening: org-level stats, no project gate. (Previously
  // this early-returned zeros when the org had no projects; with no
  // project layer every org is countable, so the queries below simply
  // return 0 when there is no activity.)
  const [queriesResult, sessionsResult, tokensResult] = await Promise.all([
    env.DB.prepare(
      `SELECT COUNT(*) AS count FROM queries WHERE org_id = ? AND created_at >= ? AND created_at <= ?`
    )
      .bind(dataOrgId, startISO, endISO)
      .first<{ count: number }>(),

    env.DB.prepare(
      `SELECT COUNT(*) AS count FROM agent_threads WHERE org_id = ? AND updated_at >= ? AND updated_at <= ?`
    )
      .bind(dataOrgId, startISO, endISO)
      .first<{ count: number }>(),

    // Same shape as `handleAgentSessionUsage` (agent.ts:177) but filtered
    // at the org + time-window level rather than per-session. We
    // intentionally do not include `cost_usd` — see the header.
    env.DB.prepare(
      `SELECT COUNT(*) AS invocationCount, COALESCE(SUM(input_tokens), 0) AS inputTokens, COALESCE(SUM(output_tokens), 0) AS outputTokens, COALESCE(SUM(total_tokens), 0) AS totalTokens FROM agent_model_invocations WHERE org_id = ? AND created_at >= ? AND created_at <= ?`
    )
      .bind(dataOrgId, startISO, endISO)
      .first<{
        invocationCount: number;
        inputTokens: number;
        outputTokens: number;
        totalTokens: number;
      }>()
  ]);

  return json({
    success: true,
    data: {
      scope: { org_id: orgId },
      window: { start_iso: startISO, end_iso: period.end_iso, source: period.source },
      usage: {
        queries_run: queriesResult?.count ?? 0,
        agent_sessions: sessionsResult?.count ?? 0,
        invocations: tokensResult?.invocationCount ?? 0,
        input_tokens: tokensResult?.inputTokens ?? 0,
        output_tokens: tokensResult?.outputTokens ?? 0,
        total_tokens: tokensResult?.totalTokens ?? 0
      }
    } satisfies OrgUsageResponse
  });
}
