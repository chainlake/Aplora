import { format, supportedDialects, type SqlLanguage } from 'sql-formatter';
import { identifier } from '../connectors/clickhouse';
import {
  ConnectorError,
  DATA_SOURCE_ACCESS_DENIED_MESSAGE,
  getConnectionById,
  getDefaultConnection,
  isDataSourceAccessDeniedError,
  queryConnector,
  queryConnectorMetadata
} from '../connectors/connector';
import { failure, json } from '../lib/http';
import { checkQuotaExceeded } from './org-billing';
import { boundedRows, governSql, readOnlySql } from '../sql/policy';
import { createQueryAsset, finishQueryAsset } from '../assets';
import { requireMfaComplianceForActiveOrg } from '../auth/mfa-enforcement';
import type { Env, Identity } from '../types';
import { runUploadsQuery } from './uploads-query';

function resolveColumnsAndRows(items: Record<string, unknown>[]): { columns: string[]; rows: unknown[][] } {
  const columns = items.length > 0 ? Object.keys(items[0]) : [];
  return { columns, rows: items.map((r) => columns.map((c) => r[c] ?? null)) };
}

export async function executeExplorerQuery(env: Env, ctx: Identity, request: Request): Promise<Response> {
  // Server-side MFA enforcement -- this is the single most sensitive
  // operation in the whole product (real SQL against a customer's real
  // data), and the one flagged in review as needing this
  // extended to. See auth/mfa-enforcement.ts's header comment for the
  // full "why" and current coverage.
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  const body = await request.json() as { query?: string; queryId?: string; maxResultRows?: number; connectionId?: string };
  // Validate the read-only shape up front (before any asset is created) but
  // defer the ClickHouse SETTINGS governance until the connection dialect is
  // known — PostgreSQL et al. reject that clause.
  let sql: string;
  try { sql = readOnlySql(body.query, boundedRows(body.maxResultRows, 1000, 1000), 'chainlake_query'); } catch (error) { return failure(error instanceof Error ? error.message : 'Invalid query.'); }
  const queryId = await createQueryAsset(env, ctx, { id: body.queryId, sql: body.query ?? '', source: 'data_explorer' });

  // Usage-based billing: block new runs once the org exhausted its monthly
  // query allowance (402 with upgrade hint; the just-created asset is closed
  // out as failed so it does not linger as `running`).
  const quotaBlock = await checkQuotaExceeded(env, ctx.orgId, 'queries');
  if (quotaBlock) {
    await finishQueryAsset(env, queryId, null, Date.now(), new Error('Blocked: monthly query allowance exceeded.'));
    return quotaBlock;
  }

  let conn;
  try {
    // Multi-connection: when the caller passes `connectionId`, scope the run to
    // that specific data source (matches the explorer sidebar's active
    // connection). Without it, fall back to `getDefaultConnection` -- the
    // pre-multi-connection behavior, kept for any caller that hasn't been
    // updated (the agent tools, metrics queries, etc.).
    conn = body.connectionId
      ? await getConnectionById(env, ctx, body.connectionId)
      : await getDefaultConnection(env, ctx);
  } catch (error) {
    // Close out the query asset we just created so it does not stay stuck
    // `running`, then surface a visibility denial as a 403 with the specific
    // reason rather than letting it bubble up to the generic 502 handler.
    await finishQueryAsset(env, queryId, null, Date.now(), error);
    if (isDataSourceAccessDeniedError(error)) {
      return failure(error instanceof Error ? error.message : DATA_SOURCE_ACCESS_DENIED_MESSAGE, 403);
    }
    throw error;
  }
  sql = governSql(sql, 30, 1_073_741_824, conn.db_type);
  const startedAt = Date.now();
  try {
    // Plan 011 (uploads as tables): rewritten + validated uploads SQL goes
    // through the same connector duckdb path, then rejoins the shared NDJSON
    // shaping below. Non-uploads behavior is untouched.
    if (conn.db_type === 'uploads') {
      return await executeUploadsQuery(env, ctx, {
        query: body.query ?? '',
        queryId,
        maxResultRows: body.maxResultRows,
        startedAt
      });
    }
    const connectorStartedAt = Date.now();
    const result = await queryConnector(env, conn, sql);
    const queryTime = (Date.now() - connectorStartedAt) / 1000;
    await finishQueryAsset(env, queryId, { data: result.data ?? [], meta: result.meta ?? [], rows: result.rows ?? 0 }, startedAt);
    const { columns, rows } = resolveColumnsAndRows(result.data ?? []);
    const types = result.meta?.map((m) => m.type) ?? columns.map(() => 'String');
    const responseTime = (Date.now() - startedAt) / 1000;
    const stats = { t: 'e', stats: { elapsed: queryTime, response_time: responseTime, rows_read: result.stats?.rows_read ?? 0, bytes_read: result.stats?.bytes_read ?? 0 }, rows: result.rows ?? rows.length };
    const timing = { t: 'q', elapsed: queryTime };
    const lines = [JSON.stringify(timing), JSON.stringify(columns), JSON.stringify(types), ...rows.map((r) => JSON.stringify(r)), JSON.stringify(stats), ''].join('\n');
    return new Response(new TextEncoder().encode(lines), { headers: { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-cache, no-transform', 'X-Query-Id': queryId } });
  } catch (error) {
    await finishQueryAsset(env, queryId, null, startedAt, error);
    // Surface a structured 502 instead of letting the framework downgrade to
    // a generic 500. The console can then read `error.connection` /
    // `error.detail` and show "Connected to <db> (<dbType>): <detail>" rather
    // than the unhelpful "Failed to fetch" the stream path used to emit.
    if (error instanceof ConnectorError) {
      const dbPart = error.connection.database ? `"${error.connection.database}" ` : '';
      const message = `Connected to ${dbPart}(${error.connection.dbType}): ${error.detail}`;
      return json({
        success: false,
        error: {
          message,
          detail: error.detail,
          connection: error.connection
        }
      }, 502);
    }
    throw error;
  }
}

/**
 * Plan 011 (uploads as tables): run SQL against the caller's upload tables
 * and answer in the exact NDJSON shape `executeExplorerQuery` emits, so the
 * console parses it with zero changes. Query assets are recorded the same
 * way (source 'data_explorer') for history/lineage.
 */
async function executeUploadsQuery(
  env: Env,
  ctx: Identity,
  input: { query: string; queryId: string; maxResultRows?: number; startedAt: number }
): Promise<Response> {
  const maxRows = boundedRows(input.maxResultRows, 200, 1000);
  const result = await runUploadsQuery(env, ctx, input.query, { maxRows });
  if (!result.ok) {
    await finishQueryAsset(env, input.queryId, null, input.startedAt, result.message);
    return failure(result.message, result.status);
  }
  const queryTime = (Date.now() - input.startedAt) / 1000;
  await finishQueryAsset(
    env,
    input.queryId,
    {
      data: result.rows.map((row) => {
        const record: Record<string, unknown> = {};
        result.columns.forEach((name, index) => {
          record[name] = (row as unknown[])[index] ?? null;
        });
        return record;
      }),
      meta: result.columns.map((name, index) => ({ name, type: result.columnTypes[index] ?? 'String' })),
      rows: result.rowCount,
      stats: { rows_read: result.rows.length, bytes_read: 0 }
    },
    input.startedAt
  );
  const timing = { t: 'q', elapsed: queryTime };
  const stats = {
    t: 'e',
    stats: { elapsed: queryTime, response_time: queryTime, rows_read: result.rows.length, bytes_read: 0 },
    rows: result.rowCount
  };
  const lines = [
    JSON.stringify(timing),
    JSON.stringify(result.columns),
    JSON.stringify(result.columnTypes),
    ...result.rows.map((r) => JSON.stringify(r)),
    JSON.stringify(stats),
    ''
  ].join('\n');
  return new Response(new TextEncoder().encode(lines), {
    headers: {
      'Content-Type': 'application/x-ndjson',
      'Cache-Control': 'no-cache, no-transform',
      'X-Query-Id': input.queryId
    }
  });
}

export async function handleQueryHistory(env: Env, ctx: Identity, request: Request, url: URL): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  const limit = boundedRows(url.searchParams.get('limit'), 200, 500);
  const sql = `SELECT id, sql_text AS sqlText, database_name AS databaseName, status, row_count AS rowCount, duration_ms AS durationMs, error_message AS errorMessage, created_at AS createdAt, finished_at AS finishedAt FROM queries WHERE org_id = ? AND executed_by = ? AND source = 'data_explorer' ORDER BY created_at DESC LIMIT ?`;
  const params: (string | number)[] = [ctx.orgId, ctx.sub, limit];
  const items = await env.DB.prepare(sql).bind(...params).all<{ id: string; sqlText: string; databaseName: string | null; status: string; rowCount: number | null; durationMs: number | null; errorMessage: string | null; createdAt: string; finishedAt: string | null }>();
  return json({
    success: true,
    data: items.results.map((row) => ({
      id: row.id,
      sql: row.sqlText,
      database: row.databaseName,
      status: row.status,
      rowCount: row.rowCount,
      durationMs: row.durationMs,
      error: row.errorMessage,
      createdAt: row.createdAt,
      finishedAt: row.finishedAt,
    })),
  });
}

export async function formatSql(env: Env, _ctx: Identity, request: Request): Promise<Response> {
  void env;
  const body = await request.json() as { sql?: string; dialect?: string };
  const sql = typeof body.sql === 'string' && body.sql.trim() ? body.sql.trim() : '';
  if (!sql) return failure('sql is required.');
  const dialect = supportedDialects.includes((body.dialect ?? '') as string) ? (body.dialect as SqlLanguage) : 'clickhouse';
  try {
    const formatted = format(sql, { language: dialect, keywordCase: 'upper' });
    return json({ success: true, data: { sql: formatted } });
  } catch (error) {
    return failure(error instanceof Error ? error.message : 'Unable to format SQL.');
  }
}

export async function explorerIntellisense(env: Env, ctx: Identity, request: Request, url: URL): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  let conn;
  try {
    conn = await getDefaultConnection(env, ctx);
  } catch (error) {
    if (isDataSourceAccessDeniedError(error)) {
      return failure(error instanceof Error ? error.message : DATA_SOURCE_ACCESS_DENIED_MESSAGE, 403);
    }
    throw error;
  }
  // Try per-database function names via connector metadata endpoint first
  const functionsRes = await queryConnectorMetadata(env, conn, '/connectors/metadata/functions');
  if (functionsRes?.functions) {
    const fnList = functionsRes.functions as Array<Record<string, unknown>>;
    return json({
      success: true,
      data: {
        functions: fnList.map((item) => ({
          name: String(item.name),
          is_aggregate: Boolean(item.is_aggregate),
          description: typeof item.description === 'string' ? item.description : '',
          syntax: typeof item.syntax === 'string' ? item.syntax : '',
        })),
        keywords: ['SELECT', 'FROM', 'WHERE', 'GROUP BY', 'ORDER BY', 'LIMIT', 'WITH', 'JOIN', 'HAVING'],
      },
    });
  }
  // Fallback: clickhouse system.functions
  const functions = await queryConnector(env, conn, 'SELECT name, is_aggregate FROM system.functions ORDER BY name LIMIT 2000');
  return json({ success: true, data: { functions: (functions.data || []).map((item) => ({ name: String(item.name), is_aggregate: Boolean(item.is_aggregate), description: '', syntax: '' })), keywords: ['SELECT', 'FROM', 'WHERE', 'GROUP BY', 'ORDER BY', 'LIMIT', 'WITH', 'JOIN', 'HAVING', 'PREWHERE'] } });
}
