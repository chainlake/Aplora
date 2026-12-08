import { json } from '../lib/http';
import { requireMfaComplianceForActiveOrg } from '../auth/mfa-enforcement';
import type { Env, Identity } from '../types';

/**
 * `GET /api/agent/invocations` — org inference log for the Console Logs
 * page (opencode-style: Time, Status, Model, User, Duration, Tokens, Cost,
 * newest first). Backed by `agent_model_invocations`, which records every
 * model call including failures (status/error_message/duration_ms added in
 * 0039; previously only successes with token counts were persisted, so a
 * provider 400 was indistinguishable from "no call happened").
 *
 * Scoping: whole org (any member sees the org's log, like opencode's
 * "Every inference request in this organization"). Window clamped to 30
 * days ("kept for 30 days"); default since is 7 days ("Last 7 days").
 * Keyset pagination over (created_at DESC, id DESC); cursor is
 * `created_at|id`.
 */
export interface InvocationRow {
  id: string;
  created_at: string;
  provider: string;
  model_id: string;
  model_name: string | null;
  status: string;
  status_code: number | null;
  error_message: string | null;
  duration_ms: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  total_tokens: number | null;
  cost_usd: number | null;
  user_id: string | null;
  session_id: string;
}

const MAX_WINDOW_DAYS = 30;
const DEFAULT_WINDOW_DAYS = 7;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

export async function handleAgentInvocations(
  env: Env,
  ctx: Identity,
  request: Request,
  url: URL
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  const orgId = ctx.organizationId ?? ctx.orgId;
  const now = new Date();
  const maxSince = new Date(now.getTime() - MAX_WINDOW_DAYS * 24 * 60 * 60 * 1000);

  const parseDate = (value: string | null, fallback: Date): Date => {
    if (!value) return fallback;
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? fallback : parsed;
  };
  const defaultSince = new Date(now.getTime() - DEFAULT_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  let since = parseDate(url.searchParams.get('since'), defaultSince);
  let until = parseDate(url.searchParams.get('until'), now);
  if (since < maxSince) since = maxSince;
  if (until > now) until = now;
  if (since > until) since = until;

  const model = url.searchParams.get('model')?.trim() || null;
  const statusParam = url.searchParams.get('status')?.trim().toLowerCase() || null;
  const status = statusParam === 'ok' || statusParam === 'error' ? statusParam : null;
  const limitRaw = Number.parseInt(url.searchParams.get('limit') ?? '', 10);
  const limit = Math.min(
    Math.max(Number.isFinite(limitRaw) ? limitRaw : DEFAULT_LIMIT, 1),
    MAX_LIMIT
  ) + 1;

  // Cursor `created_at|id` for keyset pagination (newest first).
  let cursorTs: string | null = null;
  let cursorId: string | null = null;
  const cursor = url.searchParams.get('cursor');
  if (cursor) {
    const sep = cursor.indexOf('|');
    if (sep > 0) {
      const ts = new Date(cursor.slice(0, sep));
      if (!Number.isNaN(ts.getTime())) {
        cursorTs = ts.toISOString();
        cursorId = cursor.slice(sep + 1) || null;
      }
    }
  }

  const conditions: string[] = ['inv.org_id = ?', 'inv.created_at >= ?', 'inv.created_at <= ?'];
  const binds: unknown[] = [orgId, since.toISOString(), until.toISOString()];
  if (model) {
    conditions.push('inv.model_id = ?');
    binds.push(model);
  }
  if (status) {
    conditions.push('inv.status = ?');
    binds.push(status);
  }
  if (cursorTs && cursorId) {
    conditions.push('(inv.created_at < ? OR (inv.created_at = ? AND inv.id < ?))');
    binds.push(cursorTs, cursorTs, cursorId);
  }

  const rows = await env.DB.prepare(
    `SELECT inv.id, inv.created_at AS "created_at",
       inv.provider, inv.model_id AS "model_id",
       (SELECT opm.name FROM org_provider_models opm WHERE opm.model = inv.model_id LIMIT 1) AS "model_name",
       inv.status, inv.status_code AS "status_code", inv.error_message AS "error_message",
       inv.duration_ms AS "duration_ms",
       inv.input_tokens AS "input_tokens", inv.output_tokens AS "output_tokens",
       inv.total_tokens AS "total_tokens", inv.cost_usd AS "cost_usd",
       t.user_id AS "user_id", inv.session_id AS "session_id"
     FROM agent_model_invocations inv
     LEFT JOIN agent_threads t ON t.id = inv.session_id
     WHERE ${conditions.join(' AND ')}
     ORDER BY inv.created_at DESC, inv.id DESC
     LIMIT ?`
  )
    .bind(...binds, limit)
    .all<InvocationRow>();

  const results = rows.results ?? [];
  const hasMore = results.length === limit;
  const page = hasMore ? results.slice(0, -1) : results;
  const last = page[page.length - 1];
  return json({
    success: true,
    data: {
      invocations: page,
      nextCursor: hasMore && last ? `${last.created_at}|${last.id}` : null
    }
  });
}
