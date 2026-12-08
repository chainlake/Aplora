// Saved Query API — permission-model integration (Batch 3).
//
// Previously every route was hard-coded `AND user_id = ?` (pure Personal, no
// sharing). This rewrite plugs Saved Query into the generic resource-permission
// model (docs/chainlake-permission-model.md §3.2):
//   - GET (list): "entire org candidate rows + batch resource_permissions +
//     application-layer canView filter" — the Batch 2 / Part 2.5 pattern.
//   - POST: default scope is `project` when a project context exists (a
//     product change from the old hard-coded Personal), else `personal`. An
//     explicit org scope is only allowed for Org Admins; a scope above the
//     associated data source's scope is refused via `canPromoteScope`.
//   - single GET / PATCH / DELETE: read via `canView`; PATCH/DELETE require
//     owner / Project Admin / Org Admin (same auth shape as Batch 2's
//     `handleSharedWith`).
//   - PATCH /DELETE also clear the resource_permissions row on delete.

import { failure, json } from '../lib/http';
import { requireMfaComplianceForActiveOrg } from '../auth/mfa-enforcement';
import {
  canMutateResource,
  canPromoteScope,
  canView,
  getResourcePermission,
  updateScope,
  updateSharedWith,
  upsertResourcePermission,
  userCanCreateOrgLevelResource
} from '../permissions';
import { registerDataConnectionDependentChecker } from './data-connections';
import type { Env, Identity } from '../types';
import type { ResourcePermission, Scope } from '../permissions/types';

interface SavedQueryRow {
  id: string;
  org_id: string;
  user_id: string;
  data_connection_id: string | null;
  title: string;
  description: string;
  database_name: string | null;
  sql_text: string;
  created_at: string;
  updated_at: string;
}

interface SavedQueryResponse extends SavedQueryRow {
  scope: string;
  shared_with_users: string[];
}

function toClient(row: SavedQueryRow, rp: ResourcePermission | null): SavedQueryResponse {
  return {
    ...row,
    scope: rp?.scope ?? 'personal',
    shared_with_users: rp?.sharedWithUsers ?? []
  };
}

function safeParseJsonArray(value: string): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((v) => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * Resolve the `data_connections.id` a Saved Query should be associated with:
 * the org's latest connection (workspace flattening -- the project layer is
 * gone). Returns null when none exists. The Saved Query stores this id
 * so `canPromoteScope` can enforce that the query's scope never exceeds its
 * data source's scope (Batch 3).
 */
async function resolveConnectionId(env: Env, orgId: string): Promise<string | null> {
  const orgRow = await env.DB.prepare(
    'SELECT id FROM data_connections WHERE org_id = ? ORDER BY created_at DESC LIMIT 1'
  )
    .bind(orgId)
    .first<{ id: string }>();
  return orgRow?.id ?? null;
}

/**
 * Reject a requested scope that would exceed the associated data source's
 * scope (docs §3.2 / §6 invariant 1). Returns an error message to surface, or
 * null when the scope is acceptable.
 *
 * When the query has no associated data source:
 *   - personal is allowed (the modest default scope; the query is
 *     just being authored and the source may not exist yet);
 *   - org is refused (we cannot prove the invariant without a base source).
 * When a data source is associated, the target scope must not exceed the
 * base source's scope.
 */
async function scopeTooHighError(
  env: Env,
  dataConnectionId: string | null,
  targetScope: Scope
): Promise<string | null> {
  if (targetScope === 'personal') return null;

  if (!dataConnectionId) {
    return 'This saved query is not associated with a data source, so its visibility cannot be raised. Save it against a data source first.';
  }

  const base = await getResourcePermission(env, 'data_source', dataConnectionId);
  if (!base) {
    return 'This saved query is associated with a data source that is not recorded, so its visibility cannot be raised.';
  }

  // `canPromoteScope` needs a derived resource; a synthetic saved-query
  // permission with the requested target scope works because the function
  // compares the target against the base only.
  const derived: ResourcePermission = {
    id: '',
    resourceType: 'saved_query',
    resourceId: dataConnectionId,
    orgId: base.orgId,
    ownerUserId: base.ownerUserId,
    scope: targetScope,
    sharedWithUsers: [],
    promotedBy: null,
    promotedAt: null,
    createdAt: '',
    updatedAt: ''
  };
  if (!canPromoteScope(derived, base, targetScope)) {
    return `This saved query is associated with a ${base.scope} data source, so it cannot be set to ${targetScope} scope. The query's visibility can never exceed its data source's.`;
  }
  return null;
}

export async function handleSavedQueries(env: Env, ctx: Identity, request: Request, url: URL): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  if (request.method === 'GET') return listSavedQueries(env, ctx, url);
  if (request.method === 'POST') return createSavedQuery(env, ctx, request);
  return failure('Unsupported saved queries operation.', 405);
}

async function listSavedQueries(env: Env, ctx: Identity, url: URL): Promise<Response> {
  const orgId = ctx.organizationId ?? ctx.orgId;

  // Pull the entire org's candidate rows so the application-layer canView
  // filter can catch shared_with_users hits (same
  // pattern as data-connections). Saved Queries have no platform scope path,
  // so we do not need the `OR rp.scope = 'platform'` union.
  const rows = await env.DB.prepare(
    `SELECT id, org_id AS org_id, user_id AS user_id,
            data_connection_id AS data_connection_id, title, description,
            database_name AS database_name, sql_text AS sql_text,
            created_at AS created_at, updated_at AS updated_at
       FROM saved_queries
      WHERE org_id = ?
      ORDER BY updated_at DESC`
  )
    .bind(orgId)
    .all<SavedQueryRow>();

  // Batch-load resource_permissions for every candidate.
  const candidateIds = rows.results.map((r) => r.id);
  const rpById = new Map<string, ResourcePermission>();
  if (candidateIds.length > 0) {
    const placeholders = candidateIds.map(() => '?').join(',');
    const rpRows = await env.DB.prepare(
      `SELECT id, resource_type AS resourceType, resource_id AS resourceId, org_id AS orgId,
              owner_user_id AS ownerUserId,
              scope, shared_with_users AS sharedWithUsers,
              promoted_by AS promotedBy, promoted_at AS promotedAt,
              created_at AS createdAt, updated_at AS updatedAt
         FROM resource_permissions
        WHERE resource_type = 'saved_query' AND resource_id IN (${placeholders})`
    )
      .bind(...candidateIds)
      .all<{
        id: string;
        resourceType: 'saved_query';
        resourceId: string;
        orgId: string;
        ownerUserId: string;
        scope: Scope;
        sharedWithUsers: string;
        promotedBy: string | null;
        promotedAt: string | null;
        createdAt: string;
        updatedAt: string;
      }>();
    for (const rp of rpRows.results) {
      rpById.set(rp.resourceId, {
        id: rp.id,
        resourceType: rp.resourceType,
        resourceId: rp.resourceId,
        orgId: rp.orgId,
        ownerUserId: rp.ownerUserId,
        scope: rp.scope,
        sharedWithUsers: safeParseJsonArray(rp.sharedWithUsers),
        promotedBy: rp.promotedBy,
        promotedAt: rp.promotedAt,
        createdAt: rp.createdAt,
        updatedAt: rp.updatedAt
      });
    }
  }

  const view = {
    identity: { sub: ctx.sub, orgId: ctx.orgId, organizationRole: ctx.organizationRole, platformRole: ctx.platformRole }
  };

  // Workspace flattening: no project filter -- every canView-visible row
  // across the org.
  const visible = rows.results.filter((row) => {
    const rp = rpById.get(row.id);
    // Every saved_query should have a resource_permissions row (backfilled by
    // migration 0018 and maintained on create). If one is somehow missing,
    // fall back to the pre-Batch-3 rule (owner-only) so nothing leaks.
    if (!rp) return row.user_id === ctx.sub;
    if (!canView(view, rp)) return false;
    return true;
  });

  return json({ success: true, data: visible.map((row) => toClient(row, rpById.get(row.id) ?? null)) });
}

interface CreateSavedQueryBody {
  title?: string;
  description?: string;
  database?: string;
  sql?: string;
  dataConnectionId?: string;
  scope?: string;
}

async function createSavedQuery(env: Env, ctx: Identity, request: Request): Promise<Response> {
  let body: CreateSavedQueryBody;
  try {
    body = (await request.json()) as CreateSavedQueryBody;
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }
  const title = body.title?.trim();
  const sqlText = body.sql?.trim();
  if (!title) return failure('title is required.', 400);
  if (!sqlText) return failure('sql is required.', 400);

  const orgId = ctx.organizationId ?? ctx.orgId;

  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  const description = body.description?.trim() || '';
  const databaseName = body.database?.trim() || null;

  // Resolve the associated data_connections.id from the session connection
  // context (same priority as getDefaultConnection). An explicit override is
  // accepted but must belong to the same org.
  let dataConnectionId = body.dataConnectionId?.trim() || null;
  if (dataConnectionId) {
    const dc = await env.DB.prepare('SELECT org_id AS orgId FROM data_connections WHERE id = ? LIMIT 1')
      .bind(dataConnectionId)
      .first<{ orgId: string }>();
    if (!dc || dc.orgId !== orgId) {
      return failure('dataConnectionId does not belong to this organization.', 400);
    }
  } else {
    dataConnectionId = await resolveConnectionId(env, orgId);
  }

  // Default scope is personal -- Batch 5 retired `project` scope entirely
  // (docs §3.1/§7).
  const explicitScope = body.scope;
  let scope: Scope = 'personal';
  if (explicitScope === 'org' || explicitScope === 'personal') {
    scope = explicitScope;
  } else if (explicitScope !== undefined) {
    return failure('scope must be one of personal, org.', 400);
  }

  // Gate org scope: only Org Admin may create org-scoped directly (mirror of
  // `userCanCreateOrgLevelResource`; Project Admin must go through promotion).
  if (scope === 'org') {
    const allowed = await userCanCreateOrgLevelResource(env, ctx);
    if (!allowed) {
      return failure('Only an Org Admin can create org-wide saved queries. Create the query at personal scope instead and request org-wide sharing.', 403);
    }
  }

  // Scope may never exceed the associated data source's scope.
  const tooHigh = await scopeTooHighError(env, dataConnectionId, scope);
  if (tooHigh) return failure(tooHigh, 400);

  await env.DB.prepare(
    'INSERT INTO saved_queries (id, org_id, user_id, data_connection_id, title, description, database_name, sql_text, params_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  )
    .bind(id, orgId, ctx.sub, dataConnectionId, title, description, databaseName, sqlText, null, now, now)
    .run();

  await upsertResourcePermission(env, {
    resourceType: 'saved_query',
    resourceId: id,
    orgId,
    ownerUserId: ctx.sub,
    scope,
    promotedBy: scope === 'org' ? ctx.sub : null,
    promotedAt: scope === 'org' ? now : null
  });

  return json(
    {
      success: true,
      data: toClient(
        {
          id,
          org_id: orgId,
          user_id: ctx.sub,
          data_connection_id: dataConnectionId,
          title,
          description,
          database_name: databaseName,
          sql_text: sqlText,
          created_at: now,
          updated_at: now
        },
        {
          id: '',
          resourceType: 'saved_query',
          resourceId: id,
          orgId,
          ownerUserId: ctx.sub,
          scope,
          sharedWithUsers: [],
          promotedBy: scope === 'org' ? ctx.sub : null,
          promotedAt: scope === 'org' ? now : null,
          createdAt: now,
          updatedAt: now
        }
      )
    },
    201
  );
}

const SAVED_QUERY_SELECT = `SELECT id, org_id AS org_id, user_id AS user_id,
       data_connection_id AS data_connection_id, title, description,
       database_name AS database_name, sql_text AS sql_text,
       created_at AS created_at, updated_at AS updated_at
  FROM saved_queries`;

/**
 * Load a saved query row + its resource_permissions, verifying the actor can
 * view it (canView). Returns a 404 Response when missing or not visible.
 */
async function loadVisibleQuery(
  env: Env,
  ctx: Identity,
  id: string
): Promise<{ row: SavedQueryRow; rp: ResourcePermission | null } | Response> {
  const orgId = ctx.organizationId ?? ctx.orgId;
  const row = await env.DB.prepare(`${SAVED_QUERY_SELECT} WHERE id = ? AND org_id = ? LIMIT 1`)
    .bind(id, orgId)
    .first<SavedQueryRow>();
  if (!row) return failure('Saved query not found.', 404);

  const rp = await getResourcePermission(env, 'saved_query', id);
  // Fall back to owner-only when the permission row is missing (defensive).
  const effectiveRp: ResourcePermission | null =
    rp ??
    ({
      id: '',
      resourceType: 'saved_query',
      resourceId: id,
      orgId,
      ownerUserId: row.user_id,
      scope: 'personal',
      sharedWithUsers: [],
      promotedBy: null,
      promotedAt: null,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    } satisfies ResourcePermission);

  const canSee = canView(
    { identity: { sub: ctx.sub, orgId: ctx.orgId, organizationRole: ctx.organizationRole, platformRole: ctx.platformRole } },
    effectiveRp
  );
  if (!canSee) return failure('Saved query not found.', 404);

  return { row, rp: effectiveRp };
}

/**
 * Authorization gate for mutations -- thin wrapper around the shared
 * canMutateResource (docs/chainlake-permission-model.md §3.4 / §4). Kept as
 * its own local name since call sites throughout this file already
 * reference `canMutate`.
 */
async function canMutate(env: Env, ctx: Identity, rp: ResourcePermission): Promise<boolean> {
  return canMutateResource(ctx, rp);
}

export async function handleSavedQuery(env: Env, ctx: Identity, id: string, request: Request): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  const loaded = await loadVisibleQuery(env, ctx, id);
  if (loaded instanceof Response) return loaded;
  const { row, rp } = loaded;

  if (request.method === 'GET') {
    return json({ success: true, data: toClient(row, rp) });
  }

  // PATCH / DELETE require owner / Project Admin / Org Admin.
  if (request.method === 'PATCH' || request.method === 'DELETE') {
    if (rp && !(await canMutate(env, ctx, rp))) {
      return failure('Only the resource owner or an org admin can modify this saved query.', 403);
    }
  }

  if (request.method === 'PATCH') {
    return updateSavedQuery(env, ctx, id, row, rp, request);
  }

  if (request.method === 'DELETE') {
    const orgId = ctx.organizationId ?? ctx.orgId;
    await env.DB.prepare('DELETE FROM saved_queries WHERE id = ? AND org_id = ?').bind(id, orgId).run();
    // Remove the permission row too (no cascade in D1). getResourcePermission
    // returning null means a later DELETE is idempotent.
    await env.DB.prepare(
      "DELETE FROM resource_permissions WHERE resource_type = 'saved_query' AND resource_id = ?"
    ).bind(id).run();
    return json({ success: true });
  }

  return failure('Unsupported saved query operation.', 405);
}

async function updateSavedQuery(
  env: Env,
  ctx: Identity,
  id: string,
  row: SavedQueryRow,
  rp: ResourcePermission | null,
  request: Request
): Promise<Response> {
  let body: CreateSavedQueryBody;
  try {
    body = (await request.json()) as CreateSavedQueryBody;
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }
  const title = body.title?.trim();
  if (title !== undefined && !title) return failure('title cannot be empty.', 400);
  if (body.sql !== undefined && !body.sql.trim()) return failure('sql cannot be empty.', 400);

  const orgId = ctx.organizationId ?? ctx.orgId;
  const updatedAt = new Date().toISOString();
  const sets: string[] = ['updated_at = ?'];
  const params: (string | number | null)[] = [updatedAt];
  if (title !== undefined) { sets.push('title = ?'); params.push(title); }
  if (body.description !== undefined) { sets.push('description = ?'); params.push(body.description.trim()); }
  if (body.database !== undefined) { sets.push('database_name = ?'); params.push(body.database.trim() || null); }
  if (body.sql !== undefined) { sets.push('sql_text = ?'); params.push(body.sql.trim()); }

  // Re-associate the connection when the client passes an explicit
  // connection id.
  if (body.dataConnectionId !== undefined) {
    const dcId = body.dataConnectionId?.trim() || null;
    if (dcId) {
      const dc = await env.DB.prepare('SELECT org_id AS orgId FROM data_connections WHERE id = ? LIMIT 1')
        .bind(dcId)
        .first<{ orgId: string }>();
      if (!dc || dc.orgId !== orgId) return failure('dataConnectionId does not belong to this organization.', 400);
    }
    sets.push('data_connection_id = ?');
    params.push(dcId);
  }

  // Scope change: only owner/Project Admin/Org Admin reach here (guarded in
  // handleSavedQuery), but a non-Org-Admin must not be able to bump directly.
  const effectiveRp = rp ?? {
    id: '',
    resourceType: 'saved_query' as const,
    resourceId: id,
    orgId,
    ownerUserId: row.user_id,
    scope: 'personal' as Scope,
    sharedWithUsers: [],
    promotedBy: null,
    promotedAt: null,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
  if (body.scope !== undefined) {
    const target = body.scope as Scope;
    if (target !== 'personal' && target !== 'org') {
      return failure('scope must be one of personal, org.', 400);
    }
    // Direct org bump is restricted to org:admin (mirror of canPromote,
    // docs §3.2). org:member must go through a scope-promotion request
    // instead.
    if (target === 'org' && ctx.organizationRole !== 'org:admin') {
      return failure('Only an org admin can set a saved query to org scope directly. Request org-wide sharing instead.', 403);
    }
    // Resolve the effective connection id after any dataConnectionId change in
    // this same PATCH, then enforce the derived-resource constraint.
    const effectiveConnId = body.dataConnectionId !== undefined
      ? (body.dataConnectionId?.trim() || null)
      : row.data_connection_id;
    const tooHigh = await scopeTooHighError(env, effectiveConnId, target);
    if (tooHigh) return failure(tooHigh, 400);
    const updated = await updateScope(env, 'saved_query', id, { targetScope: target, actorUserId: ctx.sub });
    effectiveRp.scope = updated.scope;
  }

  params.push(id, orgId);
  await env.DB.prepare(`UPDATE saved_queries SET ${sets.join(', ')} WHERE id = ? AND org_id = ?`).bind(...params).run();

  return json({
    success: true,
    data: toClient(
      {
        ...row,
        title: title ?? row.title,
        description: body.description !== undefined ? body.description.trim() : row.description,
        database_name: body.database !== undefined ? body.database.trim() || null : row.database_name,
        sql_text: body.sql !== undefined ? body.sql.trim() : row.sql_text,
        updated_at: updatedAt
      },
      effectiveRp
    )
  });
}

/**
 * PATCH /api/permissions/resources/saved_query/:resourceId/shared-with
 *
 * Replaces (or partially patches) the `shared_with_users` array for a saved
 * query. Authorization: resource owner or Org Admin.
 */
export async function handleSavedQuerySharedWith(
  env: Env,
  ctx: Identity,
  resourceId: string,
  request: Request
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  let body: { sharedWithUsers?: string[] };
  try {
    body = (await request.json()) as { sharedWithUsers?: string[] };
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }

  const orgId = ctx.organizationId ?? ctx.orgId;
  const rp = await getResourcePermission(env, 'saved_query', resourceId);
  if (!rp || rp.orgId !== orgId) return failure('Resource not found.', 404);

  if (!(await canMutate(env, ctx, rp))) {
    return failure('Only the resource owner or an org admin can change sharing.', 403);
  }

  const updated = await updateSharedWith(env, 'saved_query', resourceId, {
    users: Array.isArray(body.sharedWithUsers) ? body.sharedWithUsers : null,
    actorUserId: ctx.sub
  });

  return json({ success: true, data: updated });
}

/**
 * Register a dependent checker with the `registerDataConnectionDependentChecker`
 * extension point so a data connection still referenced by a Saved Query cannot
 * be deleted (the connection's DELETE handler refuses with 409). Saved Queries
 * reference their connection by `data_connection_id` (an application-validated
 * reference, not a DB FK — see migration 0018), so the database cannot block the
 * delete; this hook supplies the application-level guard. Wired via
 * `ensureSavedQueryConnectionDependencyRegistered()` at module load in index.ts.
 */
export function ensureSavedQueryConnectionDependencyRegistered(): void {
  registerDataConnectionDependentChecker(async (env, connectionId) => {
    const row = await env.DB.prepare('SELECT COUNT(*) AS c FROM saved_queries WHERE data_connection_id = ?')
      .bind(connectionId)
      .first<{ c: number }>();
    return { resourceType: 'saved_query', count: row?.c ?? 0 };
  });
}
