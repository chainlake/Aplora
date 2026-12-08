# Unified Data Catalog — Architecture Assessment (Phase 0)

Date: 2026-11-12. Sources: direct code reads in chainlake-console / chainlake-gateway / chainlake-connector (no screenshot guessing).

## 1. What exists today (verified)

### Files & storage (gateway `agent-files.ts`, `knowledge.ts`, `documents.ts`)
- `agent_uploads` = the file registry: id / org / owner / name / mime / size /
  storage_key / table_slug / kind (`table|document|image|audio|other`, MIME-derived
  at upload) / status / schema_json / expires_at / source / is_ephemeral / sha256 /
  tags / visibility (`project|organization`) / dedup_key / superseded_by / origin_url.
- MinIO keys are FLAT: originals `agent-uploads/<org>/<sub>/<uuid>/<name>`,
  derived `derived/<org>/<slug>/...` + docling caches. **No folder/prefix concept.**
- Upload entries: `POST /api/knowledge/files` (console multipart, dedup check),
  `POST /api/ai-chat/files` (ephemeral composer), web-ingest (saved rows).
  No presigned URLs anywhere (only a comment about a future ClickHouse path).
- Auto-index: non-ephemeral `document|image` uploads enqueue the RAG pipeline
  (`enqueueDocumentIndex/enqueueImageIndex`); tables are parsed to DuckDB sheets
  (`buildTableSheets`) and are REJECTED by the text-index pipeline.
- `documents` (one row per indexed file) + `document_chunks` (pgvector HNSW):
  `pending→parsing→chunking→embedding→ready|failed`, attempts/error/parser/
  quality/enhance/caption columns. Retrieval (`search_knowledge`, content panes)
  only reads `ready` rows — **derived data only, never the source of truth**.
- `save` = ephemeral→persisted + `ensureUploadIndexed` (idempotent).
  `reindex` = tables re-parse sheets, docs reset to `parsing`.
  `PATCH` = name/tags/visibility/column-descriptions.
  `DELETE` (`deleteUploadFile`) = derived MinIO keys + documents + chunks +
  upload row + original object — full removal, **no "unbind but keep file"**.
- **No collections. No bind/unbind. No folders. `usageMode` is derived from
  kind (`table→query`, else `search`), not a relation.**

### Datasets / Notebooks / Models / Lineage / Data Apps
- Datasets: `workspace_datasets → versions (schema_json, row_count, size, sha256,
  storage_key=derived parquet, status) → runs → purge_requests`. Publish is a
  synchronous connector materialize (30s/1M rows).
- Notebooks: `workspace_notebooks` (cells/sources/dataset link), CRUD + agent
  ops tools. No execution history beyond dataset runs.
- Semantic models: `semantic_models` (connection, base_table, dimensions/
  measures JSON) + metrics + relationships + slayer compiler; `resource_permissions`
  covers `semantic_model`; console has listing/detail/canvas.
- Lineage `/api/lineage`: table/model/metric/chart/dashboard only —
  **files/datasets/volumes not covered**.
- Data Apps (other session, merged): CRUD/versions/publish/actions + console
  listing/detail. Separate surface; catalog links to it, never duplicates it.

### Explorer / Connector (read-only, governed)
- Connector metadata: tree/databases/schemas/tables/columns/functions/
  database_details/table_details/table_preview; `execute` is read-only gated.
  Gateway adds synthetic DuckDB namespaces: `__uploads__` (db `files`,
  sheet-tables) and `__workspace_datasets__` (db `datasets`, versions).
- Scoping: uploads are caller-owned (`user_id=sub`, org in workspace/personal);
  datasets/models/notebooks are org-scoped; `resource_permissions` gates
  data_source/saved_query/dashboard/semantic_model/dataset; tenant-isolation
  matrix test forces every new `/api` route into a bucket; MFA gates apply.

### Console (post-merge state)
- Catalog = two-panel explorer over real sources (connections tree, Volume
  file list, datasets, models) + URL-driven detail; Volume panel owns upload
  (multipart, dedup, classification badges, delete + reindex retry);
  Knowledge is read-only (list/search/detail/content/activity).

## 2. Gaps vs the task (explicit, no guessing)

1. No Catalog/Schema/Volume entities, no folders, no binding relation,
   no asset descriptions on files, no server-side global search.
2. External-DB schema DDL (create/rename/delete schema, create table/volume)
   would require DDL execution — conflicts with the load-bearing governed
   read-only policy. **Deferred with reason.**
3. Table-kind text indexing does not exist (connector/parser gap).
   **Binding covers document/image; tables stay Data-Prep/semantic-model
   assets. Deferred with reason.**
4. One binding per file (UNIQUE) — no multi-collection until a collection
   concept exists. Stated, not built.

## 3. Design decisions (per the task's three architecture notes)

1. **Schema is a logical namespace.** UI Catalogs = data connections (each a
   real namespace with engine + databases) + one Workspace catalog with
   logical schemas (`files` → Volume, `datasets` → published datasets).
   No physical migration; connector tree stays the source of truth.
2. **Knowledge Binding is an independent relation**: new `knowledge_bindings`
   (org, file UNIQUE, status active/removed, actor, timestamps). Processing
   state ALWAYS derives from the existing `documents` row (backend truth).
   Unbind deletes derived index data only (documents row + chunks + parsed
   artifacts); the original file, sheets, and MinIO object are untouched.
   Unbound documents rows vanish → RAG exclusion is automatic (`ready` filter).
3. **Knowledge stays a module**: file lifecycle moves to Catalog/Volume;
   Knowledge keeps processing/indexing/retrieval (status, content, usages,
   agent RAG). No capability is lost; no storage path is duplicated.

## 4. Backend additions (additive only, no model rewrites)

- Migration: `knowledge_bindings`, `volume_folders` (materialized `path`,
  UNIQUE per org), `agent_uploads.folder_id NULL=root`, `agent_uploads.description`.
- `POST /api/knowledge/files` += `autoIndex` form field (default `1` =
  today's behavior; Volume passes `0` → unbound, no enqueue).
- Bind/unbind/binding-status endpoints under `/api/knowledge/files/:id/*`
  (already-bucketed routes). Upload/save/reindex/web-ingest upsert the
  binding (intent = index); delete removes it with the file.
- `/api/volumes/*` (new bucket): folders CRUD (non-empty delete → 409),
  file move, folder-scoped listing via extended `GET /api/knowledge/files`
  (`folderId`, `bound`, `description`/`folderId` in payloads, `PATCH description`).
- Tests colocated; matrix bucket updated.

## 5. Console plan

- Top toolbar (breadcrumb, federated client-side search, contextual actions) +
  left unified tree (catalogs→schemas→tables; Workspace→Volume+folders,
  Datasets, Models) + center tabbed asset detail (Overview/Data-Schema/
  Knowledge/Files/Permissions-read-only/Details) reusing existing panels.
- Volume: folder navigation, create/rename/delete, move, upload
  (`autoIndex=0`), description edit, copy path, binding badges.
- File Knowledge tab: Bind/Unbind/Reprocess, live status from documents row,
  history (binding + index lifecycle), chunks reuse.
- Knowledge page: stays as processing & retrieval surface, deep-links to Catalog.
- i18n en+zh, e2e P0 additions, screenshots per reference-workflow §5.

## 6. Deferred (documented, not faked)

Server-side global search; external schema/table DDL; catalog-entity CRUD
(connections serve as catalogs); table-kind knowledge indexing; multi-binding;
file/dataset lineage; per-file custom ACLs beyond visibility + existing gates.
