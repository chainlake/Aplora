import { failure, json } from '../lib/http';
import { startFileReindex } from './documents';
import {
  deleteDerivedKeysIgnoringMissing,
  ensureBinding,
  getBinding,
  type BindingRow
} from './agent-files';
import { uploadOwnerOrgIds } from './upload-scope';
import type { Env, Identity } from '../types';

// Knowledge bindings — the independent file↔knowledge relation.
//
// A binding records intent ("this file is knowledge-enabled"); processing
// state always derives from the existing `documents` row. Bind creates the
// row and starts indexing; unbind marks it removed and deletes DERIVED index
// data only (documents row + chunks + parsed artifacts). The original upload
// row, its sheets/table queryability, and the MinIO object are untouched.
// One binding per file (UNIQUE): there is no collection concept yet.

function activeOrg(ctx: Identity): string {
  return ctx.organizationId ?? ctx.orgId;
}

async function loadOwnedFile(
  env: Env,
  ctx: Identity,
  orgId: string,
  fileId: string
): Promise<{ id: string; kind: string; name: string; mime: string; is_ephemeral: number | null } | Response> {
  const row = await env.DB.prepare(
    'SELECT id, kind, name, mime, is_ephemeral FROM agent_uploads WHERE id = ? AND org_id IN (?, ?) AND user_id = ? AND superseded_by IS NULL'
  )
    .bind(fileId, ...uploadOwnerOrgIds(ctx), ctx.sub)
    .first<{ id: string; kind: string; name: string; mime: string; is_ephemeral: number | null }>();
  if (!row) return failure('File not found.', 404);
  return row;
}

/** POST /api/knowledge/files/:id/bind — bind a document/image to Knowledge. */
export async function bindKnowledgeFile(env: Env, ctx: Identity, fileId: string): Promise<Response> {
  const orgId = activeOrg(ctx);
  const file = await loadOwnedFile(env, ctx, orgId, fileId);
  if (file instanceof Response) return file;
  if (file.kind !== 'document' && file.kind !== 'image') {
    return failure(
      `Only documents and images use the knowledge index. Table "${file.name}" is already queryable — consume it through Data Prep or a semantic model instead.`,
      422
    );
  }
  if ((file.is_ephemeral ?? 0) === 1) {
    return failure('Temporary upload: save it to Knowledge before binding.', 400);
  }
  await ensureBinding(env, orgId, fileId, ctx.sub);
  // A ready index is reused, never rebuilt: binding an already-indexed file
  // is a metadata-only operation.
  const existing = await env.DB.prepare(
    "SELECT status FROM documents WHERE org_id = ? AND file_id = ? AND status = 'ready' LIMIT 1"
  )
    .bind(orgId, fileId)
    .first<{ status: string }>();
  if (existing) {
    const binding = await getBinding(env, orgId, fileId);
    return json({ success: true, data: { fileId, bound: true, indexStatus: 'ready', binding } });
  }
  const started = await startFileReindex(env, ctx, fileId);
  if (!started.ok) return started.response;
  const binding = await getBinding(env, orgId, fileId);
  return json({ success: true, data: { fileId, bound: true, indexStatus: started.data.status, binding } }, 202);
}

/** POST /api/knowledge/files/:id/unbind — detach from Knowledge, keep file. */
export async function unbindKnowledgeFile(env: Env, ctx: Identity, fileId: string): Promise<Response> {
  const orgId = activeOrg(ctx);
  const file = await loadOwnedFile(env, ctx, orgId, fileId);
  if (file instanceof Response) return file;
  const binding = await getBinding(env, orgId, fileId);
  const now = new Date().toISOString();
  if (binding) {
    await env.DB.prepare("UPDATE knowledge_bindings SET status = 'removed', updated_at = ? WHERE id = ?")
      .bind(now, binding.id)
      .run();
  }
  // Delete DERIVED index data only: the documents rows (processing record),
  // their chunks (embeddings), and the parsed/preview artifacts in MinIO.
  // The upload row, its sheets, and the original object stay exactly as-is.
  // The artifact-URI lookup is best-effort (legacy databases may predate
  // some columns) — detachment must never fail because of it.
  let docs: Array<{ id: string; parsed_uri: string | null; parsed_md_uri: string | null; preview_uri: string | null }>;
  try {
    docs = (
      await env.DB.prepare(
        'SELECT id, parsed_uri, parsed_md_uri, preview_uri FROM documents WHERE org_id = ? AND file_id = ?'
      )
        .bind(orgId, fileId)
        .all<{ id: string; parsed_uri: string | null; parsed_md_uri: string | null; preview_uri: string | null }>()
    ).results;
  } catch {
    docs = (
      await env.DB.prepare('SELECT id FROM documents WHERE org_id = ? AND file_id = ?')
        .bind(orgId, fileId)
        .all<{ id: string }>()
    ).results.map((row) => ({ ...row, parsed_uri: null, parsed_md_uri: null, preview_uri: null }));
  }
  const artifactKeys: string[] = [];
  for (const doc of docs) {
    for (const uri of [doc.parsed_uri, doc.parsed_md_uri, doc.preview_uri]) {
      if (uri) artifactKeys.push(uri);
    }
  }
  if (artifactKeys.length > 0) {
    try {
      await deleteDerivedKeysIgnoringMissing(env, artifactKeys);
    } catch {
      // Index detachment must not fail because an artifact delete did;
      // orphaned derived objects are swept by storage cleanup.
    }
  }
  const docIds = docs.map((doc) => doc.id);
  if (docIds.length > 0) {
    const placeholders = docIds.map(() => '?').join(',');
    await env.DB.prepare(`DELETE FROM document_chunks WHERE document_id IN (${placeholders})`)
      .bind(...docIds)
      .run();
  }
  await env.DB.prepare('DELETE FROM documents WHERE org_id = ? AND file_id = ?').bind(orgId, fileId).run();
  return json({ success: true, data: { fileId, bound: false } });
}

/** GET /api/knowledge/files/:id/binding — binding + live processing status. */
export async function getKnowledgeBinding(env: Env, ctx: Identity, fileId: string): Promise<Response> {
  const orgId = activeOrg(ctx);
  const file = await loadOwnedFile(env, ctx, orgId, fileId);
  if (file instanceof Response) return file;
  const binding = await getBinding(env, orgId, fileId);
  const doc = await env.DB.prepare(
    `SELECT id, status, chunk_count, error, attempts, parser_version, created_at, updated_at
       FROM documents WHERE org_id = ? AND file_id = ? ORDER BY updated_at DESC LIMIT 1`
  )
    .bind(orgId, fileId)
    .first<{
      id: string;
      status: string;
      chunk_count: number | null;
      error: string | null;
      attempts: number | null;
      parser_version: string | null;
      created_at: string;
      updated_at: string;
    }>();
  return json({
    success: true,
    data: {
      fileId,
      bound: binding?.status === 'active',
      binding: binding ?? null,
      indexable: file.kind === 'document' || file.kind === 'image',
      processing: doc
        ? {
            status: doc.status,
            chunkCount: doc.chunk_count ?? 0,
            error: doc.error,
            attempts: doc.attempts ?? 0,
            parserVersion: doc.parser_version,
            startedAt: doc.created_at,
            updatedAt: doc.updated_at
          }
        : null
    }
  });
}
