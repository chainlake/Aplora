import type { QueryResult, Env, Identity } from './types';
import { billingOrgId } from './api/org-billing';

export type QuerySource = 'ai_agent' | 'data_explorer' | 'dashboard_refresh' | 'scheduled' | 'metric_query';

/** True when an error message denotes a ClickHouse execution timeout / scan-limit abort. */
export function isTimeoutErrorMessage(message: string | null | undefined): boolean {
  return Boolean(message && /timeout|time limit|max_execution_time|max_bytes_to_read/i.test(message));
}

/**
 * Extract the table references from a SQL statement's FROM / JOIN clauses.
 * Used when persisting a `queries` row (`table_refs_json`) and reused by the
 * lineage resolver (src/api/lineage.ts) to work out which raw tables a
 * `semantic_models.base_table` SQL expression reads from — the two paths must
 * agree, so there is exactly one extractor.
 */
export function tableReferences(sql: string): string[] {
  const refs = new Set<string>();
  const matcher = /\b(?:from|join)\s+((?:`?[A-Za-z_][A-Za-z0-9_]*`?\.)?`?[A-Za-z_][A-Za-z0-9_]*`?)/gi;
  for (const match of sql.matchAll(matcher)) refs.add(match[1].replace(/`/g, ''));
  return [...refs];
}

function databaseName(refs: string[]): string | null {
  return refs.find((item) => item.includes('.'))?.split('.')[0] ?? null;
}

export async function createQueryAsset(
  env: Env,
  ctx: Identity,
  input: { id?: string; sql: string; params?: unknown; source: QuerySource; sessionId?: string }
): Promise<string> {
  const id = input.id ?? crypto.randomUUID();
  const now = new Date().toISOString();
  const refs = tableReferences(input.sql);
  await env.DB.prepare(
    'INSERT INTO queries (id, org_id, sql_text, params_json, source, session_id, executed_by, database_name, table_refs_json, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(id, billingOrgId(ctx), input.sql, input.params ? JSON.stringify(input.params) : null, input.source, input.sessionId ?? null, ctx.sub, databaseName(refs), JSON.stringify(refs), 'running', now).run();
  return id;
}

export async function finishQueryAsset(
  env: Env,
  id: string,
  result: QueryResult | null,
  startedAt: number,
  error?: unknown
): Promise<void> {
  const finishedAt = new Date().toISOString();
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : null;
  const isTimeout = isTimeoutErrorMessage(message);
  const sample = result?.data?.slice(0, 100) ?? null;
  // row_count / duration_ms / bytes_scanned are INTEGER columns, and the
  // D1 adapter binds null as TEXT (`sql.typed(null, NULL_TEXT)`) so PG would
  // reject a null here ("column ... is of type integer but expression is of
  // type text"). CAST makes the text-typed null (and any numeric value)
  // assignable regardless of the bound parameter's declared type.
  await env.DB.prepare(
    'UPDATE queries SET status = ?, row_count = CAST(? AS INTEGER), duration_ms = CAST(? AS INTEGER), bytes_scanned = CAST(? AS INTEGER), error_message = ?, result_schema_json = ?, result_sample_json = ?, finished_at = ? WHERE id = ?'
  ).bind(
    error ? (isTimeout ? 'timeout' : 'failed') : 'success',
    result?.rows ?? result?.data?.length ?? null,
    Math.max(0, Date.now() - startedAt),
    null,
    message,
    result?.meta ? JSON.stringify(result.meta) : null,
    sample ? JSON.stringify(sample) : null,
    finishedAt,
    id
  ).run();
}

export async function createToolCall(
  env: Env,
  ctx: Identity,
  input: { sessionId: string; name: string; args: Record<string, unknown> }
): Promise<{ id: string; startedAt: number }> {
  const id = crypto.randomUUID();
  const startedAt = Date.now();
  await env.DB.prepare(
    'INSERT INTO tool_calls (id, org_id, session_id, tool_name, input_params_json, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).bind(id, ctx.orgId, input.sessionId, input.name, JSON.stringify(input.args), 'running', new Date().toISOString()).run();
  return { id, startedAt };
}

export async function finishToolCall(env: Env, input: { id: string; startedAt: number; result: Record<string, unknown>; queryId?: string; chartId?: string }): Promise<void> {
  const failed = typeof input.result.error === 'string';
  const summary = failed ? input.result.error : JSON.stringify(input.result).slice(0, 1000);
  await env.DB.prepare(
    'UPDATE tool_calls SET status = ?, output_summary = ?, linked_query_id = ?, linked_chart_id = ?, duration_ms = ? WHERE id = ?'
  ).bind(failed ? 'failed' : 'success', summary, input.queryId ?? null, input.chartId ?? null, Date.now() - input.startedAt, input.id).run();
}
