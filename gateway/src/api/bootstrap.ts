import { json } from '../lib/http';
import type { Env, Identity } from '../types';

/**
 * Landing-page bootstrap: one round trip returning everything the console
 * needs to get from `/` to a usable first page, instead of a serial chain
 * of individual requests.
 *
 * (History: this used to fan out `orgs/mine -> projects -> project +
 * capabilities -> agent status/models/threads/connections`, ~6s of pure
 * round-trip latency on high-TTFB links. Server-side fan-out collapses
 * that to a single TTFB.)
 *
 * Workspace flattening: the project layer is gone, so there
 * are no project slices and no `suggestedProjectId`.
 *
 * Design rules:
 * - Zero logic duplication: every slice is produced by dispatching a
 *   synthesized GET through the normal `route()` dispatcher (same authz,
 *   same MFA gates, same auto-provisioning side effects as a direct call).
 *   `dispatch` is injected by index.ts to avoid an import cycle.
 * - Partial failure is normal: each slice reports `{ok, data|error}` and
 *   the console treats a failed slice as a cache miss and fetches that
 *   slice directly. The top-level response is always 200 when identity
 *   itself verified.
 * - `resolvedOrgId` echoes which org the server scoped org-dependent
 *   slices to (X-Org-Id when the client sent a valid one, else the
 *   single-grant org, else the most-recently-active org, else null) so
 *   the console can align its active-org store instead of guessing.
 */

export interface BootstrapSlice {
  ok: boolean;
  data?: unknown;
  error?: string;
}

async function fetchSlice(
  dispatch: (request: Request) => Promise<Response>,
  headers: Headers,
  baseUrl: string,
  path: string
): Promise<BootstrapSlice> {
  let response: Response;
  try {
    const sub = new Request(new URL(path, baseUrl), { method: 'GET', headers });
    response = await dispatch(sub);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Bootstrap slice failed.' };
  }
  let body: { success?: boolean; data?: unknown; error?: { message?: string } | string };
  try {
    body = (await response.json()) as typeof body;
  } catch {
    return { ok: false, error: `Bootstrap slice returned status ${response.status}.` };
  }
  if (response.ok && body.success) return { ok: true, data: body.data };
  const message =
    typeof body.error === 'string' ? body.error : body.error?.message ?? `Request failed (${response.status}).`;
  return { ok: false, error: message };
}

/**
 * Fresh-device landing: no X-Org-Id was sent (nothing in localStorage
 * yet) and the caller holds several grants, so `ctx.organizationId` is
 * undefined. Picking `organizations[0]` here (Zitadel grant order,
 * arbitrary) can land the console on an empty org and bounce a user who
 * has activity elsewhere straight to an empty home. Instead, resolve to
 * the org with the most recent resource activity (latest agent thread,
 * dashboard, or query update) — one indexed query per table, and "where
 * the work is" is the right landing in every case observed. Null when no
 * org has any activity (or the lookup fails) — callers fall back to
 * their previous behavior.
 */
async function pickOrgWithRecentActivity(env: Env, orgIds: string[]): Promise<string | null> {
  if (orgIds.length === 0) return null;
  try {
    const placeholders = orgIds.map(() => '?').join(', ');
    const row = await env.DB.prepare(
      `SELECT org_id AS orgId FROM (
         SELECT org_id, MAX(updated_at) AS recent FROM agent_threads WHERE org_id IN (${placeholders}) GROUP BY org_id
         UNION ALL
         SELECT org_id, MAX(updated_at) AS recent FROM dashboards WHERE org_id IN (${placeholders}) GROUP BY org_id
         UNION ALL
         SELECT org_id, MAX(created_at) AS recent FROM queries WHERE org_id IN (${placeholders}) GROUP BY org_id
       ) GROUP BY org_id ORDER BY MAX(recent) DESC LIMIT 1`
    )
      .bind(...orgIds, ...orgIds, ...orgIds)
      .first<{ orgId: string }>();
    return row?.orgId ?? null;
  } catch {
    return null;
  }
}

export async function handleBootstrap(
  env: Env,
  ctx: Identity,
  request: Request,
  url: URL,
  dispatch: (request: Request) => Promise<Response>
): Promise<Response> {

  // Forward auth context; org scoping resolves server-side exactly as it
  // does for direct calls (X-Org-Id header when the client has one).
  const headers = new Headers();
  const authorization = request.headers.get('Authorization');
  if (authorization) headers.set('Authorization', authorization);
  const orgId = request.headers.get('X-Org-Id');
  if (orgId) headers.set('X-Org-Id', orgId);

  const collect = async (
    slices: Record<string, Promise<BootstrapSlice>>
  ): Promise<Record<string, BootstrapSlice>> => {
    const entries = await Promise.all(
      Object.entries(slices).map(async ([key, promise]) => [key, await promise] as const)
    );
    const data: Record<string, BootstrapSlice> = {};
    for (const [key, slice] of entries) data[key] = slice;
    return data;
  };

  // All slices below are org-scoped and resolve org-wide.

  // The org the slices are scoped to is the explicit one (X-Org-Id) when
  // the client sent a valid header, else the single-grant org, else the
  // org with the most recent resource activity (see
  // pickOrgWithRecentActivity) — never "whichever grant Zitadel happened
  // to list first". The scoped headers are rebuilt for the fallback org
  // so every slice below agrees on it.
  const grantOrgIds = (ctx.organizations ?? []).map((org) => org.id);
  const fallbackOrgId = ctx.organizationId
    ? null
    : await pickOrgWithRecentActivity(env, grantOrgIds);
  const scopedOrgId = ctx.organizationId ?? fallbackOrgId;
  const scopedHeaders = new Headers(headers);
  if (fallbackOrgId) scopedHeaders.set('X-Org-Id', fallbackOrgId);

  const data = await collect({
    organizations: fetchSlice(dispatch, headers, request.url, '/api/orgs/mine'),
    capabilities: fetchSlice(dispatch, scopedHeaders, request.url, '/api/auth/capabilities'),
    agentStatus: fetchSlice(dispatch, scopedHeaders, request.url, '/api/ai-chat/status'),
    agentModels: fetchSlice(dispatch, scopedHeaders, request.url, '/api/ai-chat/models'),
    agentThreads: fetchSlice(dispatch, scopedHeaders, request.url, '/api/ai-chat/threads'),
    connections: fetchSlice(dispatch, scopedHeaders, request.url, '/api/data-connections')
  });

  return json({
    success: true,
    data: { slices: data, resolvedOrgId: scopedOrgId ?? null }
  });
}
