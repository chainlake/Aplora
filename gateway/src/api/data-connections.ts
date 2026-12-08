import { failure, json } from '../lib/http';
import { requireMfaComplianceForActiveOrg } from '../auth/mfa-enforcement';
import {
  canMutateResource,
  getResourcePermission,
  updateScope,
  updateSharedWith,
  upsertResourcePermission,
  userCanCreateOrgLevelResource
} from '../permissions';
import { listVisibleDataConnections, type DataConnectionCandidate } from '../connectors/connector';
import { computeConnectionFingerprint } from '../connectors/connection-fingerprint';
import type { Env, Identity } from '../types';
import type { ResourcePermission } from '../permissions/types';

interface DataConnectionResponse extends DataConnectionCandidate {
  config: Record<string, unknown>;
  scope: string;
  shared_with_users: string[];
  created_by_user_id: string | null;
}

function rowToResponse(row: DataConnectionCandidate, rp: ResourcePermission | null): DataConnectionResponse {
  return {
    id: row.id,
    name: row.name,
    db_type: row.db_type,
    config_json: row.config_json,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
    config: safeParseJson(row.config_json),
    scope: rp?.scope ?? 'org',
    shared_with_users: rp?.sharedWithUsers ?? [],
    created_by_user_id: row.created_by
  };
}

function safeParseJson(value: string): Record<string, unknown> {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------------------
// Dependency-check registry (extensibility point, mirrors semantic-models.ts)
// ---------------------------------------------------------------------------

// saved_queries and semantic_models both reference a data connection by
// `data_connection_id` (a validated-at-the-API-layer reference, not a DB FK —
// see migrations 0018 and 0025). Before a connection can be deleted we must
// refuse if any dependent resource still points at it, otherwise we leave
// dangling references. Rather than hard-coding every dependent table here, we
// expose a registration point: each feature module that references connections
// registers a checker, and DELETE refuses when any checker reports references.
// This keeps the delete handler open for extension without modification
// (open/closed); new dependents simply register their own checker.

export interface DataConnectionDependentResult {
  resourceType: string;
  count: number;
}

type DataConnectionDependentChecker = (env: Env, connectionId: string) => Promise<DataConnectionDependentResult>;

const dataConnectionDependentCheckers: DataConnectionDependentChecker[] = [];

/**
 * Register a checker that reports how many resources of a given type depend on
 * a data connection. Called by saved_queries and semantic_models (and any
 * later feature that builds on data_connections). Idempotent per checker
 * instance is the caller's responsibility; this module only stores what it is
 * given.
 */
export function registerDataConnectionDependentChecker(checker: DataConnectionDependentChecker): void {
  dataConnectionDependentCheckers.push(checker);
}

/** Test-only escape hatch: forget all registered dependent checkers. */
export function __resetDataConnectionDependentCheckersForTesting(): void {
  dataConnectionDependentCheckers.length = 0;
}

/**
 * Aggregate dependent counts across all registered checkers. Returns the total
 * and a per-type breakdown for user-facing messaging. With no registered
 * checkers (the initial state) it always reports zero dependents.
 */
export async function getDataConnectionDependents(
  env: Env,
  connectionId: string
): Promise<{ total: number; byType: DataConnectionDependentResult[] }> {
  const byType: DataConnectionDependentResult[] = [];
  for (const checker of dataConnectionDependentCheckers) {
    const result = await checker(env, connectionId);
    if (result && result.count > 0) byType.push(result);
  }
  const total = byType.reduce((sum, r) => sum + r.count, 0);
  return { total, byType };
}

export async function handleDataConnections(env: Env, ctx: Identity, request: Request, url: URL): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  if (request.method === 'GET') {
    return listConnectionsHandler(env, ctx, url);
  }
  if (request.method === 'POST') {
    return createConnectionHandler(env, ctx, request);
  }
  return failure('Method not allowed', 405);
}

async function listConnectionsHandler(env: Env, ctx: Identity, url: URL): Promise<Response> {
  // The candidate range + canView filter (including the legacy no-rows
  // fallback) lives in the shared `listVisibleDataConnections` helper in
  // connector.ts, so this list endpoint and `getDefaultConnection` can never
  // drift apart on what is visible. See connector.ts for the over-fetch
  // rationale (point-to-point sharing hits that a simple
  // SQL predicate would miss, plus universally-visible platform rows).
  const { visible, resourcePermissions } = await listVisibleDataConnections(env, ctx);

  return json({
    success: true,
    data: visible.map((row) => rowToResponse(row, resourcePermissions.get(row.id) ?? null))
  });
}

async function createConnectionHandler(env: Env, ctx: Identity, request: Request): Promise<Response> {
  // Org-Admin-only create gate (tightened from the previous "only org-level
  // scope requires an admin" rule). Data sources carry sensitive credentials,
  // so creation — at ANY scope, project or org — now requires the caller to
  // be the Org Admin of their active organization. Non-admins (including
  // Project Admins) can no longer self-serve even a project-scoped
  // connection. Reuses the exact same per-org role check as the scope-change
  // (demote/promote) paths.
  //
  // This collapses the old "create at project scope + file an org-wide
  // sharing promotion request" non-admin flow: with no non-admin creation
  // path remaining, that promotion-request branch (which lived in the
  // frontend's handleSave, not here) is dead for data_source. See the
  // delivery note — nothing to remove server-side.
  if (!(await userCanCreateOrgLevelResource(env, ctx))) {
    return failure('Only an Org Admin can create data sources in this organization.', 403);
  }

  const body = (await request.json()) as { name?: string; db_type?: string; config?: Record<string, unknown> };
  // Connections are org-level; visibility flows only through
  // resource_permissions.scope.

  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const orgId = ctx.organizationId ?? ctx.orgId;

  // Same-org duplicate guard (connection string + account). Two connections
  // under the same org with identical host/port/database/user (or path/uri for
  // file/URI connectors) are considered duplicates — we refuse creation so the
  // org doesn't accumulate redundant credentials. No DB UNIQUE constraint yet
  // (production has pre-existing duplicates), so this is the application-level
  // pre-check. Migration 0029 added the `fingerprint` column + a lookup index.
  const fingerprint = computeConnectionFingerprint(body.db_type ?? '', body.config ?? {});
  const dup = await env.DB.prepare('SELECT id, name FROM data_connections WHERE org_id = ? AND fingerprint = ? LIMIT 1')
    .bind(orgId, fingerprint)
    .first<{ id: string; name: string }>();
  if (dup) {
    return failure(
      `A connection with the same host/account already exists in this organization: "${dup.name}". Use that connection instead, or edit it if the credentials changed.`,
      409
    );
  }

  // The data_connections row and the resource_permissions row must land
  // in lockstep — Part 2.1 invariant. We write them back-to-back; D1 does
  // not give us cross-table transactions, but a failure between the two
  // statements leaves the resource_permissions missing rather than wrong,
  // which the list handler degrades gracefully on.
  await env.DB.prepare(
    'INSERT INTO data_connections (id, org_id, name, db_type, config_json, fingerprint, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  )
    .bind(id, orgId, body.name ?? '', body.db_type ?? '', JSON.stringify(body.config ?? {}), fingerprint, ctx.sub, now, now)
    .run();

  await upsertResourcePermission(env, {
    resourceType: 'data_source',
    resourceId: id,
    orgId,
    ownerUserId: ctx.sub,
    // Always org scope (Batch 5 retired `project` scope entirely --
    // docs §3.1/§7). Creation is gated to an org owner/admin above.
    scope: 'org',
    promotedBy: ctx.sub,
    promotedAt: now
  });

  return json({
    success: true,
    data: {
      id,
      name: body.name,
      db_type: body.db_type,
      config: body.config,
      created_by: ctx.sub,
      scope: 'org',
      shared_with_users: [],
      created_at: now,
      updated_at: now
    }
  }, 201);
}

// ---------------------------------------------------------------------------
// Edit: PATCH /api/data-connections/:id
// ---------------------------------------------------------------------------

/**
 * PATCH /api/data-connections/:id
 *
 * Edits a data source's `name`, `db_type`, or `config` (the connection's
 * parameters / credentials). Org Admin only — the same gate as creation
 * (`userCanCreateOrgLevelResource`). Scope is intentionally NOT editable here;
 * scope changes (project ↔ org, demote / promote) continue to use the
 * independent `POST /api/data-connections/:id/scope` (direct, admin-only) and
 * the promotion-request flows. Immutable system columns — `id`, `org_id`,
 * `project_id`, `created_by`, `created_at` — are never accepted from the
 * request body; any such keys are simply ignored, so a crafted request cannot
 * re-scope or reparent a connection to bypass the scope tightening.
 *
 * Even the original creator is denied if they are not an Org Admin (spec §3):
 * creation permission no longer belongs to their role, so neither does edit
 * permission.
 */
export async function updateConnectionHandler(
  env: Env,
  ctx: Identity,
  connectionId: string,
  request: Request
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  if (!(await userCanCreateOrgLevelResource(env, ctx))) {
    return failure('Only an Org Admin can edit data sources in this organization.', 403);
  }

  let body: { name?: unknown; db_type?: unknown; config?: unknown };
  try {
    body = (await request.json()) as { name?: unknown; db_type?: unknown; config?: unknown };
  } catch {
    return failure('Request body must be valid JSON.');
  }

  const orgId = ctx.organizationId ?? ctx.orgId;
  const existing = await env.DB.prepare(
    `SELECT id, org_id AS orgId, name, db_type, config_json AS configJson,
            created_by AS createdBy,
            created_at AS createdAt, updated_at AS updatedAt
       FROM data_connections WHERE id = ? LIMIT 1`
  )
    .bind(connectionId)
    .first<{
      id: string;
      orgId: string;
      name: string;
      db_type: string;
      configJson: string;
      createdBy: string | null;
      createdAt: string;
      updatedAt: string;
    }>();
  if (!existing || existing.orgId !== orgId) {
    return failure('Data connection not found.', 404);
  }

  // Only the three editable fields are honored; everything else in the body
  // (id, org_id, project_id, created_by, created_at, …) is ignored. Coercion
  // mirrors createConnectionHandler: a string name / db_type, and a config
  // object that is re-stringified into config_json.
  const name = typeof body.name === 'string' ? body.name : existing.name;
  const dbType = typeof body.db_type === 'string' ? body.db_type : existing.db_type;
  let configJson = existing.configJson;
  if (body.config !== undefined && body.config !== null && typeof body.config === 'object' && !Array.isArray(body.config)) {
    configJson = JSON.stringify(body.config);
  }

  // Same-org duplicate guard (connection string + account), mirroring the
  // create path. Recompute from the *effective* db_type + config (the merged
  // result of this PATCH, not the raw request body) and exclude the row being
  // edited so an edit that leaves the fingerprint unchanged saves cleanly.
  let effectiveConfig: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(configJson);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) effectiveConfig = parsed as Record<string, unknown>;
  } catch {
    effectiveConfig = {};
  }
  const fingerprint = computeConnectionFingerprint(dbType, effectiveConfig);
  const dup = await env.DB.prepare(
    'SELECT id, name FROM data_connections WHERE org_id = ? AND fingerprint = ? AND id != ? LIMIT 1'
  )
    .bind(orgId, fingerprint, connectionId)
    .first<{ id: string; name: string }>();
  if (dup) {
    return failure(
      `A connection with the same host/account already exists in this organization: "${dup.name}". Use that connection instead, or edit it if the credentials changed.`,
      409
    );
  }

  const now = new Date().toISOString();
  await env.DB.prepare(
    'UPDATE data_connections SET name = ?, db_type = ?, config_json = ?, fingerprint = ?, updated_at = ? WHERE id = ?'
  )
    .bind(name, dbType, configJson, fingerprint, now, connectionId)
    .run();

  const updated = await env.DB.prepare(
    `SELECT id, name, db_type, config_json, created_by, created_at, updated_at
       FROM data_connections WHERE id = ? LIMIT 1`
  )
    .bind(connectionId)
    .first<DataConnectionCandidate>();
  const rp = await getResourcePermission(env, 'data_source', connectionId);
  return json({ success: true, data: rowToResponse(updated!, rp) });
}

// ---------------------------------------------------------------------------
// Delete: DELETE /api/data-connections/:id (with extensible dependency check)
// ---------------------------------------------------------------------------

/**
 * DELETE /api/data-connections/:id
 *
 * Permanently removes a data source. Org Admin only — the same gate as
 * creation / edit (`userCanCreateOrgLevelResource`). Deletion touches
 * sensitive credentials and shared resources, so it requires the caller to be
 * the Org Admin of their active organization at ANY scope (project or org),
 * mirroring the create / edit rule rather than the narrower scope-change path.
 *
 * Refuses (409) while any registered dependent resource (e.g. saved_queries,
 * semantic_models) still references this connection. Both tables reference the
 * connection by `data_connection_id` as an application-validated reference, not
 * a DB FK, so we cannot rely on the database to block the delete — the checkers
 * registered by those feature modules must catch it first. With no registered
 * dependents the connection row and its `resource_permissions` row are deleted
 * in two sequential statements (no cascade in D1).
 */
export async function deleteConnectionHandler(
  env: Env,
  ctx: Identity,
  connectionId: string,
  request: Request
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  if (!(await userCanCreateOrgLevelResource(env, ctx))) {
    return failure('Only an Org Admin can delete data sources in this organization.', 403);
  }

  const orgId = ctx.organizationId ?? ctx.orgId;
  const existing = await env.DB.prepare(
    'SELECT id, org_id AS orgId FROM data_connections WHERE id = ? LIMIT 1'
  )
    .bind(connectionId)
    .first<{ id: string; orgId: string }>();
  if (!existing || existing.orgId !== orgId) {
    return failure('Data connection not found.', 404);
  }

  // Extensibility point: refuse deletion while any dependent resource still
  // references this connection. The checkers are registered by the feature
  // modules that build on data_connections; with none registered (the initial
  // state) deletion proceeds.
  const dependents = await getDataConnectionDependents(env, connectionId);
  if (dependents.total > 0) {
    const detail = dependents.byType.map((d) => `${d.count} ${d.resourceType}`).join(', ');
    return failure(
      `Cannot delete this connection: it is referenced by ${detail}. Remove those references first.`,
      409
    );
  }

  // No cascade in D1 — delete the connection row, then its permission row, in
  // two sequential statements (mirrors the semantic_models delete).
  await env.DB.prepare('DELETE FROM data_connections WHERE id = ? AND org_id = ?').bind(connectionId, orgId).run();
  await env.DB.prepare(
    "DELETE FROM resource_permissions WHERE resource_type = 'data_source' AND resource_id = ?"
  )
    .bind(connectionId)
    .run();

  return json({ success: true });
}

// ---------------------------------------------------------------------------
// Sub-resources: shared-with
// ---------------------------------------------------------------------------

/**
 * POST /api/data-connections/:id/scope
 *
 * Direct scope change for the resource's owning org. Bypasses the
 * promotion-request flow because the spec lets an org:admin perform
 * these transitions immediately: downgrade org -> personal, re-scope
 * between personal/org within the same org, etc. The frontend uses
 * this after the user has acknowledged the dependent-projects warning.
 *
 * Promoting to `platform` scope (docs/chainlake-permission-model.md
 * §3.3) is additionally gated on the caller holding the `platform_admin`
 * Zitadel Project Role -- read off `Identity.platformRole`. The role
 * is checked independently of any org membership, exactly per the
 * invariant in docs §6.4: holding `platform_admin` does not grant,
 * imply, or substitute for `org:admin`, and vice versa. A user can
 * hold both, and the two gates pass independently.
 */
export async function handleDirectScopeChange(
  env: Env,
  ctx: Identity,
  connectionId: string,
  request: Request
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  const orgId = ctx.organizationId ?? ctx.orgId;
  // Per docs §1 the only org-scoped role with administrative rights is
  // `org:admin`. `org:member` cannot directly change scope (they file
  // a promotion request instead -- see src/api/permissions.ts).
  if (ctx.organizationRole !== 'org:admin') {
    return failure('Only an org admin can perform a direct scope change.', 403);
  }
  const existing = await getResourcePermission(env, 'data_source', connectionId);
  if (!existing || existing.orgId !== orgId) return failure('Data connection not found.', 404);

  let body: { targetScope?: 'personal' | 'org' | 'platform' };
  try {
    body = (await request.json()) as { targetScope?: 'personal' | 'org' | 'platform' };
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }
  if (!body.targetScope) return failure('targetScope is required.', 400);
  if (body.targetScope === 'platform' && ctx.platformRole !== 'platform_admin') {
    return failure('Only a platform administrator can promote a resource to platform scope.', 403);
  }

  const updated = await updateScope(env, 'data_source', connectionId, {
    targetScope: body.targetScope,
    actorUserId: ctx.sub
  });
  return json({ success: true, data: updated });
}

/**
 * PATCH /api/permissions/resources/data_source/:resourceId/shared-with
 *
 * Replaces (or partially patches) the `shared_with_users` array for a data
 * source. Authorization: resource owner or Org Admin.
 */
export async function handleSharedWith(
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
    return failure('Request body must be valid JSON.');
  }

  const orgId = ctx.organizationId ?? ctx.orgId;
  const rp = await getResourcePermission(env, 'data_source', resourceId);
  if (!rp || rp.orgId !== orgId) return failure('Resource not found.', 404);

  // Authorization gate: same unified rule as every other resource type
  // (docs §3.4/§4, src/permissions/can-mutate.ts) -- this endpoint had its
  // own separate, never-migrated project_members-based check left over
  // from before that unification; replaced here as part of Batch 5
  // retiring project_members as an authorization concept entirely.
  if (!(await canMutateResource(ctx, rp))) {
    return failure('Only the resource owner or an org owner/admin can change sharing.', 403);
  }

  const updated = await updateSharedWith(env, 'data_source', resourceId, {
    users: Array.isArray(body.sharedWithUsers) ? body.sharedWithUsers : null,
    actorUserId: ctx.sub
  });

  return json({ success: true, data: updated });
}
