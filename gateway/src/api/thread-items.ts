import type { Env, Identity } from '../types';
import { ephemeralExpiryIso, pagesFromSchemaJson } from './agent-files';
import { DashboardDSLSchema } from '../agents/dashboard-dsl';
import { isOcrRunningFresh, ocrRunningTimeoutMs } from '../agents/file-digest';
import { canView, getResourcePermission } from '../permissions';

export type ThreadItemType =
  | 'upload'
  | 'knowledge_doc'
  | 'db_table'
  | 'dashboard'
  | 'chart'
  | 'export'
  | 'app';
export type ThreadItemAddedVia = 'user_upload' | 'user_pin' | 'agent_generated';

export interface ThreadItemRow {
  id: string;
  org_id: string;
  user_id: string;
  thread_id: string;
  item_type: string;
  ref_id: string;
  added_via: string;
  in_context: number | null;
  added_in_message_id: string | null;
  meta_json: string | null;
  added_at: string;
  removed_at: string | null;
}

/**
 * Insert or revive a workspace item. Re-attaching a file (or re-running an
 * agent step) opts it back in: removed rows are revived, live rows get
 * in_context=1. Returns the item id.
 */
export async function upsertThreadItem(
  env: Env,
  ctx: Identity,
  threadId: string,
  opts: {
    itemType: ThreadItemType;
    refId: string;
    addedVia: ThreadItemAddedVia;
    addedInMessageId?: string | null;
    metaJson?: string | null;
    keepInContext?: boolean;
  }
): Promise<string> {
  const now = new Date().toISOString();
  const live = await env.DB.prepare(
    'SELECT id FROM thread_items WHERE thread_id = ? AND item_type = ? AND ref_id = ? AND org_id = ? AND user_id = ? AND removed_at IS NULL'
  )
    .bind(threadId, opts.itemType, opts.refId, ctx.orgId, ctx.sub)
    .first<{ id: string }>();
  if (live) {
    // keepInContext (P3 @ mentions): an explicitly @-mentioned item is
    // usable this turn via the manifest's temporary rule without
    // flipping the user's persisted in_context=0 toggle.
    await env.DB.prepare(
      'UPDATE thread_items SET in_context = CASE WHEN ? THEN in_context ELSE 1 END, added_in_message_id = COALESCE(?, added_in_message_id), meta_json = COALESCE(?, meta_json) WHERE id = ?'
    )
      .bind(
        opts.keepInContext ? 1 : 0,
        opts.addedInMessageId ?? null,
        opts.metaJson ?? null,
        live.id
      )
      .run();
    return live.id;
  }
  const removed = await env.DB.prepare(
    'SELECT id FROM thread_items WHERE thread_id = ? AND item_type = ? AND ref_id = ? AND org_id = ? AND user_id = ? AND removed_at IS NOT NULL ORDER BY removed_at DESC LIMIT 1'
  )
    .bind(threadId, opts.itemType, opts.refId, ctx.orgId, ctx.sub)
    .first<{ id: string }>();
  if (removed) {
    await env.DB.prepare(
      'UPDATE thread_items SET removed_at = NULL, in_context = 1, added_in_message_id = COALESCE(?, added_in_message_id), meta_json = COALESCE(?, meta_json), added_at = ? WHERE id = ?'
    )
      .bind(opts.addedInMessageId ?? null, opts.metaJson ?? null, now, removed.id)
      .run();
    return removed.id;
  }
  const id = crypto.randomUUID();
  try {
    await env.DB.prepare(
      'INSERT INTO thread_items (id, org_id, user_id, thread_id, item_type, ref_id, added_via, in_context, added_in_message_id, meta_json, added_at, removed_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, NULL)'
    )
      .bind(
        id,
        ctx.orgId,
        ctx.sub,
        threadId,
        opts.itemType,
        opts.refId,
        opts.addedVia,
        opts.addedInMessageId ?? null,
        opts.metaJson ?? null,
        now
      )
      .run();
  } catch {
    // Legacy databases predate the P3 meta_json column — retry without it.
    await env.DB.prepare(
      'INSERT INTO thread_items (id, org_id, user_id, thread_id, item_type, ref_id, added_via, in_context, added_in_message_id, added_at, removed_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, NULL)'
    )
      .bind(
        id,
        ctx.orgId,
        ctx.sub,
        threadId,
        opts.itemType,
        opts.refId,
        opts.addedVia,
        opts.addedInMessageId ?? null,
        now
      )
      .run();
  }
  return id;
}

/**
 * Backfill-only insert: never touches existing rows (preserves user toggles
 * and removal history on re-runs). Returns the existing or new id, or null
 * when a live row already covers the key.
 */
export async function insertThreadItemIgnoreConflict(
  env: Env,
  ctx: Identity,
  threadId: string,
  opts: {
    itemType: ThreadItemType;
    refId: string;
    addedVia: ThreadItemAddedVia;
    addedInMessageId?: string | null;
    addedAt?: string;
  }
): Promise<string | null> {
  const live = await env.DB.prepare(
    'SELECT id FROM thread_items WHERE thread_id = ? AND item_type = ? AND ref_id = ? AND org_id = ? AND user_id = ? AND removed_at IS NULL'
  )
    .bind(threadId, opts.itemType, opts.refId, ctx.orgId, ctx.sub)
    .first<{ id: string }>();
  if (live) return live.id;
  const id = crypto.randomUUID();
  await env.DB.prepare(
    'INSERT INTO thread_items (id, org_id, user_id, thread_id, item_type, ref_id, added_via, in_context, added_in_message_id, added_at, removed_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, NULL)'
  )
    .bind(
      id,
      ctx.orgId,
      ctx.sub,
      threadId,
      opts.itemType,
      opts.refId,
      opts.addedVia,
      opts.addedInMessageId ?? null,
      opts.addedAt ?? new Date().toISOString()
    )
    .run();
  return id;
}

export interface WorkspaceItemBase {
  id: string;
  itemType: string;
  refId: string;
  addedVia: string;
  inContext: boolean;
  addedAt: string;
}

export interface WorkspaceUploadItem extends WorkspaceItemBase {
  itemType: 'upload';
  name: string;
  mime: string;
  kind: string;
  sizeBytes: number;
  isEphemeral: boolean;
  expiresAt: string;
  expiresInDays: number | null;
  indexStatus: 'none' | 'queued' | 'running' | 'ready' | 'failed';
  pages: number | null;
  sheets: Array<{ name: string; rowCount: number; columnCount: number }>;
  /** P2 digest cache (null until the async digest lands). */
  digestJson: string | null;
  digestStatus: string | null;
  /** F4 retry gate (null on legacy DBs — treated as 0 attempts). */
  digestAttempts: number | null;
  digestNextRetryAt: string | null;
  /** P3 OCR state from digest_json.ocr (none|queued|running|ready|failed). */
  ocrStatus: string;
}

export interface WorkspaceDashboardItem extends WorkspaceItemBase {
  itemType: 'dashboard';
  title: string;
  chartCount: number;
  dashboardId: string | null;
}

export interface WorkspaceChartItem extends WorkspaceItemBase {
  itemType: 'chart';
  title: string;
  chartType: string;
}

/** Unified App artifact (Batch App-3): dialogue-created or saved app.
 * Reload-time rendering reads the persisted apps row (current draft spec),
 * never the trimmed history copy. */
export interface WorkspaceAppItem extends WorkspaceItemBase {
  itemType: 'app';
  title: string;
  kind: 'chart' | 'dashboard' | 'custom';
  appId: string;
  versionNo: number;
}

/** P3 pinned knowledge document (metadata only — content via read_file). */
export interface WorkspaceKnowledgeDocItem extends WorkspaceItemBase {
  itemType: 'knowledge_doc';
  name: string;
  mime: string;
  pages: number | null;
  summary: string | null;
  /** False when the doc was deleted/expired or access was lost. */
  available: boolean;
}

/** P3 pinned database table (schema snapshot — data via data tools). */
export interface WorkspaceDbTableItem extends WorkspaceItemBase {
  itemType: 'db_table';
  connectionId: string;
  connectionName: string | null;
  database: string;
  schema: string | null;
  table: string;
  columns: { name: string; type: string }[];
  /** False when the connection is no longer visible to the caller. */
  available: boolean;
}

export type WorkspaceItem =
  | WorkspaceUploadItem
  | WorkspaceDashboardItem
  | WorkspaceChartItem
  | WorkspaceKnowledgeDocItem
  | WorkspaceDbTableItem
  | WorkspaceAppItem;

function isUploadExpiredNow(expiresAt: string): boolean {
  return Number.isFinite(Date.parse(expiresAt)) && Date.parse(expiresAt) <= Date.now();
}

/** P3: OCR lifecycle lives in digest_json.ocr (no extra column). */
export function ocrStatusOf(digestJson: string | null): string {
  if (!digestJson) return 'none';
  try {
    const status = (JSON.parse(digestJson) as { ocr?: { status?: unknown } }).ocr?.status;
    return status === 'queued' || status === 'running' || status === 'ready' || status === 'failed'
      ? status
      : 'none';
  } catch {
    return 'none';
  }
}

/**
 * F3: display mapping — a `running` older than the TTL renders as
 * `failed` (retryable). Storage keeps the raw value; repair happens on
 * the next OCR initiate (see repairStaleRunningOcr).
 */
export function ocrDisplayStatus(env: Env, digestJson: string | null, nowMs = Date.now()): string {
  const status = ocrStatusOf(digestJson);
  if (status !== 'running') return status;
  try {
    const ocr = digestJson
      ? ((JSON.parse(digestJson) as { ocr?: { status?: unknown; updatedAt?: unknown } }).ocr ??
        null)
      : null;
    return isOcrRunningFresh(ocr, nowMs, ocrRunningTimeoutMs(env)) ? 'running' : 'failed';
  } catch {
    return 'failed';
  }
}

function expiresInDays(expiresAt: string, nowMs: number): number | null {
  const ms = Date.parse(expiresAt);
  if (!Number.isFinite(ms)) return null;
  return Math.max(0, Math.ceil((ms - nowMs) / 86400000));
}

function indexStatusOf(
  docStatus: string | null,
  kind: string,
  isEphemeral: boolean
): WorkspaceUploadItem['indexStatus'] {
  if (kind !== 'document' && kind !== 'image') return 'none';
  if (!docStatus) return isEphemeral ? 'none' : 'queued';
  if (docStatus === 'ready') return 'ready';
  if (docStatus === 'failed') return 'failed';
  return 'running';
}

/**
 * Resolve an app thread item. `app:<apps.id>` reads the persisted row
 * (current draft spec); deleted/invisible apps resolve to null (hidden).
 */
async function resolveAppItem(
  env: Env,
  ctx: Identity,
  _threadId: string,
  item: ThreadItemRow
): Promise<WorkspaceAppItem | null> {
  const base = {
    id: item.id,
    itemType: 'app' as const,
    refId: item.ref_id,
    addedVia: item.added_via,
    inContext: (item.in_context ?? 1) === 1,
    addedAt: item.added_at
  };
  if (!item.ref_id.startsWith('app:')) return null;
  const appId = item.ref_id.slice('app:'.length);
  if (!appId) return null;
  const orgId = ctx.organizationId ?? ctx.orgId;
  const row = await env.DB.prepare('SELECT id, title, kind FROM apps WHERE id = ? AND org_id = ?')
    .bind(appId, orgId)
    .first<{ id: string; title: string; kind: 'chart' | 'dashboard' | 'custom' }>();
  if (!row) return null;
  const permission = await getResourcePermission(env, 'app', appId);
  if (!permission || permission.orgId !== orgId) return null;
  const view = {
    identity: {
      sub: ctx.sub,
      orgId,
      organizationRole: ctx.organizationRole,
      platformRole: ctx.platformRole
    }
  };
  if (permission.ownerUserId !== ctx.sub && !(await canView(view, permission))) return null;
  const version = await env.DB.prepare(
    'SELECT COALESCE(MAX(version_no), 0) AS maxNo FROM app_versions WHERE app_id = ?'
  )
    .bind(appId)
    .first<{ maxNo: number }>();
  return {
    ...base,
    title: row.title,
    kind: row.kind,
    appId: row.id,
    versionNo: version?.maxNo ?? 0
  };
}

/**
 * Resolve a dashboard thread item. `db:<dashboards.id>` reads the persisted
 * row; `tool:<callId>` resolves from the thread's persisted tool-call
 * history (render_dashboard / legacy compose_dashboard results).
 */
async function resolveDashboardItem(
  env: Env,
  ctx: Identity,
  threadId: string,
  item: ThreadItemRow
): Promise<WorkspaceDashboardItem | null> {
  const base = {
    id: item.id,
    itemType: 'dashboard' as const,
    refId: item.ref_id,
    addedVia: item.added_via,
    inContext: (item.in_context ?? 1) === 1,
    addedAt: item.added_at
  };
  if (item.ref_id.startsWith('db:')) {
    const dashboardId = item.ref_id.slice('db:'.length);
    const row = await env.DB.prepare(
      'SELECT id, title FROM dashboards WHERE id = ? AND org_id = ? AND user_id = ?'
    )
      .bind(dashboardId, ctx.orgId, ctx.sub)
      .first<{ id: string; title: string }>();
    if (!row) return null;
    const count = await env.DB.prepare(
      'SELECT COUNT(*) AS n FROM dashboard_charts WHERE dashboard_id = ?'
    )
      .bind(row.id)
      .first<{ n: number }>();
    return { ...base, title: row.title, chartCount: count?.n ?? 0, dashboardId: row.id };
  }
  if (item.ref_id.startsWith('tool:')) {
    const callId = item.ref_id.slice('tool:'.length);
    if (!callId) return null;
    const rows = await env.DB.prepare(
      'SELECT tool_calls_json AS toolCallsJson FROM agent_messages WHERE thread_id = ? AND tool_calls_json IS NOT NULL ORDER BY created_at DESC LIMIT 20'
    )
      .bind(threadId)
      .all<{ toolCallsJson: string }>();
    for (const message of rows.results) {
      let calls: unknown;
      try {
        calls = JSON.parse(message.toolCallsJson);
      } catch {
        continue;
      }
      if (!Array.isArray(calls)) continue;
      for (const call of calls) {
        if (!call || typeof call !== 'object') continue;
        const record = call as Record<string, unknown>;
        if (record.id !== callId) continue;
        if (record.name !== 'render_dashboard' && record.name !== 'compose_dashboard') continue;
        const result = (record.result ?? {}) as Record<string, unknown>;
        // 2.2 (post-review): results that are not recordable (errors,
        // foreign shapes) hide the item — unless the call's own input DSL
        // still parses (pre-fix trimmed rows, whose args were never cut).
        // Failed calls have invalid input DSLs by construction, so they
        // stay hidden.
        if (!isRecordableDashboardResult(result)) {
          const argsDsl = (record.args as Record<string, unknown> | undefined)?.dsl;
          if (
            !argsDsl ||
            typeof argsDsl !== 'object' ||
            !DashboardDSLSchema.safeParse(argsDsl).success
          ) {
            return null;
          }
        }
        const title =
          (typeof result.title === 'string' && result.title) ||
          (typeof (record.args as Record<string, unknown> | undefined)?.title === 'string' &&
            ((record.args as Record<string, unknown>).title as string)) ||
          'Untitled dashboard';
        const rawDsl = (result.dsl ?? (record.args as Record<string, unknown> | undefined)?.dsl) as
          | { tabs?: unknown[]; sections?: unknown[] }
          | undefined;
        const dsl = rawDsl && typeof rawDsl === 'object' ? rawDsl : undefined;
        const chartCount =
          typeof result.charts === 'number'
            ? result.charts
            : Array.isArray(dsl?.tabs)
              ? dsl.tabs.length
              : Array.isArray(dsl?.sections)
                ? dsl.sections.filter(
                    (s) =>
                      !!s && typeof s === 'object' && (s as { type?: unknown }).type === 'chart'
                  ).length
                : 0;
        const saved = result.saved as
          | { dashboardId?: unknown; dashboard?: { id?: unknown } }
          | undefined;
        const dashboardId =
          typeof saved?.dashboardId === 'string'
            ? saved.dashboardId
            : typeof saved?.dashboard?.id === 'string'
              ? saved.dashboard.id
              : null;
        return { ...base, title, chartCount, dashboardId };
      }
    }
    return null;
  }
  return null;
}

/**
 * Assemble GET /workspace items. Unresolvable refs (deleted files,
 * trimmed history) are skipped — the workspace shows what exists.
 */
export async function resolveWorkspaceItems(
  env: Env,
  ctx: Identity,
  threadId: string
): Promise<WorkspaceItem[]> {
  // P3 meta_json may not exist on legacy databases — degrade to no
  // snapshots rather than failing the workspace.
  let rows: { results: ThreadItemRow[] };
  try {
    rows = await env.DB.prepare(
      'SELECT id, org_id, user_id, thread_id, item_type, ref_id, added_via, in_context, added_in_message_id, meta_json, added_at, removed_at FROM thread_items WHERE thread_id = ? AND org_id = ? AND user_id = ? AND removed_at IS NULL ORDER BY added_at ASC'
    )
      .bind(threadId, ctx.orgId, ctx.sub)
      .all<ThreadItemRow>();
  } catch {
    const legacy = await env.DB.prepare(
      'SELECT id, org_id, user_id, thread_id, item_type, ref_id, added_via, in_context, added_in_message_id, added_at, removed_at FROM thread_items WHERE thread_id = ? AND org_id = ? AND user_id = ? AND removed_at IS NULL ORDER BY added_at ASC'
    )
      .bind(threadId, ctx.orgId, ctx.sub)
      .all<ThreadItemRow>();
    rows = { results: legacy.results.map((r) => ({ ...r, meta_json: null })) };
  }
  const nowMs = Date.now();
  const out: WorkspaceItem[] = [];
  for (const item of rows.results) {
    if (item.item_type === 'upload') {
      const upload = await env.DB.prepare(
        'SELECT id, name, mime, kind, size_bytes AS sizeBytes, is_ephemeral AS isEphemeral, expires_at AS expiresAt, schema_json AS schemaJson, digest_json AS digestJson, digest_status AS digestStatus, digest_attempts AS digestAttempts, digest_next_retry_at AS digestNextRetryAt FROM agent_uploads WHERE id = ? AND org_id = ? AND user_id = ?'
      )
        .bind(item.ref_id, ctx.orgId, ctx.sub)
        .first<{
          id: string;
          name: string;
          mime: string;
          kind: string;
          sizeBytes: number;
          isEphemeral: number | null;
          expiresAt: string;
          schemaJson: string | null;
          digestJson: string | null;
          digestStatus: string | null;
          digestAttempts: number | null;
          digestNextRetryAt: string | null;
        }>();
      if (!upload) continue;
      const doc = await env.DB.prepare(
        'SELECT status FROM documents WHERE org_id = ? AND file_id = ?'
      )
        .bind(ctx.orgId, upload.id)
        .first<{ status: string }>();
      const ephemeral = (upload.isEphemeral ?? 0) === 1;
      let sheets: WorkspaceUploadItem['sheets'] = [];
      try {
        const parsed = upload.schemaJson
          ? (JSON.parse(upload.schemaJson) as { sheets?: unknown })
          : null;
        if (parsed && Array.isArray(parsed.sheets)) {
          sheets = parsed.sheets
            .filter((s): s is Record<string, unknown> => !!s && typeof s === 'object')
            .map((s) => ({
              name: typeof s.name === 'string' ? s.name : '',
              rowCount: typeof s.rowCount === 'number' ? s.rowCount : 0,
              columnCount: Array.isArray(s.columns) ? (s.columns as unknown[]).length : 0
            }));
        }
      } catch {
        sheets = [];
      }
      out.push({
        id: item.id,
        itemType: 'upload',
        refId: item.ref_id,
        addedVia: item.added_via,
        inContext: (item.in_context ?? 1) === 1,
        addedAt: item.added_at,
        name: upload.name,
        mime: upload.mime,
        kind: upload.kind,
        sizeBytes: upload.sizeBytes,
        isEphemeral: ephemeral,
        expiresAt: upload.expiresAt,
        expiresInDays: ephemeral ? expiresInDays(upload.expiresAt, nowMs) : null,
        indexStatus: indexStatusOf(doc?.status ?? null, upload.kind, ephemeral),
        pages: pagesFromSchemaJson(upload.schemaJson),
        sheets,
        digestJson: upload.digestJson ?? null,
        digestStatus: upload.digestStatus ?? null,
        digestAttempts: upload.digestAttempts ?? null,
        digestNextRetryAt: upload.digestNextRetryAt ?? null,
        ocrStatus: ocrDisplayStatus(env, upload.digestJson)
      });
      continue;
    }
    // P3 pinned knowledge doc: re-verify owner liveness every resolve
    // (revocation == row gone/expired → available:false, never content).
    if (item.item_type === 'knowledge_doc') {
      const doc = await env.DB.prepare(
        'SELECT u.name, u.mime, u.kind, u.expires_at AS expiresAt, u.is_ephemeral AS isEphemeral, u.digest_json AS digestJson, d.status AS docStatus FROM agent_uploads u LEFT JOIN documents d ON d.org_id = u.org_id AND d.file_id = u.id WHERE u.id = ? AND u.org_id = ? AND u.user_id = ?'
      )
        .bind(item.ref_id, ctx.orgId, ctx.sub)
        .first<{
          name: string;
          mime: string;
          kind: string;
          expiresAt: string;
          isEphemeral: number | null;
          digestJson: string | null;
          docStatus: string | null;
        }>();
      let meta: { name?: unknown } = {};
      try {
        meta = item.meta_json ? (JSON.parse(item.meta_json) as { name?: unknown }) : {};
      } catch {
        meta = {};
      }
      if (!doc || ((doc.isEphemeral ?? 0) !== 0 && isUploadExpiredNow(doc.expiresAt))) {
        out.push({
          id: item.id,
          itemType: 'knowledge_doc',
          refId: item.ref_id,
          addedVia: item.added_via,
          inContext: (item.in_context ?? 1) === 1,
          addedAt: item.added_at,
          name: typeof meta.name === 'string' ? meta.name : item.ref_id,
          mime: '',
          pages: null,
          summary: null,
          available: false
        });
        continue;
      }
      let pages: number | null = null;
      let summary: string | null = null;
      try {
        const digest = doc.digestJson
          ? (JSON.parse(doc.digestJson) as { pages?: unknown; summary?: unknown })
          : null;
        pages = typeof digest?.pages === 'number' ? digest.pages : pagesFromSchemaJson(null);
        summary = typeof digest?.summary === 'string' ? digest.summary : null;
      } catch {
        // Digest unparseable — metadata still servable.
      }
      out.push({
        id: item.id,
        itemType: 'knowledge_doc',
        refId: item.ref_id,
        addedVia: item.added_via,
        inContext: (item.in_context ?? 1) === 1,
        addedAt: item.added_at,
        name: doc.name,
        mime: doc.mime,
        pages,
        summary,
        available: true
      });
      continue;
    }
    // P3 pinned db table: connection visibility rechecked per resolve
    // (DB reads only — never a connector query); schema from pin snapshot.
    if (item.item_type === 'db_table') {
      let meta: {
        connectionId?: unknown;
        connectionName?: unknown;
        database?: unknown;
        schema?: unknown;
        table?: unknown;
        columns?: unknown;
      } = {};
      try {
        meta = item.meta_json ? (JSON.parse(item.meta_json) as typeof meta) : {};
      } catch {
        meta = {};
      }
      const connectionId = typeof meta.connectionId === 'string' ? meta.connectionId : '';
      let visible = false;
      try {
        const { listVisibleDataConnections } = await import('../connectors/connector');
        const conns = (await listVisibleDataConnections(env, ctx)).visible;
        visible = conns.some((c) => c.id === connectionId);
      } catch {
        visible = false;
      }
      const columns = Array.isArray(meta.columns)
        ? (meta.columns as { name?: unknown; type?: unknown }[])
            .slice(0, 32)
            .map((c) => ({ name: String(c.name ?? ''), type: String(c.type ?? 'unknown') }))
        : [];
      out.push({
        id: item.id,
        itemType: 'db_table',
        refId: item.ref_id,
        addedVia: item.added_via,
        inContext: (item.in_context ?? 1) === 1,
        addedAt: item.added_at,
        connectionId,
        connectionName: typeof meta.connectionName === 'string' ? meta.connectionName : null,
        database: typeof meta.database === 'string' ? meta.database : '',
        schema: typeof meta.schema === 'string' ? meta.schema : null,
        table: typeof meta.table === 'string' ? meta.table : item.ref_id,
        columns,
        available: visible && !!connectionId
      });
      continue;
    }
    if (item.item_type === 'dashboard') {
      const resolved = await resolveDashboardItem(env, ctx, threadId, item);
      if (resolved) out.push(resolved);
      continue;
    }
    if (item.item_type === 'app') {
      const resolved = await resolveAppItem(env, ctx, threadId, item);
      if (resolved) out.push(resolved);
      continue;
    }
    if (item.item_type === 'chart') {
      const chartId = item.ref_id.startsWith('chart:') ? item.ref_id.slice('chart:'.length) : null;
      if (!chartId) continue;
      const chart = await env.DB.prepare(
        'SELECT id, title, chart_type AS chartType FROM charts WHERE id = ? AND org_id = ?'
      )
        .bind(chartId, ctx.orgId)
        .first<{ id: string; title: string; chartType: string }>();
      if (!chart) continue;
      out.push({
        id: item.id,
        itemType: 'chart',
        refId: item.ref_id,
        addedVia: item.added_via,
        inContext: (item.in_context ?? 1) === 1,
        addedAt: item.added_at,
        title: chart.title,
        chartType: chart.chartType
      });
      continue;
    }
    // knowledge_doc / db_table are P3 (no writers yet) — skip unknown kinds.
  }
  return out;
}

/** Sliding expiry bump for ephemeral rows touched by a turn or a preview. */
export async function slideUploadExpiry(
  env: Env,
  ctx: Identity,
  fileId: string,
  createdAt: string,
  nowMs = Date.now()
): Promise<void> {
  const expiresAt = ephemeralExpiryIso(nowMs, Date.parse(createdAt));
  await env.DB.prepare(
    'UPDATE agent_uploads SET expires_at = ? WHERE id = ? AND org_id = ? AND user_id = ? AND is_ephemeral = 1'
  )
    .bind(expiresAt, fileId, ctx.orgId, ctx.sub)
    .run();
}

/**
 * Record agent-produced workspace items after a turn persists: one
 * dashboard item per successful render_dashboard call (ref tool:<callId>,
 * resolvable from the thread's persisted tool_calls_json), plus one chart
 * item per persisted chart asset (ref chart:<chartId>). Emits
 * `workspace_item_added` per item so the console can refresh live; unknown
 * SSE types are ignored by older consoles (default branch), so this is
 * safe to add. Never throws — workspace bookkeeping must not fail turns.
 */
/** 2.2 (post-review): a render_dashboard result worth a workspace item —
 * a result object with no `error`, carrying either a DSL or a charts
 * count. Failed calls ({error}) and truncated/foreign shapes never
 * qualify. Exported for tests. */
export function isRecordableDashboardResult(result: unknown): result is Record<string, unknown> {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return false;
  const record = result as Record<string, unknown>;
  if ('error' in record) return false;
  return (
    (record.dsl !== undefined && typeof record.dsl === 'object' && record.dsl !== null) ||
    typeof record.charts === 'number'
  );
}

/** Batch App-3: a render_app/patch_app result worth a workspace item —
 * ok:true with a persisted appId. Failed calls ({error} or ok:false) create
 * no item and emit no event. Exported for tests. */
export function isRecordableAppResult(
  result: unknown
): result is Record<string, unknown> & { appId: string } {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return false;
  const record = result as Record<string, unknown>;
  if (record.ok !== true || 'error' in record) return false;
  return typeof record.appId === 'string' && !!record.appId;
}

/** Title for an app workspace item. render_app reports `title` at the top
 * level; patch_app only returns the spec, which carries the title. */
export function appTitleFromToolResult(result: Record<string, unknown>): string {
  if (typeof result.title === 'string' && result.title) return result.title;
  const spec = result.spec;
  if (spec && typeof spec === 'object' && !Array.isArray(spec)) {
    const title = (spec as Record<string, unknown>).title;
    if (typeof title === 'string' && title) return title;
  }
  return 'Untitled app';
}

export async function recordAgentToolItems(
  env: Env,
  ctx: Identity,
  threadId: string,
  messageId: string | null,
  toolCalls: unknown,
  emit: (data: Record<string, unknown>) => void
): Promise<void> {
  try {
    if (!Array.isArray(toolCalls)) return;
    // Shared superseded rule with the console (see dashboard-card-select):
    // within one turn only the LAST valid render_dashboard call is current;
    // earlier ones are superseded and get no dashboard item. Chart assets
    // are independent and still recorded per valid call.
    //
    // Batch App-3: same rule for render_app/patch_app — only the LAST valid
    // call gets an `app:<id>` item (DB-backed, so history trims cannot break
    // reload rendering).
    let lastValidDashboardId: string | null = null;
    let lastValidAppCallId: string | null = null;
    for (const call of toolCalls) {
      if (!call || typeof call !== 'object') continue;
      const record = call as { id?: unknown; name?: unknown; status?: unknown; result?: unknown };
      if (typeof record.id !== 'string' || record.status !== 'complete') continue;
      if (record.name === 'render_dashboard') {
        // 2.2 (post-review): only record VALID results. service.ts marks
        // every finished call `complete` — including {error} results — so
        // status alone cannot distinguish success from failure. Failed calls
        // (and foreign shapes) create no item and emit no event.
        if (!isRecordableDashboardResult(record.result)) continue;
        lastValidDashboardId = record.id;
      } else if (record.name === 'render_app' || record.name === 'patch_app') {
        if (!isRecordableAppResult(record.result)) continue;
        lastValidAppCallId = record.id;
      }
    }
    for (const call of toolCalls) {
      if (!call || typeof call !== 'object') continue;
      const record = call as { id?: unknown; name?: unknown; status?: unknown; result?: unknown };
      if (typeof record.id !== 'string' || record.status !== 'complete') continue;
      // Batch App-3: only the LAST valid render_app/patch_app call of the
      // turn gets a workspace item (same superseded rule as dashboards).
      // The ref points at the persisted apps row, so reload rendering reads
      // the DB and never depends on the trimmed history copy.
      if (
        (record.name === 'render_app' || record.name === 'patch_app') &&
        record.id === lastValidAppCallId
      ) {
        if (!isRecordableAppResult(record.result)) continue;
        const appId = record.result.appId;
        const appTitle = appTitleFromToolResult(record.result);
        const appItemId = await upsertThreadItem(env, ctx, threadId, {
          itemType: 'app',
          refId: `app:${appId}`,
          addedVia: 'agent_generated',
          addedInMessageId: messageId
        });
        emit({
          type: 'workspace_item_added',
          itemType: 'app',
          itemId: appItemId,
          refId: `app:${appId}`,
          title: appTitle,
          appId
        });
        continue;
      }
      if (record.name !== 'render_dashboard') {
        continue;
      }
      if (!isRecordableDashboardResult(record.result)) continue;
      const result = (record.result ?? {}) as Record<string, unknown>;
      const title = (typeof result.title === 'string' && result.title) || 'Untitled dashboard';
      const chartCount = typeof result.charts === 'number' ? result.charts : 0;
      const saved = result.saved as
        | { dashboardId?: unknown; dashboard?: { id?: unknown } }
        | undefined;
      const dashboardId =
        typeof saved?.dashboardId === 'string'
          ? saved.dashboardId
          : typeof saved?.dashboard?.id === 'string'
            ? saved.dashboard.id
            : null;
      // Superseded boards (all valid calls except the last) get no
      // dashboard item — same shared rule as the console. Their chart
      // assets are independent and still recorded below.
      if (record.id === lastValidDashboardId) {
        const itemId = await upsertThreadItem(env, ctx, threadId, {
          itemType: 'dashboard',
          refId: `tool:${record.id}`,
          addedVia: 'agent_generated',
          addedInMessageId: messageId
        });
        emit({
          type: 'workspace_item_added',
          itemType: 'dashboard',
          itemId,
          refId: `tool:${record.id}`,
          title,
          chartCount,
          dashboardId
        });
      }
      const sections = Array.isArray(result.sections) ? result.sections : [];
      for (const section of sections) {
        if (!section || typeof section !== 'object') continue;
        const sec = section as { status?: unknown; chartId?: unknown; title?: unknown };
        if (typeof sec.chartId !== 'string' || !sec.chartId) continue;
        const chartItemId = await upsertThreadItem(env, ctx, threadId, {
          itemType: 'chart',
          refId: `chart:${sec.chartId}`,
          addedVia: 'agent_generated',
          addedInMessageId: messageId
        });
        emit({
          type: 'workspace_item_added',
          itemType: 'chart',
          itemId: chartItemId,
          refId: `chart:${sec.chartId}`,
          title: typeof sec.title === 'string' ? sec.title : ''
        });
      }
    }
  } catch (error) {
    console.error('workspace item recording failed', {
      threadId,
      error: error instanceof Error ? error.message : String(error)
    });
  }
}
