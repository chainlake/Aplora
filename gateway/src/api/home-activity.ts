import { json } from '../lib/http';
import { requireMfaComplianceForActiveOrg } from '../auth/mfa-enforcement';
import type { Env, Identity } from '../types';

interface JumpBackInResponse {
  agent: { session_id: string; title: string | null; updated_at: string } | null;
  explorer: { query_id: string; sql: string; database: string | null; created_at: string } | null;
}

interface ActivityItem {
  type: 'chart' | 'query' | 'dashboard';
  title: string;
  detail: string;
  timestamp: string;
  ref_id: string;
}

/**
 * The current user's most recent Agent session and Explorer query. Scoped by
 * `ctx.sub` (not org-wide) so each member sees only their own activity.
 */
export async function handleHomeJumpBackIn(env: Env, ctx: Identity, request: Request): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  const dataOrgId = ctx.orgId;

  const [agentRow, explorerRow] = await Promise.all([
    env.DB.prepare(
      `SELECT id, title, updated_at FROM agent_threads
       WHERE org_id = ? AND user_id = ?
       ORDER BY updated_at DESC LIMIT 1`
    )
      .bind(dataOrgId, ctx.sub)
      .first<{ id: string; title: string | null; updated_at: string }>(),

    env.DB.prepare(
      `SELECT id, sql_text AS sql, database_name AS database, created_at FROM queries
       WHERE org_id = ? AND executed_by = ? AND source = 'data_explorer'
       ORDER BY created_at DESC LIMIT 1`
    )
      .bind(dataOrgId, ctx.sub)
      .first<{ id: string; sql: string; database: string | null; created_at: string }>()
  ]);

  return json({
    success: true,
    data: {
      agent: agentRow
        ? { session_id: agentRow.id, title: agentRow.title, updated_at: agentRow.updated_at }
        : null,
      explorer: explorerRow
        ? { query_id: explorerRow.id, sql: explorerRow.sql, database: explorerRow.database, created_at: explorerRow.created_at }
        : null
    } satisfies JumpBackInResponse
  });
}

function truncateSql(sql: string, maxLength = 64): string {
  const trimmed = sql.replace(/\s+/g, ' ').trim();
  return trimmed.length > maxLength ? `${trimmed.slice(0, maxLength)}…` : trimmed;
}

/**
 * The most recent activity across chart creations, successful Explorer
 * queries and dashboard updates. The three sources are queried separately and
 * merged in JS (no cross-table UNION — the tables have different shapes),
 * then sorted by timestamp descending and capped at 8 items.
 */
export async function handleHomeActivity(env: Env, ctx: Identity, request: Request): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  const dataOrgId = ctx.orgId;

  const [charts, queries, dashboards] = await Promise.all([
    env.DB.prepare(
      `SELECT id, title, source, created_at FROM charts
       WHERE org_id = ?
       ORDER BY created_at DESC LIMIT 8`
    )
      .bind(dataOrgId)
      .all<{ id: string; title: string; source: string; created_at: string }>(),

    env.DB.prepare(
      `SELECT id, sql_text, database_name, row_count, duration_ms, created_at FROM queries
       WHERE org_id = ? AND status = 'success'
       ORDER BY created_at DESC LIMIT 8`
    )
      .bind(dataOrgId)
      .all<{ id: string; sql_text: string; database_name: string | null; row_count: number | null; duration_ms: number | null; created_at: string }>(),

    env.DB.prepare(
      `SELECT id, title, updated_at FROM dashboards
       WHERE org_id = ?
       ORDER BY updated_at DESC LIMIT 8`
    )
      .bind(dataOrgId)
      .all<{ id: string; title: string; updated_at: string }>()
  ]);

  const items: ActivityItem[] = [
    ...charts.results.map((chart) => ({
      type: 'chart' as const,
      title: `Created chart "${chart.title}"`,
      detail: chart.source === 'ai_agent_session' ? 'from AI Agent session' : 'Chart created',
      timestamp: chart.created_at,
      ref_id: chart.id
    })),
    ...queries.results.map((query) => ({
      type: 'query' as const,
      title: query.database_name ? `Ran query on ${query.database_name}` : truncateSql(query.sql_text),
      detail: `${query.row_count ?? 0} rows · ${query.duration_ms ?? 0}ms`,
      timestamp: query.created_at,
      ref_id: query.id
    })),
    ...dashboards.results.map((dashboard) => ({
      type: 'dashboard' as const,
      title: `Updated dashboard "${dashboard.title}"`,
      detail: 'Dashboard updated',
      timestamp: dashboard.updated_at,
      ref_id: dashboard.id
    }))
  ];

  items.sort((a, b) => b.timestamp.localeCompare(a.timestamp));

  return json({ success: true, data: items.slice(0, 8) satisfies ActivityItem[] });
}
