import { getDefaultConnection, queryConnector } from '../connectors/connector';
import { json } from '../lib/http';
import { requireMfaComplianceForActiveOrg } from '../auth/mfa-enforcement';
import type { Env, Identity } from '../types';

interface HomeOverviewResponse {
  scope: {
    org_id: string;
    role: 'admin' | 'member';
  };
  platform_overview: {
    queries_run_today: number;
    agent_sessions_today: number;
    charts_created_today: number;
    active_projects: number;
  };
  security_audit: {
    blocked_write_attempts_today: number;
    data_sources_connected: number;
    tables_cataloged: number;
  };
}

const BLOCKED_WRITE_MESSAGE = 'Only one SELECT or WITH query is allowed.';

export async function handleHomeOverview(env: Env, ctx: Identity, request: Request): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  const orgId = ctx.organizationId ?? ctx.orgId;
  const dataOrgId = ctx.orgId;

  const todayStart = new Date();
  todayStart.setUTCHours(0, 0, 0, 0);
  const todayEnd = new Date();
  todayEnd.setUTCHours(23, 59, 59, 999);
  const startISO = todayStart.toISOString();
  const endISO = todayEnd.toISOString();

  // Workspace flattening: org-level stats, no project gate. `active_projects`
  // stays in the response (always 0) so old console builds that still read
  // it don't break; new code must not reference it.
  const [
    queriesResult,
    sessionsResult,
    chartsResult,
    blockedResult,
    dataSourcesResult
  ] = await Promise.all([
    env.DB.prepare(
      `SELECT COUNT(*) AS count FROM queries WHERE org_id = ? AND created_at >= ? AND created_at <= ?`
    ).bind(dataOrgId, startISO, endISO).first<{ count: number }>(),

    env.DB.prepare(
      `SELECT COUNT(*) AS count FROM agent_threads WHERE org_id = ? AND updated_at >= ? AND updated_at <= ?`
    ).bind(dataOrgId, startISO, endISO).first<{ count: number }>(),

    env.DB.prepare(
      `SELECT COUNT(*) AS count FROM charts WHERE org_id = ? AND created_at >= ? AND created_at <= ?`
    ).bind(dataOrgId, startISO, endISO).first<{ count: number }>(),

    env.DB.prepare(
      `SELECT COUNT(*) AS count FROM tool_calls WHERE org_id = ? AND status = 'failed' AND tool_name IN ('run_select_query', 'render_chart') AND output_summary = ? AND created_at >= ? AND created_at <= ?`
    ).bind(dataOrgId, BLOCKED_WRITE_MESSAGE, startISO, endISO).first<{ count: number }>(),

    env.DB.prepare(
      'SELECT COUNT(*) AS count FROM data_connections WHERE org_id = ?'
    ).bind(dataOrgId).first<{ count: number }>()
  ]);

  let tablesCataloged = 0;
  try {
    // Org overview uses the org's default connection.
    const conn = await getDefaultConnection(env, ctx);
    const result = await queryConnector(
      env,
      conn,
      "SELECT count() AS count FROM system.tables WHERE database NOT IN ('information_schema', 'INFORMATION_SCHEMA')"
    );
    tablesCataloged = Number((result.data as Array<{ count?: number }> | undefined)?.[0]?.count ?? 0);
  } catch {
    tablesCataloged = 0;
  }

  return json({
    success: true,
    data: {
      scope: {
        org_id: orgId,
        role: ctx.organizationRole === 'org:admin' ? 'admin' : 'member'
      },
      platform_overview: {
        queries_run_today: queriesResult?.count ?? 0,
        agent_sessions_today: sessionsResult?.count ?? 0,
        charts_created_today: chartsResult?.count ?? 0,
        active_projects: 0
      },
      security_audit: {
        blocked_write_attempts_today: blockedResult?.count ?? 0,
        data_sources_connected: dataSourcesResult?.count ?? 0,
        tables_cataloged: tablesCataloged
      }
    } satisfies HomeOverviewResponse
  });
}
