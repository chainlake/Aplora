import { failure, json } from '../lib/http';
import { parseSources, type SourceRef } from './datasets';
import type { Env, Identity } from '../types';

// Notebook workspace (Plan 022). Notebooks are the standalone development
// surface for data preparation pipelines: the console opens them at their
// own route, the AI Agent edits them through the notebook tools, and
// publishing still goes through the existing dataset handlers (see
// src/api/datasets.ts). This module owns CRUD over the notebook documents
// themselves — it never executes SQL and never materializes anything.

const MAX_TITLE = 160;
const MAX_DESCRIPTION = 2000;
const MAX_CELLS = 200;
const MAX_CELL_CONTENT = 100_000;
const MAX_CELLS_JSON = 400_000;

type CellKind = 'markdown' | 'sql' | 'validation' | 'output';

export interface NotebookCell {
  id: string;
  kind: CellKind;
  content: string;
  /** Optional per-cell data-source override. Null/absent means "run against
   *  the notebook's data-prep sources" (DuckDB dry-run). A connection id
   *  routes the cell to that external data connection instead. */
  connectionId?: string | null;
}

interface NotebookRow {
  id: string;
  org_id: string;
  title: string;
  description: string | null;
  cells_json: string;
  sources_json: string;
  dataset_id: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface NotebookPayload {
  id: string;
  title: string;
  description: string | null;
  cells: NotebookCell[];
  sources: SourceRef[];
  datasetId: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

function activeOrg(ctx: Identity): string {
  return ctx.organizationId ?? ctx.orgId;
}

function parseObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/** Validates a cell array. Unknown kinds and oversized payloads are rejected
 *  rather than coerced — the console and the Agent are the only writers and
 *  both must agree on the document shape. */
export function parseCells(value: unknown): NotebookCell[] | null {
  if (!Array.isArray(value)) return null;
  if (value.length > MAX_CELLS) return null;
  const cells: NotebookCell[] = [];
  const ids = new Set<string>();
  for (const item of value) {
    const cell = parseObject(item);
    if (!cell) return null;
    if (typeof cell.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(cell.id) || ids.has(cell.id)) return null;
    if (cell.kind !== 'markdown' && cell.kind !== 'sql' && cell.kind !== 'validation' && cell.kind !== 'output') {
      return null;
    }
    if (typeof cell.content !== 'string' || cell.content.length > MAX_CELL_CONTENT) return null;
    let connectionId: string | null | undefined;
    if (cell.connectionId !== undefined && cell.connectionId !== null) {
      if (typeof cell.connectionId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(cell.connectionId)) return null;
      connectionId = cell.connectionId;
    }
    ids.add(cell.id);
    cells.push({
      id: cell.id,
      kind: cell.kind,
      content: cell.content,
      ...(connectionId !== undefined ? { connectionId } : {})
    });
  }
  if (JSON.stringify(cells).length > MAX_CELLS_JSON) return null;
  return cells;
}

function toPayload(row: NotebookRow): NotebookPayload {
  let cells: NotebookCell[] = [];
  try {
    cells = parseCells(JSON.parse(row.cells_json)) ?? [];
  } catch {
    cells = [];
  }
  let sources: SourceRef[] = [];
  try {
    sources = parseSources(JSON.parse(row.sources_json)) ?? [];
  } catch {
    sources = [];
  }
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    cells,
    sources,
    datasetId: row.dataset_id,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function titleOk(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= MAX_TITLE;
}

async function loadNotebook(env: Env, orgId: string, notebookId: string): Promise<NotebookRow | null> {
  return env.DB.prepare(
    'SELECT * FROM workspace_notebooks WHERE id = ? AND org_id = ? LIMIT 1'
  ).bind(notebookId, orgId).first<NotebookRow>();
}

async function listNotebooks(env: Env, ctx: Identity, url: URL): Promise<Response> {
  const orgId = activeOrg(ctx);
  const q = url.searchParams.get('q')?.trim() ?? '';
  const limitRaw = Number(url.searchParams.get('limit') ?? '100');
  const limit = Number.isSafeInteger(limitRaw) ? Math.min(Math.max(limitRaw, 1), 200) : 100;
  const rows = q
    ? (
        await env.DB.prepare(
          `SELECT * FROM workspace_notebooks WHERE org_id = ? AND (title LIKE ? ESCAPE '\\' OR COALESCE(description, '') LIKE ? ESCAPE '\\')
           ORDER BY updated_at DESC LIMIT ?`
        ).bind(orgId, `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`, `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`, limit).all<NotebookRow>()
      ).results
    : (
        await env.DB.prepare(
          'SELECT * FROM workspace_notebooks WHERE org_id = ? ORDER BY updated_at DESC LIMIT ?'
        ).bind(orgId, limit).all<NotebookRow>()
      ).results;
  return json({ success: true, data: { notebooks: rows.map(toPayload) } });
}

async function createNotebook(env: Env, ctx: Identity, request: Request): Promise<Response> {
  const orgId = activeOrg(ctx);
  const body = parseObject(await request.json().catch(() => null));
  const title = body?.title === undefined || body?.title === null ? 'Untitled pipeline' : body.title;
  if (!titleOk(title)) return failure('Invalid notebook title.', 400);
  if (body?.description !== undefined && body?.description !== null && typeof body.description !== 'string') {
    return failure('Invalid notebook description.', 400);
  }
  const cells = body?.cells === undefined || body?.cells === null ? [] : parseCells(body.cells);
  if (cells === null) return failure('Invalid notebook cells.', 400);
  const sources = body?.sources === undefined || body?.sources === null ? [] : parseSources(body.sources);
  if (sources === null) return failure('Invalid notebook sources.', 400);
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO workspace_notebooks (id, org_id, title, description, cells_json, sources_json, dataset_id, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`
  ).bind(
    id,
    orgId,
    title.trim(),
    typeof body?.description === 'string' ? body.description.slice(0, MAX_DESCRIPTION) : null,
    JSON.stringify(cells),
    JSON.stringify(sources),
    ctx.sub,
    now,
    now
  ).run();
  const row = await loadNotebook(env, orgId, id);
  return json({ success: true, data: { notebook: row ? toPayload(row) : null } }, 201);
}

async function getNotebook(env: Env, ctx: Identity, notebookId: string): Promise<Response> {
  const row = await loadNotebook(env, activeOrg(ctx), notebookId);
  if (!row) return failure('Notebook not found.', 404);
  return json({ success: true, data: { notebook: toPayload(row) } });
}

/** Links (or unlinks) the last published output dataset. The referenced
 *  dataset must exist in this org so the pipeline list never dangles. */
async function datasetLinkOk(env: Env, orgId: string, datasetId: unknown): Promise<boolean> {
  if (datasetId === null) return true;
  if (typeof datasetId !== 'string' || !datasetId || datasetId.length > 64) return false;
  const row = await env.DB.prepare(
    "SELECT id FROM workspace_datasets WHERE id = ? AND org_id = ? AND status <> 'deleted' LIMIT 1"
  ).bind(datasetId, orgId).first<{ id: string }>();
  return !!row;
}

async function updateNotebook(env: Env, ctx: Identity, request: Request, notebookId: string): Promise<Response> {
  const orgId = activeOrg(ctx);
  const row = await loadNotebook(env, orgId, notebookId);
  if (!row) return failure('Notebook not found.', 404);
  const body = parseObject(await request.json().catch(() => null));
  if (!body) return failure('Invalid notebook update.', 400);

  let title: string | null = null;
  if (body.title !== undefined) {
    if (!titleOk(body.title)) return failure('Invalid notebook title.', 400);
    title = (body.title as string).trim();
  }
  let description: string | null | undefined;
  if (body.description !== undefined) {
    if (body.description !== null && typeof body.description !== 'string') return failure('Invalid notebook description.', 400);
    description = typeof body.description === 'string' ? body.description.slice(0, MAX_DESCRIPTION) : null;
  }
  let cells: NotebookCell[] | null | undefined = undefined;
  if (body.cells !== undefined) {
    if (body.cells === null) return failure('Invalid notebook cells.', 400);
    cells = parseCells(body.cells);
    if (cells === null) return failure('Invalid notebook cells.', 400);
  }
  let datasetId: string | null | undefined;
  if (body.datasetId !== undefined) {
    if (body.datasetId !== null && !(await datasetLinkOk(env, orgId, body.datasetId))) {
      return failure('Dataset not found.', 404);
    }
    datasetId = (body.datasetId as string | null) ?? null;
  }
  let sources: SourceRef[] | null | undefined = undefined;
  if (body.sources !== undefined) {
    if (body.sources === null) return failure('Invalid notebook sources.', 400);
    sources = parseSources(body.sources);
    if (sources === null) return failure('Invalid notebook sources.', 400);
  }

  // Full-row write from the loaded row + patch: explicit nulls (e.g.
  // clearing a description or unlinking datasetId) must round-trip.
  const nextTitle = title ?? row.title;
  const nextDescription = description === undefined ? row.description : description;
  const nextCellsJson = cells === undefined ? row.cells_json : JSON.stringify(cells);
  const nextSourcesJson = sources === undefined ? row.sources_json : JSON.stringify(sources);
  const nextDatasetId = datasetId === undefined ? row.dataset_id : datasetId;

  await env.DB.prepare(
    `UPDATE workspace_notebooks SET
       title = ?, description = ?, cells_json = ?, sources_json = ?, dataset_id = ?, updated_at = ?
     WHERE id = ? AND org_id = ?`
  ).bind(
    nextTitle,
    nextDescription,
    nextCellsJson,
    nextSourcesJson,
    nextDatasetId,
    new Date().toISOString(),
    notebookId,
    orgId
  ).run();
  const updated = await loadNotebook(env, orgId, notebookId);
  return json({ success: true, data: { notebook: updated ? toPayload(updated) : null } });
}

async function deleteNotebook(env: Env, ctx: Identity, notebookId: string): Promise<Response> {
  const orgId = activeOrg(ctx);
  const result = await env.DB.prepare(
    'DELETE FROM workspace_notebooks WHERE id = ? AND org_id = ?'
  ).bind(notebookId, orgId).run();
  if (!result.meta || result.meta.changes < 1) return failure('Notebook not found.', 404);
  return json({ success: true, data: { deleted: true } });
}

export async function handleNotebooks(env: Env, ctx: Identity, request: Request, url: URL): Promise<Response> {
  const notebookMatch = url.pathname.match(/^\/api\/notebooks\/([^/]+)$/);
  if (notebookMatch) {
    const notebookId = decodeURIComponent(notebookMatch[1]);
    if (request.method === 'GET') return getNotebook(env, ctx, notebookId);
    if (request.method === 'PATCH' || request.method === 'PUT') return updateNotebook(env, ctx, request, notebookId);
    if (request.method === 'DELETE') return deleteNotebook(env, ctx, notebookId);
    return failure('Method not allowed.', 405);
  }
  if (url.pathname === '/api/notebooks') {
    if (request.method === 'GET') return listNotebooks(env, ctx, url);
    if (request.method === 'POST') return createNotebook(env, ctx, request);
    return failure('Method not allowed.', 405);
  }
  return failure('Gateway endpoint not found.', 404);
}
