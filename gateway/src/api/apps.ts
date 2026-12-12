// Unified App artifact — Batch App-1 (REST).
//
// Every visual result of a chat turn (chart, dashboard, or freeform custom
// app) is persisted as an `apps` row; full spec snapshots live in
// `app_versions`. History is never rewritten: publish/rollback create a NEW
// version row (same semantics as dashboard_versions). Visibility is owned
// by `resource_permissions` (resource_type 'app') with the standard
// personal/org/platform scopes.
//
// Endpoints (all JSON):
//   GET    /api/apps                        list visible apps (newest first)
//   POST   /api/apps                        create {title, kind, spec, threadId?, scope?}
//   GET    /api/apps/:id                    get (view gate, includes draft spec)
//   PATCH  /api/apps/:id                    update draft {spec, baseVersionNo} (mutate gate, 409 on stale)
//   DELETE /api/apps/:id                    delete (mutate gate)
//   GET    /api/apps/:id/versions           version history (view gate)
//   POST   /api/apps/:id/publish            snapshot draft as new published version (mutate gate)
//   POST   /api/apps/:id/rollback           restore version as new published version + reset draft (mutate gate)
//
// Agent tools (`render_app` / `get_app_spec` / `patch_app`) reuse
// `createAppWithVersion` / `appendAppDraftVersion` below so dialogue-created
// and UI-created apps share one write path (and one audit trail).

import { failure, json } from '../lib/http';
import { requireMfaComplianceForActiveOrg } from '../auth/mfa-enforcement';
import { parseAppSpec, type AppKind, type AppSpec } from '../agents/app-spec';
import {
  canMutateResource,
  canView,
  getResourcePermission,
  upsertResourcePermission
} from '../permissions';
import { recordPermissionAudit } from '../permissions/audit-log';
import type { ResourcePermission } from '../permissions/types';
import type { Env, Identity } from '../types';

const LIST_LIMIT_DEFAULT = 50;
const LIST_LIMIT_MAX = 200;

interface AppRow {
  id: string;
  org_id: string;
  user_id: string;
  thread_id: string | null;
  title: string;
  kind: AppKind;
  status: string;
  spec_json: string;
  published_version_id: string | null;
  created_at: string;
  updated_at: string;
}

interface AppVersionRow {
  id: string;
  version_no: number;
  spec_json: string;
  state: string;
  created_by: string;
  created_at: string;
  note: string | null;
}

/** Pre-compute the actor's ViewContext for canView (same trivial shape as
 *  dashboard.ts's local helper; kept separate so either side can evolve). */
async function buildAppViewContext(_env: Env, ctx: Identity) {
  // Real org, never the synthetic personal namespace (`user:<sub>`).
  const orgId = ctx.organizationId ?? ctx.orgId;
  return {
    identity: {
      sub: ctx.sub,
      orgId,
      organizationRole: ctx.organizationRole,
      platformRole: ctx.platformRole
    }
  };
}

async function canViewApp(env: Env, ctx: Identity, rp: ResourcePermission): Promise<boolean> {
  return canView(await buildAppViewContext(env, ctx), rp);
}

export async function canMutateApp(
  _env: Env,
  ctx: Identity,
  rp: ResourcePermission
): Promise<boolean> {
  return canMutateResource(ctx, rp);
}

export async function loadVisibleApp(
  env: Env,
  ctx: Identity,
  id: string
): Promise<ResourcePermission | Response> {
  const orgId = ctx.organizationId ?? ctx.orgId;
  const rp = await getResourcePermission(env, 'app', id);
  if (!rp || rp.orgId !== orgId) return failure('App not found.', 404);
  if (!(await canViewApp(env, ctx, rp))) return failure('App not found.', 404);
  return rp;
}

async function loadAppRow(env: Env, orgId: string, id: string): Promise<AppRow | null> {
  return env.DB.prepare(
    `SELECT id, org_id, user_id, thread_id, title, kind, status, spec_json,
            published_version_id, created_at, updated_at
       FROM apps WHERE id = ? AND org_id = ? LIMIT 1`
  )
    .bind(id, orgId)
    .first<AppRow>();
}

function safeJsonParse<T>(value: string | null | undefined, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function publicApp(row: AppRow, spec: unknown, versionNo: number | null) {
  return {
    id: row.id,
    title: row.title,
    kind: row.kind,
    status: row.status,
    threadId: row.thread_id,
    createdBy: row.user_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    publishedVersionId: row.published_version_id,
    versionNo,
    spec
  };
}

async function currentVersionNo(env: Env, appId: string): Promise<number> {
  const row = await env.DB.prepare(
    'SELECT COALESCE(MAX(version_no), 0) AS maxNo FROM app_versions WHERE app_id = ?'
  )
    .bind(appId)
    .first<{ maxNo: number }>();
  return row?.maxNo ?? 0;
}

// ---------------------------------------------------------------------------
// Shared write path (REST + agent tools)
// ---------------------------------------------------------------------------

export interface CreateAppInput {
  title: string;
  kind: AppKind;
  spec: unknown;
  threadId?: string | null;
  scope?: 'personal' | 'org' | 'platform';
  note?: string | null;
}

/** Create the apps row + version_no=1 draft + permission row. Throws with a
 *  400-friendly message on invalid spec (callers map to failure()). */
export async function createAppWithVersion(
  env: Env,
  ctx: Identity,
  input: CreateAppInput
): Promise<{ id: string; versionNo: number; spec: AppSpec }> {
  const title = input.title.trim();
  if (!title) throw new Error('title is required.');
  const spec = parseAppSpec({
    ...(input.spec as Record<string, unknown>),
    kind: input.kind,
    title
  });
  const orgId = ctx.organizationId ?? ctx.orgId;
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  const versionId = crypto.randomUUID();
  const specJson = JSON.stringify(spec);
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO apps (id, org_id, user_id, thread_id, title, kind, status, spec_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?)`
    ).bind(id, orgId, ctx.sub, input.threadId ?? null, title, input.kind, specJson, now, now),
    env.DB.prepare(
      `INSERT INTO app_versions (id, app_id, version_no, spec_json, state, created_by, created_at, note)
       VALUES (?, ?, 1, ?, 'draft', ?, ?, ?)`
    ).bind(versionId, id, specJson, ctx.sub, now, input.note ?? null)
  ]);
  await upsertResourcePermission(env, {
    resourceType: 'app',
    resourceId: id,
    orgId,
    ownerUserId: ctx.sub,
    scope: input.scope ?? 'personal'
  });
  return { id, versionNo: 1, spec };
}

/** Append a new draft version + update the apps draft pointer. Throws 409-style
 *  Error('STALE:...') when baseVersionNo no longer matches the tip. */
export async function appendAppDraftVersion(
  env: Env,
  ctx: Identity,
  appId: string,
  spec: unknown,
  baseVersionNo: number,
  note?: string | null
): Promise<{ versionNo: number; parsed: AppSpec }> {
  const tip = await currentVersionNo(env, appId);
  if (tip !== baseVersionNo) {
    throw new Error(`STALE: app has version ${tip}, base was ${baseVersionNo}. Re-read and retry.`);
  }
  const row = await env.DB.prepare('SELECT kind, title FROM apps WHERE id = ?')
    .bind(appId)
    .first<{ kind: AppKind; title: string }>();
  if (!row) throw new Error('App not found.');
  const parsed = parseAppSpec({
    ...(spec as Record<string, unknown>),
    kind: row.kind,
    title: row.title
  });
  const now = new Date().toISOString();
  const versionNo = tip + 1;
  const specJson = JSON.stringify(parsed);
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO app_versions (id, app_id, version_no, spec_json, state, created_by, created_at, note)
       VALUES (?, ?, ?, ?, 'draft', ?, ?, ?)`
    ).bind(crypto.randomUUID(), appId, versionNo, specJson, ctx.sub, now, note ?? null),
    env.DB.prepare('UPDATE apps SET spec_json = ?, updated_at = ? WHERE id = ?').bind(
      specJson,
      now,
      appId
    )
  ]);
  return { versionNo, parsed };
}

/** The thread's most recently touched App (null when the thread has none).
 *  Feeds the per-turn "active app" prompt section; best-effort for callers. */
export async function loadLatestThreadApp(
  env: Env,
  orgId: string,
  threadId: string
): Promise<{ appId: string; title: string; latestVersion: number } | null> {
  const row = await env.DB.prepare(
    `SELECT a.id AS appId, a.title AS title,
            (SELECT MAX(v.version_no) FROM app_versions v WHERE v.app_id = a.id) AS latestVersion
       FROM apps a
      WHERE a.thread_id = ? AND a.org_id = ?
      ORDER BY a.updated_at DESC
      LIMIT 1`
  )
    .bind(threadId, orgId)
    .first<{ appId: string; title: string; latestVersion: number | null }>();
  if (!row) return null;
  return { appId: row.appId, title: row.title, latestVersion: row.latestVersion ?? 1 };
}

// ---------------------------------------------------------------------------
// Dispatcher
// ---------------------------------------------------------------------------

export async function handleApps(
  env: Env,
  ctx: Identity,
  request: Request,
  url: URL
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  const parts = url.pathname.split('/').filter(Boolean);
  const id = parts[2] ? decodeURIComponent(parts[2]) : undefined;
  const sub = parts[3];

  if (request.method === 'GET' && !id) return listApps(env, ctx, url);
  if (request.method === 'POST' && !id) return createApp(env, ctx, request);
  if (!id) return failure('Not found.', 404);
  if (request.method === 'GET' && !sub) return getApp(env, ctx, id);
  if (request.method === 'PATCH' && !sub) return updateApp(env, ctx, id, request);
  if (request.method === 'DELETE' && !sub) return deleteApp(env, ctx, id);
  if (request.method === 'GET' && sub === 'versions' && !parts[4])
    return listAppVersions(env, ctx, id);
  if (request.method === 'POST' && sub === 'publish' && !parts[4])
    return publishAppVersion(env, ctx, id, request);
  if (request.method === 'POST' && sub === 'rollback' && !parts[4])
    return rollbackAppVersion(env, ctx, id, request);
  return failure('Not found.', 404);
}

// ---------------------------------------------------------------------------
// List / get
// ---------------------------------------------------------------------------

async function listApps(env: Env, ctx: Identity, url: URL): Promise<Response> {
  const rawLimit = url.searchParams.get('limit');
  const limit = rawLimit === null ? LIST_LIMIT_DEFAULT : Number.parseInt(rawLimit, 10);
  if (!Number.isInteger(limit) || limit < 1 || limit > LIST_LIMIT_MAX) {
    return failure(`limit must be an integer between 1 and ${LIST_LIMIT_MAX}.`, 400);
  }
  const orgId = ctx.organizationId ?? ctx.orgId;
  // Personal rows are owner-visible; org/platform rows are visible per canView.
  // (Same shape as the dashboard list: permission row decides visibility.)
  const rows = await env.DB.prepare(
    `SELECT a.id, a.org_id, a.user_id, a.thread_id, a.title, a.kind, a.status, a.spec_json,
            a.published_version_id, a.created_at, a.updated_at,
            rp.scope AS rpScope
       FROM apps a LEFT JOIN resource_permissions rp
         ON rp.resource_type = 'app' AND rp.resource_id = a.id
      WHERE a.org_id = ? ORDER BY a.updated_at DESC LIMIT ?`
  )
    .bind(orgId, limit)
    .all<AppRow & { rpScope: string | null }>();
  const view = await buildAppViewContext(env, ctx);
  const data: unknown[] = [];
  for (const row of rows.results ?? []) {
    const rp = await getResourcePermission(env, 'app', row.id);
    if (!rp || rp.orgId !== orgId) continue;
    if (rp.ownerUserId !== ctx.sub && !(await canView(view, rp))) continue;
    data.push({
      id: row.id,
      title: row.title,
      kind: row.kind,
      status: row.status,
      threadId: row.thread_id,
      createdBy: row.user_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      publishedVersionId: row.published_version_id,
      scope: row.rpScope
    });
  }
  return json({ success: true, data });
}

async function getApp(env: Env, ctx: Identity, id: string): Promise<Response> {
  const rp = await loadVisibleApp(env, ctx, id);
  if (rp instanceof Response) return rp;
  const orgId = ctx.organizationId ?? ctx.orgId;
  const row = await loadAppRow(env, orgId, id);
  if (!row) return failure('App not found.', 404);
  const versionNo = await currentVersionNo(env, id);
  return json({ success: true, data: publicApp(row, safeJsonParse(row.spec_json, {}), versionNo) });
}

// ---------------------------------------------------------------------------
// Create / update draft / delete
// ---------------------------------------------------------------------------

const APP_SCOPES = new Set(['personal', 'org', 'platform']);

async function createApp(env: Env, ctx: Identity, request: Request): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }
  const title = typeof body.title === 'string' ? body.title : '';
  const kind = typeof body.kind === 'string' ? body.kind : '';
  if (kind !== 'chart' && kind !== 'dashboard' && kind !== 'custom') {
    return failure("kind must be one of 'chart', 'dashboard', 'custom'.", 400);
  }
  const scopeRaw = typeof body.scope === 'string' ? body.scope : 'personal';
  if (!APP_SCOPES.has(scopeRaw))
    return failure("scope must be one of 'personal', 'org', 'platform'.", 400);
  const threadId = typeof body.threadId === 'string' && body.threadId ? body.threadId : null;
  const note =
    typeof body.note === 'string' && body.note.trim() ? body.note.trim().slice(0, 500) : null;
  try {
    const created = await createAppWithVersion(env, ctx, {
      title,
      kind,
      spec: body.spec,
      threadId,
      scope: scopeRaw as 'personal' | 'org' | 'platform',
      note
    });
    return json(
      { success: true, data: { id: created.id, versionNo: created.versionNo, spec: created.spec } },
      201
    );
  } catch (error) {
    return failure(error instanceof Error ? error.message : 'Failed to create app.', 400);
  }
}

async function updateApp(env: Env, ctx: Identity, id: string, request: Request): Promise<Response> {
  const rp = await loadVisibleApp(env, ctx, id);
  if (rp instanceof Response) return rp;
  if (!(await canMutateApp(env, ctx, rp))) {
    return failure('Only the resource owner or an org admin can edit apps.', 403);
  }
  let body: { spec?: unknown; baseVersionNo?: unknown; note?: unknown };
  try {
    body = (await request.json()) as { spec?: unknown; baseVersionNo?: unknown; note?: unknown };
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }
  if (
    typeof body.baseVersionNo !== 'number' ||
    !Number.isInteger(body.baseVersionNo) ||
    body.baseVersionNo < 1
  ) {
    return failure('baseVersionNo must be a positive integer (optimistic concurrency).', 400);
  }
  const note =
    typeof body.note === 'string' && body.note.trim() ? body.note.trim().slice(0, 500) : null;
  try {
    const { versionNo, parsed } = await appendAppDraftVersion(
      env,
      ctx,
      id,
      body.spec,
      body.baseVersionNo,
      note
    );
    return json({ success: true, data: { versionNo, spec: parsed } });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to update app.';
    if (message.startsWith('STALE:')) return failure(message.slice('STALE:'.length).trim(), 409);
    if (message === 'App not found.') return failure(message, 404);
    return failure(message, 400);
  }
}

async function deleteApp(env: Env, ctx: Identity, id: string): Promise<Response> {
  const rp = await loadVisibleApp(env, ctx, id);
  if (rp instanceof Response) return rp;
  if (!(await canMutateApp(env, ctx, rp))) {
    return failure('Only the resource owner or an org admin can delete apps.', 403);
  }
  const orgId = ctx.organizationId ?? ctx.orgId;
  // Explicit child deletes: SQLite/D1 do not enforce ON DELETE CASCADE
  // unless foreign_keys is on (same reason deleteDashboard lists its
  // child tables explicitly).
  await env.DB.batch([
    env.DB.prepare('DELETE FROM app_versions WHERE app_id = ?').bind(id),
    env.DB.prepare('DELETE FROM apps WHERE id = ? AND org_id = ?').bind(id, orgId),
    env.DB.prepare(
      "DELETE FROM resource_permissions WHERE resource_type = 'app' AND resource_id = ?"
    ).bind(id)
  ]);
  return json({ success: true, data: { id } });
}

// ---------------------------------------------------------------------------
// Versions — draft / publish (gateway canonical, mirrors dashboard Batch 4)
// ---------------------------------------------------------------------------

async function listAppVersions(env: Env, ctx: Identity, id: string): Promise<Response> {
  const rp = await loadVisibleApp(env, ctx, id);
  if (rp instanceof Response) return rp;
  const rows = await env.DB.prepare(
    `SELECT id, version_no AS versionNo, spec_json AS specJson, state,
            created_by AS createdBy, created_at AS createdAt, note
       FROM app_versions WHERE app_id = ? ORDER BY version_no DESC`
  )
    .bind(id)
    .all<
      AppVersionRow & { versionNo: number; specJson: string; createdBy: string; createdAt: string }
    >();
  const orgId = ctx.organizationId ?? ctx.orgId;
  const publishedId = (
    await env.DB.prepare('SELECT published_version_id AS v FROM apps WHERE id = ? AND org_id = ?')
      .bind(id, orgId)
      .first<{ v: string | null }>()
  )?.v;
  return json({
    success: true,
    data: (rows.results ?? []).map((row) => ({
      id: row.id,
      versionNo: row.versionNo,
      state: row.state,
      createdBy: row.createdBy,
      createdAt: row.createdAt,
      note: row.note,
      isCurrent: row.id === publishedId,
      spec: JSON.parse(row.specJson)
    }))
  });
}

/** POST /api/apps/:id/publish — snapshot the current draft as a new
 *  published version. canMutate gate (edit implies publish, Batch 4 rule);
 *  visibility elevation stays on the scope promotion flow. */
async function publishAppVersion(
  env: Env,
  ctx: Identity,
  id: string,
  request: Request
): Promise<Response> {
  const rp = await loadVisibleApp(env, ctx, id);
  if (rp instanceof Response) return rp;
  if (!(await canMutateApp(env, ctx, rp))) {
    return failure('Only the resource owner or an org admin can publish apps.', 403);
  }
  let body: { note?: unknown };
  try {
    body = (await request.json()) as { note?: unknown };
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }
  const note =
    typeof body.note === 'string' && body.note.trim() ? body.note.trim().slice(0, 500) : null;
  const orgId = ctx.organizationId ?? ctx.orgId;
  const row = await loadAppRow(env, orgId, id);
  if (!row) return failure('App not found.', 404);
  const now = new Date().toISOString();
  const versionId = crypto.randomUUID();
  const versionNo = (await currentVersionNo(env, id)) + 1;
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO app_versions (id, app_id, version_no, spec_json, state, created_by, created_at, note)
       VALUES (?, ?, ?, ?, 'published', ?, ?, ?)`
    ).bind(versionId, id, versionNo, row.spec_json, ctx.sub, now, note),
    env.DB.prepare(
      "UPDATE apps SET published_version_id = ?, status = 'published', updated_at = ? WHERE id = ? AND org_id = ?"
    ).bind(versionId, now, id, orgId)
  ]);
  await recordPermissionAudit(env, {
    orgId,
    resourceType: 'app',
    resourceId: id,
    action: 'version_published',
    actorUserId: ctx.sub,
    after: { versionNo, note }
  });
  return json({ success: true, data: { versionNo, updatedAt: now } }, 201);
}

/** POST /api/apps/:id/rollback — restore a historical version. The rollback
 *  is a NEW published version (history is never rewritten) and the draft is
 *  reset to the same spec. Same canMutate gate as publish. */
async function rollbackAppVersion(
  env: Env,
  ctx: Identity,
  id: string,
  request: Request
): Promise<Response> {
  const rp = await loadVisibleApp(env, ctx, id);
  if (rp instanceof Response) return rp;
  if (!(await canMutateApp(env, ctx, rp))) {
    return failure('Only the resource owner or an org admin can roll back apps.', 403);
  }
  let body: { versionNo?: unknown; note?: unknown };
  try {
    body = (await request.json()) as { versionNo?: unknown; note?: unknown };
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }
  if (
    typeof body.versionNo !== 'number' ||
    !Number.isInteger(body.versionNo) ||
    body.versionNo < 1
  ) {
    return failure('versionNo must be a positive integer.', 400);
  }
  const target = await env.DB.prepare(
    'SELECT spec_json AS specJson FROM app_versions WHERE app_id = ? AND version_no = ?'
  )
    .bind(id, body.versionNo)
    .first<{ specJson: string }>();
  if (!target) return failure('Version not found.', 404);
  let spec: unknown;
  try {
    spec = JSON.parse(target.specJson);
  } catch {
    return failure('Stored version spec is corrupt.', 500);
  }
  const noteRaw =
    typeof body.note === 'string' && body.note.trim() ? body.note.trim().slice(0, 500) : null;
  const note = noteRaw ?? `Rollback to v${body.versionNo}`;
  const orgId = ctx.organizationId ?? ctx.orgId;
  const now = new Date().toISOString();
  const versionId = crypto.randomUUID();
  const versionNo = (await currentVersionNo(env, id)) + 1;
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO app_versions (id, app_id, version_no, spec_json, state, created_by, created_at, note)
       VALUES (?, ?, ?, ?, 'published', ?, ?, ?)`
    ).bind(versionId, id, versionNo, target.specJson, ctx.sub, now, note),
    env.DB.prepare(
      "UPDATE apps SET spec_json = ?, published_version_id = ?, status = 'published', updated_at = ? WHERE id = ? AND org_id = ?"
    ).bind(target.specJson, versionId, now, id, orgId)
  ]);
  await recordPermissionAudit(env, {
    orgId,
    resourceType: 'app',
    resourceId: id,
    action: 'version_rolled_back',
    actorUserId: ctx.sub,
    after: { versionNo, fromVersionNo: body.versionNo, note }
  });
  return json({ success: true, data: { versionNo, spec, updatedAt: now } }, 201);
}
