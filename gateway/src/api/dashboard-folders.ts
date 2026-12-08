// Dashboard Folder API — Batch 1 (backend only) + workspace flattening.
//
// Design principles (do not violate — these are NOT suggestions):
//   1. Folders are an organization scaffold, NOT a permission unit.
//      `dashboard_folders` is intentionally absent from `resource_permissions`.
//      Dashboard visibility continues to flow entirely through
//      `resource_permissions` (scope / shared_with_users).
//   2. "Shared with me" is a virtual view (query parameter on
//      `GET /api/dashboards`), not a real folder. This module never returns it.
//   3. Workspace flattening (Batch 5): folders are ORG-level. A folder is
//      either `personal` (visible only to its `owner_user_id`) or `org`
//      (visible to every member of the org). The `project` scope and
//      `project_id` column are gone (Batch 5 migration).
//   4. No folder-level `shared_with_*`.
//
// Routes (workspace flattening, Batch 4 -- the legacy
// `/api/projects/:projectId/dashboard-folders` thin proxy is gone):
//   - `GET/POST    /api/dashboard-folders[/:id]`
//   - `PATCH/DELETE /api/dashboard-folders/:id`
//
// File responsibilities:
//   - `listFolders`   : GET    (collection)
//   - `createFolder`  : POST   (collection)
//   - `updateFolder`  : PATCH  (item)
//   - `deleteFolder`  : DELETE (item)
//
// Foreign keys: see migrations/0023_dashboard_folders.sql. D1 (production)
// enables foreign keys by default. The bun:sqlite test stand-in opts in
// via `PRAGMA foreign_keys = ON` in beforeEach.
//
// Deletion lifecycle: removing a folder cascades to child folders (DB FK
// `parent_folder_id` ON DELETE CASCADE) and un-files the dashboards inside
// (`dashboards.folder_id` ON DELETE SET NULL). This file does NOT cascade by
// hand — the DB does it. We still need a smoke test in `dashboard-folders.test.ts`
// to confirm the FK behavior is active in the test harness (it is gated on the
// PRAGMA, which the test setup enables).

import { failure, json } from '../lib/http';
import { requireMfaComplianceForActiveOrg } from '../auth/mfa-enforcement';
import { canView, getResourcePermission } from '../permissions';
import type { ResourcePermission, Scope } from '../permissions/types';
import type { Env, Identity } from '../types';

export type FolderScope = 'personal' | 'org';

/**
 * Maximum folder nesting depth: 1 = only root folders (no nesting allowed),
 * 3 = root + two level of sub-folders (current product decision — most
 * teams organize by a single "department / topic" level and deeper trees
 * become hard to navigate in a narrow sidebar). Raise this number alone to
 * allow deeper nesting later; the check below does not need to change.
 */
const MAX_FOLDER_DEPTH = 3;

export interface DashboardFolderRow {
  id: string;
  org_id: string;
  owner_user_id: string;
  scope: FolderScope;
  name: string;
  parent_folder_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface DashboardFolderResponse {
  id: string;
  name: string;
  scope: FolderScope;
  parentFolderId: string | null;
  ownerUserId: string;
  /**
   * Number of dashboards the requesting user can see that are filed *directly*
   * under this folder (NOT recursive). Used as the sidebar badge count. `0`
   * when the folder is empty or the user has no permission on any of its
   * dashboards.
   */
  dashboardCount: number;
  /**
   * Recursive count of all descendant folders (every depth level under this
   * folder, NOT including the folder itself). Used by the delete-confirmation
   * dialog to warn how many sub-folders a delete will cascade through.
   */
  totalDescendantFolders: number;
  /**
   * Recursive count of affected dashboards: the dashboards filed directly in
   * this folder PLUS the dashboards filed in every descendant folder at every
   * depth level. Used by the delete-confirmation dialog to warn how many
   * dashboards a delete will un-file (their `folder_id` becomes NULL, they are
   * NOT deleted — see the deletion lifecycle in the file header).
   */
  totalAffectedDashboards: number;
  createdAt: string;
  updatedAt: string;
}

interface DashboardFolderUrlContext {
  folderId: string | null;
}

/**
 * Parse `/api/dashboard-folders[/:id]` into a `{folderId}`. The folderId
 * is the trailing segment after `/dashboard-folders/`, or null when the
 * URL targets the collection root.
 */
export function parseDashboardFolderUrl(url: URL): DashboardFolderUrlContext | null {
  const segments = url.pathname.split('/').filter(Boolean);
  // Org-level shape: api / dashboard-folders [/ :id]
  if (segments.length < 2 || segments.length > 3) return null;
  if (segments[0] !== 'api' || segments[1] !== 'dashboard-folders') return null;
  return {
    folderId: segments.length === 3 ? decodeURIComponent(segments[2]) : null
  };
}

/**
 * Entry point used by the worker router in `src/index.ts`. Dispatches to the
 * matching handler. Returns 405 for unsupported method / URL combos (e.g.
 * PUT on a folder, or unknown suffix).
 */
export async function handleDashboardFolders(
  env: Env,
  ctx: Identity,
  request: Request,
  url: URL
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  const parsed = parseDashboardFolderUrl(url);
  if (!parsed) return failure('Unsupported dashboard-folders operation.', 405);

  if (request.method === 'GET' && !parsed.folderId) return listFolders(env, ctx);
  if (request.method === 'POST' && !parsed.folderId) return createFolder(env, ctx, request);
  if (request.method === 'PATCH' && parsed.folderId) return updateFolder(env, ctx, parsed.folderId, request);
  if (request.method === 'DELETE' && parsed.folderId) return deleteFolder(env, ctx, parsed.folderId);
  return failure('Unsupported dashboard-folders operation.', 405);
}

// -----------------------------------------------------------------------------
// Shared helpers
// -----------------------------------------------------------------------------

/**
 * Load a folder row scoped to the org. Returns null when the folder does
 * not exist OR belongs to a different org. Centralizes the scoping check
 * so the handlers stay readable.
 */
async function loadFolder(
  env: Env,
  orgId: string,
  folderId: string
): Promise<DashboardFolderRow | null> {
  return env.DB.prepare(
    `SELECT id, org_id, owner_user_id, scope, name, parent_folder_id, created_at, updated_at
       FROM dashboard_folders
      WHERE id = ? AND org_id = ?
      LIMIT 1`
  )
    .bind(folderId, orgId)
    .first<DashboardFolderRow>();
}

/**
 * Walk up the `parent_folder_id` chain starting at `startId` and return
 * `true` if `targetId` is encountered. Used to guard `PATCH` re-parent
 * moves from creating a folder cycle (e.g. A → B → C, then setting A's
 * parent to C would form A → C → B → A).
 *
 * The walk is bounded by `MAX_ANCESTOR_HOPS` to guarantee termination even
 * if the data itself is already cyclic (the schema does not prevent a
 * pre-existing cycle because `parent_folder_id` is a self-FK without a
 * `CHECK` against cycles). If the cap is hit without finding `targetId`
 * we still return `true` — at that point we cannot prove the move is safe
 * and the conservative answer is to refuse it.
 */
const MAX_ANCESTOR_HOPS = 50;

async function isAncestorOf(
  env: Env,
  ancestorId: string,
  startId: string
): Promise<boolean> {
  if (ancestorId === startId) return true;
  let cursor: string | null = startId;
  let hops = 0;
  while (cursor !== null) {
    const row: { parentFolderId: string | null } | null = await env.DB.prepare(
      'SELECT parent_folder_id AS parentFolderId FROM dashboard_folders WHERE id = ?'
    )
      .bind(cursor)
      .first<{ parentFolderId: string | null }>();
    const parent: string | null = row?.parentFolderId ?? null;
    if (parent === null) return false;
    if (parent === ancestorId) return true;
    if (++hops > MAX_ANCESTOR_HOPS) {
      // Either a pre-existing cycle in the data, or a legitimate chain
      // deeper than our guard rail. Either way, refuse the move to stay
      // safe — the caller will surface a clear error.
      return true;
    }
    cursor = parent;
  }
  return false;
}

/**
 * Walk up the `parent_folder_id` chain starting at `folderId` and return the
 * depth of that folder where the root (no parent) is depth 1. Used for the
 * `MAX_FOLDER_DEPTH` nesting check.
 *
 * Bounded by `MAX_ANCESTOR_HOPS` (same cap as `isAncestorOf`) to guarantee
 * termination even if the data is already cyclic — in that pathological case
 * we return the worst-case `MAX_ANCESTOR_HOPS + 1` rather than looping forever.
 */
async function computeFolderDepth(env: Env, folderId: string): Promise<number> {
  let cursor: string | null = folderId;
  let depth = 1;
  let hops = 0;
  while (cursor !== null) {
    const row: { parentFolderId: string | null } | null = await env.DB.prepare(
      'SELECT parent_folder_id AS parentFolderId FROM dashboard_folders WHERE id = ?'
    )
      .bind(cursor)
      .first<{ parentFolderId: string | null }>();
    const parent: string | null = row?.parentFolderId ?? null;
    if (parent === null) return depth;
    depth += 1;
    if (++hops > MAX_ANCESTOR_HOPS) return depth;
    cursor = parent;
  }
  return depth;
}

/**
 * Return the maximum depth (in levels) of the subtree rooted at `folderId`,
 * counting the root folder itself as 1. A folder with no children has a
 * subtree max depth of 1. Used (together with `computeFolderDepth`) to decide
 * whether re-parenting a folder would push any descendant past
 * `MAX_FOLDER_DEPTH`.
 *
 * Bounded by `MAX_ANCESTOR_HOPS` hops across the whole tree traversal to
 * guarantee termination even in the presence of pre-existing cycles.
 */
async function getFolderSubtreeMaxDepth(env: Env, folderId: string): Promise<number> {
  let maxDepth = 0;
  let visited = 0;
  const stack: Array<{ id: string; depth: number }> = [{ id: folderId, depth: 1 }];
  while (stack.length > 0) {
    const { id, depth } = stack.pop()!;
    if (depth > maxDepth) maxDepth = depth;
    if (++visited > MAX_ANCESTOR_HOPS * 100) return maxDepth;
    const children = await env.DB.prepare(
      'SELECT id FROM dashboard_folders WHERE parent_folder_id = ? AND org_id = (SELECT org_id FROM dashboard_folders WHERE id = ?)'
    )
      .bind(id, id)
      .all<{ id: string }>();
    for (const child of children.results) {
      stack.push({ id: child.id, depth: depth + 1 });
    }
  }
  return maxDepth;
}

function toFolderResponse(
  row: DashboardFolderRow,
  dashboardCount: number,
  totalDescendantFolders: number,
  totalAffectedDashboards: number
): DashboardFolderResponse {
  return {
    id: row.id,
    name: row.name,
    scope: row.scope,
    parentFolderId: row.parent_folder_id,
    ownerUserId: row.owner_user_id,
    dashboardCount,
    totalDescendantFolders,
    totalAffectedDashboards,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

/**
 * Compute the per-folder visible dashboard count for the requesting user.
 * "Visible" means the same `canView` rule the list endpoint applies to
 * dashboard rows. We pull every candidate dashboard + matching permission row
 * in two batched queries (one for dashboards with `folder_id IN (...)`, one
 * for the matching `resource_permissions` rows) and then filter in JS. This
 * mirrors the Batch 4 listDashboards pattern (over-fetch, filter in code) so
 * no sharing matching stays in SQL and substring boundary bugs cannot
 * leak rows.
 *
 * `folder_ids` may be empty (returns an empty map). Scoping is org-wide:
 * folder ids are UUIDs, so `(org_id, folder_id)` is already precise --
 * no project filter (workspace flattening: the project layer is gone).
 */
async function computeVisibleDashboardCounts(
  env: Env,
  ctx: Identity,
  orgId: string,
  folderIds: string[]
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (folderIds.length === 0) return counts;

  const placeholders = folderIds.map(() => '?').join(',');
  const dashRows = await env.DB.prepare(
    `SELECT id, folder_id AS folderId
       FROM dashboards
      WHERE org_id = ? AND folder_id IN (${placeholders})`
  )
    .bind(orgId, ...folderIds)
    .all<{ id: string; folderId: string }>();

  if (dashRows.results.length === 0) return counts;

  const dashIds = dashRows.results.map((d) => d.id);
  const dashPlaceholders = dashIds.map(() => '?').join(',');
  const rpRows = await env.DB.prepare(
    `SELECT id, resource_id AS resourceId, org_id AS orgId, owner_user_id AS ownerUserId,
            scope,
            shared_with_users AS sharedWithUsersRaw,
            promoted_by AS promotedBy, promoted_at AS promotedAt,
            created_at AS createdAt, updated_at AS updatedAt
       FROM resource_permissions
      WHERE resource_type = 'dashboard' AND resource_id IN (${dashPlaceholders})`
  )
    .bind(...dashIds)
    .all<{
      id: string;
      resourceId: string;
      orgId: string;
      ownerUserId: string;
      scope: string;
      sharedWithUsersRaw: string;
      promotedBy: string | null;
      promotedAt: string | null;
      createdAt: string;
      updatedAt: string;
    }>();

  // Index permission rows by resourceId. Rows without a permission record
  // fall back to owner-only visibility (the same fallback `listDashboards`
  // uses in dashboard.ts — keep the two in sync).
  const rpByResource = new Map<string, ResourcePermission>();
  for (const row of rpRows.results) {
    rpByResource.set(row.resourceId, {
      id: row.id,
      resourceType: 'dashboard',
      resourceId: row.resourceId,
      orgId: row.orgId,
      ownerUserId: row.ownerUserId,
      scope: row.scope as Scope,
      sharedWithUsers: safeParseJsonArray(row.sharedWithUsersRaw),
      promotedBy: row.promotedBy,
      promotedAt: row.promotedAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt
    });
  }

  const view = await buildFolderViewContext(env, ctx, orgId);
  for (const dash of dashRows.results) {
    const rp = rpByResource.get(dash.id);
    let visible: boolean;
    if (!rp) {
      // Fall back to dashboards.user_id when no resource_permissions row
      // exists. We pull user_id inline to avoid an extra round trip.
      const ownerRow = await env.DB.prepare('SELECT user_id AS userId FROM dashboards WHERE id = ?')
        .bind(dash.id)
        .first<{ userId: string }>();
      visible = ownerRow?.userId === ctx.sub;
    } else {
      visible = canView(view, rp);
    }
    if (visible) {
      counts.set(dash.folderId, (counts.get(dash.folderId) ?? 0) + 1);
    }
  }
  return counts;
}

/**
 * Build a `ViewContext` for `canView` once per request and reuse it across
 * every folder's dashboard count. Mirrors `buildViewContext` in
 * `src/api/dashboard.ts`.
 */
async function buildFolderViewContext(_env: Env, ctx: Identity, _orgId: string) {
  return {
    identity: {
      sub: ctx.sub,
      orgId: ctx.orgId,
      organizationRole: ctx.organizationRole,
      platformRole: ctx.platformRole
    }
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

// -----------------------------------------------------------------------------
// Handlers
// -----------------------------------------------------------------------------

async function listFolders(env: Env, ctx: Identity): Promise<Response> {
  const orgId = ctx.organizationId ?? ctx.orgId;

  // Any org member can browse the folder tree; whether they can see any
  // *dashboard* inside it is still governed entirely by canView, same as
  // listDashboards/listModels already do.
  // Personal folders: only the current user's own. Org folders: ALL of
  // them — the permission filter happens later on the dashboard list, not
  // here on the folder metadata.
  const rows = await env.DB.prepare(
    `SELECT id, org_id, owner_user_id, scope, name, parent_folder_id, created_at, updated_at
       FROM dashboard_folders
      WHERE org_id = ?
        AND (scope = 'org' OR (scope = 'personal' AND owner_user_id = ?))
      ORDER BY scope ASC, name ASC, created_at ASC`
  )
    .bind(orgId, ctx.sub)
    .all<DashboardFolderRow>();

  const folderIds = rows.results.map((r) => r.id);
  const countByFolder = await computeVisibleDashboardCounts(env, ctx, orgId, folderIds);

  // Build an in-memory tree index (parent → children) so we can roll up the
  // recursive aggregates (totalDescendantFolders / totalAffectedDashboards)
  // without any extra SQL. Both roll-ups are computed against the *visible*
  // dashboard count already returned by computeVisibleDashboardCounts, so the
  // numbers stay consistent with the direct `dashboardCount` badge.
  const childrenByParent = new Map<string | null, DashboardFolderRow[]>();
  for (const r of rows.results) {
    const key = r.parent_folder_id;
    if (!childrenByParent.has(key)) childrenByParent.set(key, []);
    childrenByParent.get(key)!.push(r);
  }

  function descendantFolderCount(folderId: string): number {
    const children = childrenByParent.get(folderId) ?? [];
    let total = children.length;
    for (const c of children) total += descendantFolderCount(c.id);
    return total;
  }

  function affectedDashboardCount(folderId: string): number {
    const direct = countByFolder.get(folderId) ?? 0;
    let total = direct;
    for (const c of childrenByParent.get(folderId) ?? []) {
      total += affectedDashboardCount(c.id);
    }
    return total;
  }

  return json({
    success: true,
    data: rows.results.map((r) =>
      toFolderResponse(
        r,
        countByFolder.get(r.id) ?? 0,
        descendantFolderCount(r.id),
        affectedDashboardCount(r.id)
      )
    )
  });
}

interface CreateFolderBody {
  name?: string;
  scope?: string;
  parentFolderId?: string | null;
}

async function createFolder(
  env: Env,
  ctx: Identity,
  request: Request
): Promise<Response> {
  const orgId = ctx.organizationId ?? ctx.orgId;

  let body: CreateFolderBody;
  try {
    body = (await request.json()) as CreateFolderBody;
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }

  const name = body.name?.trim();
  if (!name) return failure('name is required.', 400);
  if (name.length > 200) return failure('name must be 200 characters or fewer.', 400);

  // Scope is optional. We no longer create `personal` folders — visibility is
  // owned exclusively by `resource_permissions.scope` on each dashboard (see
  // batch-1 design invariant #1 and batch-3a §1). Passing `personal` is
  // rejected; omitting it (or passing `org`, or the legacy `project` the
  // old console sends via the proxy path) creates an org-level folder.
  const rawScope = body.scope;
  if (rawScope !== undefined && rawScope !== null && rawScope !== '') {
    if (rawScope !== 'org' && rawScope !== 'project') {
      return failure(
        'Personal folders are no longer a folder type — mark individual dashboards as personal scope instead.',
        400
      );
    }
  }
  const scope: FolderScope = 'org';

  const parentFolderId = typeof body.parentFolderId === 'string' && body.parentFolderId.trim() ? body.parentFolderId.trim() : null;
  let parent: DashboardFolderRow | null = null;
  if (parentFolderId) {
    parent = await loadFolder(env, orgId, parentFolderId);
    if (!parent) {
      return failure('Parent folder not found in this organization.', 404);
    }
    // Folder nesting depth check: the new child would sit one level below
    // `parent`. Root (no parent) is depth 1, so a child of a depth-D parent is
    // depth D+1. Reject when that exceeds MAX_FOLDER_DEPTH.
    const parentDepth = await computeFolderDepth(env, parent.id);
    if (parentDepth + 1 > MAX_FOLDER_DEPTH) {
      return failure(`Folder nesting is limited to ${MAX_FOLDER_DEPTH} levels.`, 400);
    }
    // A personal-scope parent can only be nested under by its own owner
    // (spec §2.2). With personal folders no longer creatable this branch is
    // mostly defensive against historical `personal` rows, but the guard is
    // still correct and cheap.
    if (parent.scope === 'personal' && parent.owner_user_id !== ctx.sub) {
      return failure('You cannot create a folder under another user\'s personal folder.', 403);
    }
  }

  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO dashboard_folders
       (id, org_id, owner_user_id, scope, name, parent_folder_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(id, orgId, ctx.sub, scope, name, parentFolderId, now, now)
    .run();

  const created = await loadFolder(env, orgId, id);
  if (!created) return failure('Failed to load newly created folder.', 500);
  // A freshly created folder has no descendants and 0 affected dashboards yet.
  return json({ success: true, data: toFolderResponse(created, 0, 0, 0) }, 201);
}

interface UpdateFolderBody {
  name?: string;
  parentFolderId?: string | null;
  scope?: string;
}

async function updateFolder(
  env: Env,
  ctx: Identity,
  folderId: string,
  request: Request
): Promise<Response> {
  const orgId = ctx.organizationId ?? ctx.orgId;

  const folder = await loadFolder(env, orgId, folderId);
  if (!folder) return failure('Folder not found.', 404);

  // Authz (docs §2 / §4):
  //   - personal folder: only the owner may rename / move
  //   - project folder: any org member may modify it — `loadFolderInProject`
  //     above already confirmed the folder (and its project) exists in this
  //     org, and project membership is no longer a separate gate on top of
  //     that.
  if (folder.scope === 'personal' && folder.owner_user_id !== ctx.sub) {
    return failure('Only the owner can modify a personal folder.', 403);
  }

  let body: UpdateFolderBody;
  try {
    body = (await request.json()) as UpdateFolderBody;
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }

  // Spec §2.3: scope changes are rejected. They are a no-op for visibility
  // anyway (resource_permissions controls scope, not folders), and silently
  // accepting them would be misleading — refuse with an explicit error.
  if (body.scope !== undefined && body.scope !== folder.scope) {
    return failure(
      `Folder scope cannot be changed (current scope: "${folder.scope}"). Delete the folder and create a new one if you need a different scope.`,
      400
    );
  }

  const updates: { sql: string; bind: unknown[] }[] = [];
  const newName = typeof body.name === 'string' ? body.name.trim() : null;
  if (newName !== null) {
    if (!newName) return failure('name cannot be empty.', 400);
    if (newName.length > 200) return failure('name must be 200 characters or fewer.', 400);
    updates.push({ sql: 'name = ?', bind: [newName] });
  }

  let newParentFolderId: string | null | undefined = undefined;
  if (body.parentFolderId !== undefined) {
    newParentFolderId = typeof body.parentFolderId === 'string' && body.parentFolderId.trim() ? body.parentFolderId.trim() : null;
    if (newParentFolderId === folder.id) {
      return failure('A folder cannot be its own parent.', 400);
    }
    if (newParentFolderId !== null) {
      const parent = await loadFolder(env, orgId, newParentFolderId);
      if (!parent) return failure('New parent folder not found in this organization.', 404);
      // Same rule as create: cannot move under another user's personal folder.
      if (parent.scope === 'personal' && parent.owner_user_id !== ctx.sub) {
        return failure('You cannot move this folder under another user\'s personal folder.', 403);
      }
      // Cycle guard (spec §2.3 follow-up): setting `folder.parent_folder_id`
      // to a descendant of `folder` would create a cycle. Walk the new
      // parent's ancestor chain; if we hit `folder.id` (or hit the bounded
      // cap on a pre-existing cyclic data set), refuse the move.
      if (await isAncestorOf(env, folder.id, newParentFolderId)) {
        return failure('Cannot move a folder into its own descendant.', 400);
      }
      // Depth guard: after the move, `folder` would sit one level below the
      // new parent. Reject if that exceeds MAX_FOLDER_DEPTH.
      const newParentDepth = await computeFolderDepth(env, newParentFolderId);
      const newSelfDepth = newParentDepth + 1;
      if (newSelfDepth > MAX_FOLDER_DEPTH) {
        return failure(`Folder nesting is limited to ${MAX_FOLDER_DEPTH} levels.`, 400);
      }
      // Subtree guard: this folder may itself contain descendants. If its
      // subtree (max depth) plus the new depth would exceed MAX_FOLDER_DEPTH
      // anywhere, reject. Computed generically from the actual subtree depth
      // so it stays correct if MAX_FOLDER_DEPTH is later raised above 2.
      const subtreeMaxDepth = await getFolderSubtreeMaxDepth(env, folder.id);
      if (newSelfDepth + (subtreeMaxDepth - 1) > MAX_FOLDER_DEPTH) {
        return failure(`Folder nesting is limited to ${MAX_FOLDER_DEPTH} levels.`, 400);
      }
    }
    updates.push({ sql: 'parent_folder_id = ?', bind: [newParentFolderId] });
  }

  if (updates.length === 0) {
    return failure('No supported fields to update (name, parentFolderId).', 400);
  }

  const now = new Date().toISOString();
  updates.push({ sql: 'updated_at = ?', bind: [now] });

  const setClause = updates.map((u) => u.sql).join(', ');
  const bindValues = updates.flatMap((u) => u.bind);
  await env.DB.prepare(
    `UPDATE dashboard_folders SET ${setClause} WHERE id = ? AND org_id = ?`
  )
    .bind(...bindValues, folderId, orgId)
    .run();

  const updated = await loadFolder(env, orgId, folderId);
  if (!updated) return failure('Failed to load updated folder.', 500);
  // dashboardCount is a list-only field; for PATCH we just re-use the
  // current count to avoid a second round trip. UI can re-list to refresh.
  // The recursive aggregates are also list-only; pass 0 here.
  const counts = await computeVisibleDashboardCounts(env, ctx, orgId, [updated.id]);
  return json({ success: true, data: toFolderResponse(updated, counts.get(updated.id) ?? 0, 0, 0) });
}

async function deleteFolder(env: Env, ctx: Identity, folderId: string): Promise<Response> {
  const orgId = ctx.organizationId ?? ctx.orgId;

  const folder = await loadFolder(env, orgId, folderId);
  if (!folder) return failure('Folder not found.', 404);

  // docs §2 / §4: personal folder stays owner-only; an org folder is
  // deletable by any org member now that `loadFolder` above already
  // confirmed it exists in this org.
  if (folder.scope === 'personal' && folder.owner_user_id !== ctx.sub) {
    return failure('Only the owner can delete a personal folder.', 403);
  }

  // The DB takes care of the rest:
  //   - `parent_folder_id` ON DELETE CASCADE: child folders are removed
  //   - `dashboards.folder_id` ON DELETE SET NULL: dashboards inside the
  //     folder (and any child folder) are un-filed, never deleted
  // We add a final assertion in the test to confirm both behaviors.
  await env.DB.prepare('DELETE FROM dashboard_folders WHERE id = ? AND org_id = ?')
    .bind(folderId, orgId)
    .run();

  return json({ success: true });
}

// -----------------------------------------------------------------------------
// Exports reused by the dashboard.ts extensions
// -----------------------------------------------------------------------------

/**
 * Validate a `folderId` (the body field of `POST /api/dashboards` and
 * `PATCH /api/dashboards/:id/move`) and return the row, or a failure Response
 * when the folder cannot accept the dashboard. Centralizes the personal-
 * folder-owner rule so the dashboard handler does not duplicate it.
 *
 * Workspace flattening: folders are org-scoped -- the folder only needs
 * to be in the caller's org.
 *
 * Returns `{ folder: DashboardFolderRow }` on success or `{ response: Response }`
 * on rejection. Caller pattern:
 *   const resolved = await resolveFolderForDashboard(env, ctx, folderId);
 *   if ('response' in resolved) return resolved.response;
 *   const folder = resolved.folder;
 */
export async function resolveFolderForDashboard(
  env: Env,
  ctx: Identity,
  folderId: string | null
): Promise<{ folder: DashboardFolderRow | null } | { response: Response }> {
  if (folderId === null) return { folder: null };
  const orgId = ctx.organizationId ?? ctx.orgId;
  const folder = await loadFolder(env, orgId, folderId);
  if (!folder) {
    return { response: failure('Folder not found in this organization.', 404) };
  }
  // Personal folder must belong to the current user. Project folder is open
  // to any project member (file into a project folder is a normal "where do
  // I save this" action, not a permission escalation).
  if (folder.scope === 'personal' && folder.owner_user_id !== ctx.sub) {
    return { response: failure('You cannot file a dashboard into another user\'s personal folder.', 403) };
  }
  return { folder };
}
