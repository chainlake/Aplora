import { failure, json } from '../lib/http';
import { uploadOwnerOrgIds } from './upload-scope';
import type { Env, Identity } from '../types';

// Volume folders — logical organization of Volume files.
//
// Physical storage is untouched: MinIO keys stay flat and every existing
// reader (uploads-query, table slugs, derived keys) keeps working. Folders
// only group agent_uploads rows via folder_id (NULL = Volume root).
// Paths are materialized (`/Marketing/Reports`) and UNIQUE per org so tree
// building is a single ordered query; rename cascades descendant paths in
// code. Delete requires an empty folder (409 otherwise) — files are never
// cascade-deleted by a folder operation.

const MAX_FOLDER_NAME = 100;
const MAX_FOLDERS_PER_ORG = 500;
const MAX_MOVE_FILES = 50;

export interface VolumeFolder {
  id: string;
  parentId: string | null;
  name: string;
  path: string;
  createdAt: string;
  updatedAt: string;
}

function activeOrg(ctx: Identity): string {
  return ctx.organizationId ?? ctx.orgId;
}

function cleanFolderName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.trim().replace(/\s+/g, ' ');
  if (!name || name.length > MAX_FOLDER_NAME) return null;
  if (name === '.' || name === '..' || name.includes('/') || name.includes('\\')) return null;
  return name;
}

async function loadFolder(env: Env, orgId: string, folderId: string): Promise<VolumeFolder | null> {
  return env.DB.prepare('SELECT id, parent_id AS parentId, name, path, created_at AS createdAt, updated_at AS updatedAt FROM volume_folders WHERE id = ? AND org_id = ? LIMIT 1')
    .bind(folderId, orgId)
    .first<VolumeFolder>();
}

function childPath(parentPath: string | null, name: string): string {
  return parentPath ? `${parentPath}/${name}` : `/${name}`;
}

/** GET /api/volumes/folders — flat ordered list; the console builds the tree. */
export async function listVolumeFolders(env: Env, ctx: Identity): Promise<Response> {
  const orgId = activeOrg(ctx);
  const rows = await env.DB.prepare(
    'SELECT id, parent_id AS parentId, name, path, created_at AS createdAt, updated_at AS updatedAt FROM volume_folders WHERE org_id = ? ORDER BY path'
  )
    .bind(orgId)
    .all<VolumeFolder>();
  const counts = await env.DB.prepare(
    'SELECT folder_id AS folderId, COUNT(*) AS fileCount FROM agent_uploads WHERE org_id IN (?, ?) AND user_id = ? AND folder_id IS NOT NULL AND superseded_by IS NULL AND (expires_at > ? OR is_ephemeral = 0) GROUP BY folder_id'
  )
    .bind(...uploadOwnerOrgIds(ctx), ctx.sub, new Date().toISOString())
    .all<{ folderId: string; fileCount: number }>();
  const countByFolder = new Map(counts.results.map((row) => [row.folderId, row.fileCount]));
  return json({
    success: true,
    data: {
      folders: rows.results.map((folder) => ({ ...folder, fileCount: countByFolder.get(folder.id) ?? 0 }))
    }
  });
}

/** POST /api/volumes/folders {name, parentId?} */
export async function createVolumeFolder(env: Env, ctx: Identity, request: Request): Promise<Response> {
  const orgId = activeOrg(ctx);
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const name = cleanFolderName(body?.name);
  if (!name) return failure('A folder name up to 100 characters without slashes is required.', 400);
  let parent: VolumeFolder | null = null;
  if (body?.parentId !== undefined && body?.parentId !== null) {
    if (typeof body.parentId !== 'string' || !body.parentId) return failure('Invalid parent folder.', 400);
    parent = await loadFolder(env, orgId, body.parentId);
    if (!parent) return failure('Parent folder not found.', 404);
  }
  const existing = await env.DB.prepare('SELECT COUNT(*) AS n FROM volume_folders WHERE org_id = ?')
    .bind(orgId)
    .first<{ n: number }>();
  if ((existing?.n ?? 0) >= MAX_FOLDERS_PER_ORG) {
    return failure(`At most ${MAX_FOLDERS_PER_ORG} folders per workspace.`, 409);
  }
  const path = childPath(parent?.path ?? null, name);
  const clash = await env.DB.prepare('SELECT id FROM volume_folders WHERE org_id = ? AND path = ? LIMIT 1')
    .bind(orgId, path)
    .first<{ id: string }>();
  if (clash) return failure('A folder with that name already exists here.', 409);
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO volume_folders (id, org_id, parent_id, name, path, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(id, orgId, parent?.id ?? null, name, path, ctx.sub, now, now)
    .run();
  return json({ success: true, data: { folder: { id, parentId: parent?.id ?? null, name, path, createdAt: now, updatedAt: now, fileCount: 0 } } }, 201);
}

/** PATCH /api/volumes/folders/:id {name?} — rename (cascades child paths). */
export async function renameVolumeFolder(
  env: Env,
  ctx: Identity,
  folderId: string,
  request: Request
): Promise<Response> {
  const orgId = activeOrg(ctx);
  const folder = await loadFolder(env, orgId, folderId);
  if (!folder) return failure('Folder not found.', 404);
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const name = cleanFolderName(body?.name);
  if (!name) return failure('A folder name up to 100 characters without slashes is required.', 400);
  if (name === folder.name) {
    return json({ success: true, data: { folder: { ...folder, fileCount: 0 } } });
  }
  const parentPath = folder.path.includes('/') && folder.path.lastIndexOf('/') > 0
    ? folder.path.slice(0, folder.path.lastIndexOf('/'))
    : null;
  const nextPath = childPath(parentPath, name);
  const clash = await env.DB.prepare('SELECT id FROM volume_folders WHERE org_id = ? AND path = ? AND id <> ? LIMIT 1')
    .bind(orgId, nextPath, folderId)
    .first<{ id: string }>();
  if (clash) return failure('A folder with that name already exists here.', 409);
  const now = new Date().toISOString();
  await env.DB.prepare('UPDATE volume_folders SET name = ?, path = ?, updated_at = ? WHERE id = ? AND org_id = ?')
    .bind(name, nextPath, now, folderId, orgId)
    .run();
  // Cascade the materialized path to every descendant.
  const descendants = await env.DB.prepare('SELECT id, path FROM volume_folders WHERE org_id = ? AND path LIKE ?')
    .bind(orgId, `${folder.path}/%`)
    .all<{ id: string; path: string }>();
  for (const child of descendants.results) {
    await env.DB.prepare('UPDATE volume_folders SET path = ?, updated_at = ? WHERE id = ?')
      .bind(nextPath + child.path.slice(folder.path.length), now, child.id)
      .run();
  }
  return json({
    success: true,
    data: { folder: { ...folder, name, path: nextPath, updatedAt: now } }
  });
}

/** DELETE /api/volumes/folders/:id — only when empty (no files, no children). */
export async function deleteVolumeFolder(env: Env, ctx: Identity, folderId: string): Promise<Response> {
  const orgId = activeOrg(ctx);
  const folder = await loadFolder(env, orgId, folderId);
  if (!folder) return failure('Folder not found.', 404);
  const child = await env.DB.prepare('SELECT id FROM volume_folders WHERE org_id = ? AND parent_id = ? LIMIT 1')
    .bind(orgId, folderId)
    .first<{ id: string }>();
  if (child) return failure('The folder is not empty: it still contains folders.', 409);
  const file = await env.DB.prepare(
    'SELECT id FROM agent_uploads WHERE org_id IN (?, ?) AND user_id = ? AND folder_id = ? AND superseded_by IS NULL AND (expires_at > ? OR is_ephemeral = 0) LIMIT 1'
  )
    .bind(...uploadOwnerOrgIds(ctx), ctx.sub, folderId, new Date().toISOString())
    .first<{ id: string }>();
  if (file) return failure('The folder is not empty: move or delete its files first.', 409);
  await env.DB.prepare('DELETE FROM volume_folders WHERE id = ? AND org_id = ?').bind(folderId, orgId).run();
  return json({ success: true, data: { deleted: true } });
}

/** POST /api/volumes/files/move {ids[], folderId|null} */
export async function moveVolumeFiles(env: Env, ctx: Identity, request: Request): Promise<Response> {
  const orgId = activeOrg(ctx);
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const ids = Array.isArray(body?.ids)
    ? (body.ids as unknown[]).filter((id): id is string => typeof id === 'string' && id.length > 0).slice(0, MAX_MOVE_FILES)
    : [];
  if (ids.length === 0) return failure('Expected {ids: string[], folderId}.', 400);
  let folderId: string | null = null;
  if (body?.folderId !== undefined && body?.folderId !== null) {
    if (typeof body.folderId !== 'string' || !body.folderId) return failure('Invalid folder.', 400);
    const folder = await loadFolder(env, orgId, body.folderId);
    if (!folder) return failure('Folder not found.', 404);
    folderId = folder.id;
  }
  const now = new Date().toISOString();
  let moved = 0;
  for (const id of ids) {
    const owned = await env.DB.prepare(
      'SELECT id FROM agent_uploads WHERE id = ? AND org_id IN (?, ?) AND user_id = ? AND superseded_by IS NULL'
    )
      .bind(id, ...uploadOwnerOrgIds(ctx), ctx.sub)
      .first<{ id: string }>();
    if (!owned) continue;
    await env.DB.prepare('UPDATE agent_uploads SET folder_id = ? WHERE id = ?').bind(folderId, id).run();
    moved += 1;
  }
  return json({ success: true, data: { moved, requested: ids.length, folderId } });
}

export async function handleVolumes(env: Env, ctx: Identity, request: Request, url: URL): Promise<Response> {
  if (url.pathname === '/api/volumes/folders') {
    if (request.method === 'GET') return listVolumeFolders(env, ctx);
    if (request.method === 'POST') return createVolumeFolder(env, ctx, request);
    return failure('Method not allowed.', 405);
  }
  const folderMatch = url.pathname.match(/^\/api\/volumes\/folders\/([^/]+)$/);
  if (folderMatch) {
    const folderId = decodeURIComponent(folderMatch[1]);
    if (request.method === 'PATCH') return renameVolumeFolder(env, ctx, folderId, request);
    if (request.method === 'DELETE') return deleteVolumeFolder(env, ctx, folderId);
    return failure('Method not allowed.', 405);
  }
  if (url.pathname === '/api/volumes/files/move' && request.method === 'POST') {
    return moveVolumeFiles(env, ctx, request);
  }
  return failure('Gateway endpoint not found.', 404);
}
