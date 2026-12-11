import { failure, json } from '../lib/http';
import { getIdentityProvider } from '../identity';
import {
  listOrgMemberUserIds,
  readOrgMetadataValue,
  requireOrgAdmin,
  requireOrgMember
} from './org-admin';
import { requireMfaCompliance } from '../auth/mfa-enforcement';
import type { Env, Identity } from '../types';

/**
 * Org billing summary + upgrade requests (usage-based billing MVP).
 *
 * - Plans (`free` | `pro` | `team`) reuse the existing source of truth:
 *   Zitadel org metadata `chainlake_plan`, gateway `organizations.plan`.
 *   No checkout/portal yet -- upgrades are manual (DB edit), and plan
 *   *requests* below only record intent (visible as "pending").
 * - Meters are read-only rollups over existing tables (tokens, queries,
 *   storage, seats) for the natural calendar month (same window
 *   convention as `GET /api/org/usage`).
 * - Quotas: per-plan defaults in PLAN_QUOTAS, overridable per org via
 *   the `org_quotas` table (NULL column = plan default). `-1` seats =
 *   unlimited. There is deliberately NO hard enforcement in this pass --
 *   execution paths are untouched; the summary reports ok/warning/
 *   exceeded per meter so the console can nudge toward an upgrade.
 */

const GB = 1024 * 1024 * 1024;

export const PLAN_QUOTAS = {
  free: { monthlyTokens: 5_000_000, monthlyQueries: 1_000, storageBytes: 1 * GB, seats: 3 },
  pro: { monthlyTokens: 100_000_000, monthlyQueries: 50_000, storageBytes: 50 * GB, seats: 25 },
  team: { monthlyTokens: 1_000_000_000, monthlyQueries: 500_000, storageBytes: 500 * GB, seats: -1 }
} as const;

export type OrgPlan = keyof typeof PLAN_QUOTAS;
export type QuotaMeter = 'tokens' | 'queries' | 'storage' | 'seats';
type MeterStatus = 'ok' | 'warning' | 'exceeded';

const KNOWN_PLANS = ['free', 'pro', 'team'] as const;

function isKnownPlan(value: unknown): value is OrgPlan {
  return typeof value === 'string' && (KNOWN_PLANS as readonly string[]).includes(value);
}

/**
 * Billing period for usage rollups. Anchored on the org's creation day
 * (UTC): the current cycle runs from the most recent anniversary to the
 * same day next month. Falls back to the natural calendar month when the
 * org row (or a valid created_at) is missing -- same window org-usage.ts
 * historically used. Returned end_iso is the cycle END (for display);
 * usage itself is always summed through now.
 */
export function getBillingPeriod(
  orgCreatedAt: string | null | undefined,
  now: Date = new Date()
): { start_iso: string; end_iso: string; source: 'natural-month' | 'org-cycle' } {
  const created = orgCreatedAt ? new Date(orgCreatedAt) : null;
  if (!created || Number.isNaN(created.getTime())) {
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0));
    const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0, 0));
    return { start_iso: start.toISOString(), end_iso: end.toISOString(), source: 'natural-month' };
  }
  const anchorDay = created.getUTCDate();
  const daysInMonth = (year: number, month: number) =>
    new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const anniversary = (year: number, month: number) =>
    new Date(Date.UTC(year, month, Math.min(anchorDay, daysInMonth(year, month)), 0, 0, 0, 0));
  let year = now.getUTCFullYear();
  let month = now.getUTCMonth();
  let start = anniversary(year, month);
  if (start.getTime() > now.getTime()) {
    month -= 1;
    if (month < 0) {
      month = 11;
      year -= 1;
    }
    start = anniversary(year, month);
  }
  const endYear = month === 11 ? year + 1 : year;
  const endMonth = (month + 1) % 12;
  const end = anniversary(endYear, endMonth);
  return { start_iso: start.toISOString(), end_iso: end.toISOString(), source: 'org-cycle' };
}

/**
 * The org that owns metering, quotas, and plans: always the real workspace,
 * never the personal `user:<sub>` namespace that `ctx.orgId` carries for
 * thread/dashboard visibility. Usage recorded anywhere else is invisible to
 * the billing/usage/logs surfaces and unenforceable against the org plan.
 */
export function billingOrgId(ctx: { organizationId?: string | null; orgId: string }): string {
  return ctx.organizationId ?? ctx.orgId;
}

export async function getOrgPlanName(env: Env, orgId: string): Promise<OrgPlan> {
  if (getIdentityProvider(env).kind !== 'zitadel') {
    try {
      const row = await env.DB.prepare('SELECT plan FROM organizations WHERE id = ?')
        .bind(orgId)
        .first<{ plan: string | null }>();
      if (row && isKnownPlan(row.plan)) return row.plan;
    } catch {
      // Table/row missing (older DB): fall through to the default.
    }
    return 'free';
  }
  try {
    const raw = await readOrgMetadataValue(env, orgId, 'chainlake_plan');
    if (isKnownPlan(raw)) return raw;
  } catch {
    // Metadata unreadable: fall through to the default.
  }
  return 'free';
}

function meterStatus(used: number, quota: number): MeterStatus {
  if (quota < 0) return 'ok';
  if (quota === 0) return used > 0 ? 'exceeded' : 'ok';
  const ratio = used / quota;
  if (ratio >= 1) return 'exceeded';
  if (ratio >= 0.8) return 'warning';
  return 'ok';
}

async function countSeats(env: Env, orgId: string): Promise<number> {
  if (getIdentityProvider(env).kind !== 'zitadel') {
    try {
      const members = await getIdentityProvider(env).listWorkspaceMembers(env, orgId);
      return members.length;
    } catch {
      return 0;
    }
  }
  try {
    return (await listOrgMemberUserIds(env, orgId)).length;
  } catch {
    return 0;
  }
}

/**
 * Billing window for usage rollups, anchored on the org's creation day
 * (UTC) when the organizations row carries a valid created_at; otherwise
 * the legacy natural-month fallback. `end_iso` is the cycle END (for
 * display); usage itself is always summed through now.
 */
export async function getBillingWindow(
  env: Env,
  orgId: string,
  now: Date = new Date()
): Promise<{ start_iso: string; end_iso: string; source: 'natural-month' | 'org-cycle' }> {
  try {
    const row = await env.DB.prepare(
      'SELECT created_at AS createdAt FROM organizations WHERE id = ?'
    )
      .bind(orgId)
      .first<{ createdAt: string | null }>();
    if (row?.createdAt) return getBillingPeriod(row.createdAt, now);
  } catch {
    // Missing row/table: fall through to the natural-month window.
  }
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0, 0));
  return { start_iso: start.toISOString(), end_iso: end.toISOString(), source: 'natural-month' };
}

async function getMeterUsage(
  env: Env,
  orgId: string,
  meter: QuotaMeter,
  startISO: string,
  endISO: string
): Promise<number> {
  try {
    switch (meter) {
      case 'tokens': {
        const row = await env.DB.prepare(
          'SELECT COALESCE(SUM(total_tokens), 0) AS total FROM agent_model_invocations WHERE org_id = ? AND created_at >= ? AND created_at <= ?'
        )
          .bind(orgId, startISO, endISO)
          .first<{ total: number }>();
        return row?.total ?? 0;
      }
      case 'queries': {
        const row = await env.DB.prepare(
          'SELECT COUNT(*) AS count FROM queries WHERE org_id = ? AND created_at >= ? AND created_at <= ?'
        )
          .bind(orgId, startISO, endISO)
          .first<{ count: number }>();
        return row?.count ?? 0;
      }
      case 'storage': {
        const [uploads, versions] = await Promise.all([
          env.DB.prepare(
            'SELECT COALESCE(SUM(size_bytes), 0) AS bytes FROM agent_uploads WHERE org_id = ?'
          )
            .bind(orgId)
            .first<{ bytes: number }>()
            .catch(() => null),
          env.DB.prepare(
            "SELECT COALESCE(SUM(size_bytes), 0) AS bytes FROM workspace_dataset_versions WHERE org_id = ? AND status <> 'purged'"
          )
            .bind(orgId)
            .first<{ bytes: number }>()
            .catch(() => null)
        ]);
        return (uploads?.bytes ?? 0) + (versions?.bytes ?? 0);
      }
      case 'seats':
        return countSeats(env, orgId);
    }
  } catch {
    // Metering reads must never break the product path (see checkQuotaExceeded).
    return 0;
  }
}

async function getEffectiveQuotas(
  env: Env,
  orgId: string,
  plan: OrgPlan
): Promise<{ monthlyTokens: number; monthlyQueries: number; storageBytes: number; seats: number }> {
  const defaults = PLAN_QUOTAS[plan];
  try {
    const row = await env.DB.prepare(
      'SELECT monthly_tokens AS monthlyTokens, monthly_queries AS monthlyQueries, storage_bytes AS storageBytes, seats FROM org_quotas WHERE org_id = ?'
    )
      .bind(orgId)
      .first<{
        monthlyTokens: number | null;
        monthlyQueries: number | null;
        storageBytes: number | null;
        seats: number | null;
      }>();
    if (!row) return { ...defaults };
    return {
      monthlyTokens: row.monthlyTokens ?? defaults.monthlyTokens,
      monthlyQueries: row.monthlyQueries ?? defaults.monthlyQueries,
      storageBytes: row.storageBytes ?? defaults.storageBytes,
      seats: row.seats ?? defaults.seats
    };
  } catch {
    return { ...defaults };
  }
}

const QUOTA_FIELD: Record<
  QuotaMeter,
  'monthlyTokens' | 'monthlyQueries' | 'storageBytes' | 'seats'
> = {
  tokens: 'monthlyTokens',
  queries: 'monthlyQueries',
  storage: 'storageBytes',
  seats: 'seats'
};

const QUOTA_MESSAGES: Record<QuotaMeter, string> = {
  tokens: 'This workspace has used its monthly AI token allowance.',
  queries: 'This workspace has used its monthly query allowance.',
  storage: 'This workspace has used its storage allowance.',
  seats: 'This workspace has reached its seat limit.'
};

/**
 * Hard quota gate for execution paths. Returns a 402 response when the
 * meter is already exceeded (plus `amount`, e.g. an upload's byte size),
 * otherwise null. Fail-open: any metering/plan infrastructure error
 * logs and allows the request through -- billing must never take down
 * the product. Callers place this right after their auth/MFA checks.
 */
export async function checkQuotaExceeded(
  env: Env,
  orgId: string,
  meter: QuotaMeter,
  amount = 0
): Promise<Response | null> {
  try {
    const now = new Date();
    const window = await getBillingWindow(env, orgId, now);
    const plan = await getOrgPlanName(env, orgId);
    const quotas = await getEffectiveQuotas(env, orgId, plan);
    // Usage is summed through now (not the cycle end, which is display-only).
    const used = await getMeterUsage(env, orgId, meter, window.start_iso, now.toISOString());
    if (meterStatus(used + amount, quotas[QUOTA_FIELD[meter]]) !== 'exceeded') return null;
    return json(
      {
        success: false,
        error: {
          message: `${QUOTA_MESSAGES[meter]} Upgrade your plan to continue.`,
          code: 'quota_exceeded',
          meter,
          plan
        }
      },
      402
    );
  } catch (error) {
    console.error('Quota check failed open.', { orgId, meter, error });
    return null;
  }
}

export async function handleGetOrgBilling(
  env: Env,
  ctx: Identity,
  request: Request,
  orgId: string
) {
  if (!requireOrgMember(ctx, orgId))
    return failure('You are not a member of this organization.', 403);
  const mfaBlock = await requireMfaCompliance(env, ctx, request, orgId);
  if (mfaBlock) return mfaBlock;

  const now = new Date();
  const window = await getBillingWindow(env, orgId, now);
  // Usage reads use the cycle start; sums run through now (the cycle end
  // is display-only).
  const startISO = window.start_iso;
  const sumISO = now.toISOString();
  const plan = await getOrgPlanName(env, orgId);

  const [
    tokensResult,
    queriesResult,
    uploadsBytes,
    versionsBytes,
    seats,
    quotas,
    pendingRequest,
    sessionsResult
  ] = await Promise.all([
    env.DB.prepare(
      'SELECT COALESCE(SUM(input_tokens), 0) AS inputTokens, COALESCE(SUM(output_tokens), 0) AS outputTokens, COALESCE(SUM(total_tokens), 0) AS totalTokens, COUNT(*) AS invocationCount FROM agent_model_invocations WHERE org_id = ? AND created_at >= ? AND created_at <= ?'
    )
      .bind(orgId, startISO, sumISO)
      .first<{
        inputTokens: number;
        outputTokens: number;
        totalTokens: number;
        invocationCount: number;
      }>(),
    env.DB.prepare(
      'SELECT COUNT(*) AS queryCount, COALESCE(SUM(row_count), 0) AS rowsScanned FROM queries WHERE org_id = ? AND created_at >= ? AND created_at <= ?'
    )
      .bind(orgId, startISO, sumISO)
      .first<{ queryCount: number; rowsScanned: number }>(),
    env.DB.prepare(
      'SELECT COALESCE(SUM(size_bytes), 0) AS bytes FROM agent_uploads WHERE org_id = ?'
    )
      .bind(orgId)
      .first<{ bytes: number }>()
      .catch(() => null),
    env.DB.prepare(
      "SELECT COALESCE(SUM(size_bytes), 0) AS bytes FROM workspace_dataset_versions WHERE org_id = ? AND status <> 'purged'"
    )
      .bind(orgId)
      .first<{ bytes: number }>()
      .catch(() => null),
    countSeats(env, orgId),
    getEffectiveQuotas(env, orgId, plan),
    env.DB.prepare(
      "SELECT target_plan AS targetPlan, status, created_at AS createdAt FROM org_plan_requests WHERE org_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1"
    )
      .bind(orgId)
      .first<{ targetPlan: string; status: string; createdAt: string }>()
      .catch(() => null),
    env.DB.prepare(
      'SELECT COUNT(DISTINCT session_id) AS count FROM agent_model_invocations WHERE org_id = ? AND created_at >= ? AND created_at <= ?'
    )
      .bind(orgId, startISO, sumISO)
      .first<{ count: number }>()
      .catch(() => null)
  ]);

  const totalTokens = tokensResult?.totalTokens ?? 0;
  const queryCount = queriesResult?.queryCount ?? 0;
  const storageBytes = (uploadsBytes?.bytes ?? 0) + (versionsBytes?.bytes ?? 0);

  return json({
    success: true,
    data: {
      plan,
      period: window,
      usage: {
        tokens_input: tokensResult?.inputTokens ?? 0,
        tokens_output: tokensResult?.outputTokens ?? 0,
        tokens_total: totalTokens,
        invocations: tokensResult?.invocationCount ?? 0,
        agent_sessions: sessionsResult?.count ?? 0,
        queries_run: queryCount,
        rows_scanned: queriesResult?.rowsScanned ?? 0,
        storage_bytes: storageBytes,
        seats
      },
      quotas,
      status: {
        tokens: meterStatus(totalTokens, quotas.monthlyTokens),
        queries: meterStatus(queryCount, quotas.monthlyQueries),
        storage: meterStatus(storageBytes, quotas.storageBytes),
        seats: meterStatus(seats, quotas.seats)
      },
      upgradeRequest: pendingRequest
        ? {
            target_plan: pendingRequest.targetPlan,
            status: pendingRequest.status,
            created_at: pendingRequest.createdAt
          }
        : null
    }
  });
}

export async function handleRequestOrgPlanChange(
  env: Env,
  ctx: Identity,
  request: Request,
  orgId: string
) {
  if (!requireOrgAdmin(ctx, orgId))
    return failure('Only workspace admins can request a plan change.', 403);
  const mfaBlock = await requireMfaCompliance(env, ctx, request, orgId);
  if (mfaBlock) return mfaBlock;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return failure('Invalid request body.', 400);
  }
  const targetPlan = (body as { target_plan?: unknown } | null)?.target_plan;
  if (!isKnownPlan(targetPlan)) return failure('target_plan must be one of: free, pro, team.', 400);

  const current = await getOrgPlanName(env, orgId);
  if (targetPlan === current)
    return failure(`This workspace is already on the ${current} plan.`, 400);

  const existing = await env.DB.prepare(
    "SELECT id FROM org_plan_requests WHERE org_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1"
  )
    .bind(orgId)
    .first<{ id: string }>()
    .catch(() => null);
  if (existing) return failure('An upgrade request is already pending review.', 409);

  const id =
    typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const createdAt = new Date().toISOString();
  try {
    await env.DB.prepare(
      "INSERT INTO org_plan_requests (id, org_id, requested_by, target_plan, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?)"
    )
      .bind(id, orgId, ctx.sub, targetPlan, createdAt)
      .run();
  } catch (error) {
    return failure('Could not record the upgrade request. Please try again.', 500);
  }
  return json({
    success: true,
    data: { id, org_id: orgId, target_plan: targetPlan, status: 'pending', created_at: createdAt }
  });
}
