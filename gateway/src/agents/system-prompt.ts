import type { Env, Identity } from '../types';
import type { VerifiedAttachment } from '../api/agent';
import { DEFAULT_AGENT_PROFILE } from './profiles';
import { buildDialectSection } from './dialects';
import { buildUploadsPromptSection } from '../api/uploads-query';
import { hasIndexedDocuments } from './attachment-docs';
import { buildThreadFilesManifest } from './thread-manifest';
import { agentBucketFor } from './attachment-docs';
import { listVisibleDataConnections } from '../connectors/connector';
import { handleModels } from '../api/semantic-models';
import { handleMetrics } from '../api/metrics';
import { handleRelationships } from '../api/semantic-relationships';
import { metricPatternTracker } from './metric-pattern-tracker';
import type { AgentRequestContext } from './request-context';
import { buildSkillPromptSection } from './skill-runtime/skill-prompt';

/**
 * Build the "Available data sources" prompt section: every visible
 * connection (name, engine, id, default marker) plus the SQL dialect rules
 * for each distinct engine present (deduped — usually one or two). Called
 * once per agent request, after the default connection is resolved.
 *
 * Cross-engine rule is load-bearing: different engines can never be combined
 * in one SQL statement, so multi-source questions must fan out to one tool
 * call per source and correlate the small result sets in-context.
 */
export async function buildDataSourcesSection(
  env: Env,
  ctx: Identity,
  defaultId: string
): Promise<string> {
  const { visible } = await listVisibleDataConnections(env, ctx);
  if (!visible.length) return '';
  const lines = visible.map(
    (candidate) =>
      `- ${candidate.name} (${candidate.db_type}, id \`${candidate.id}\`)${candidate.id === defaultId ? ' [default]' : ''}`
  );
  if (visible.some((candidate) => candidate.id === '__workspace_datasets__')) {
    lines.push(
      '- Workspace datasets use the fixed `datasets` database; inspect its generated `ds_<dataset-id>_v<version>` table names with list_tables and query them only through dataConnectionId `__workspace_datasets__`.'
    );
  }
  const engines = [...new Set(visible.map((candidate) => candidate.db_type.toLowerCase()))];
  const dialectBlocks = engines.map((engine) => {
    const representative = visible.find((candidate) => candidate.db_type.toLowerCase() === engine)!;
    return buildDialectSection(representative.db_type);
  });
  return [
    '## Available data sources',
    ...lines,
    '',
    'Every data tool accepts an optional dataConnectionId. The [default] marker is a SINGLE-SOURCE convenience only: when two or more sources are listed above, omitting dataConnectionId on a query tool (list_databases, list_tables, get_table_schema, get_table_sample, run_select_query, dashboard chart queries) is rejected — pass one of the ids above on EVERY such call, and carry the same id through the whole follow-up chain for one source (list_tables → get_table_schema → run_select_query): a database name resolved on one source means nothing on another, and SQL written for one engine will fail on another, so re-stating the id on every call is required, not optional. Catalog and dashboard-management tools (list_models, list_metrics, slayer_search, slayer_inspect, list_dashboards, update_dashboard_filter) never execute source SQL directly and accept the silent default. slayer_query executes on the resolved model\'s own data source (no dataConnectionId needed); for multi-source questions, run one slayer_query per model and join the small result sets in your reasoning. When the question involves more than one source, or asks about "each" / "all" sources, ALWAYS call list_data_sources first and then fan out one tool call per source — never assume a single source covers the question. Different engines can never be combined in a single SQL statement: there is no cross-database JOIN. To answer questions spanning sources, query each source separately (one tool call per source) and join/correlate the small result sets in your reasoning.',
    '',
    ...dialectBlocks.join('\n\n')
  ].join('\n');
}

/**
 * Lean semantic-catalog rows for prompt injection (mirrors the `list_models` /
 * `list_metrics` tool shapes — just enough for the model to pick the right
 * name and pass its id to `define_metric` or a dashboard metric section).
 */
export interface SemanticCatalogModel {
  id: string;
  name: string;
  baseTable: string;
  dimensions: string[];
}

export interface SemanticCatalogRelationship {
  id: string;
  sourceModelId: string;
  sourceModelName: string;
  targetModelId: string;
  targetModelName: string;
  sourceColumns: string[];
  targetColumns: string[];
  cardinality: string;
  isActive: boolean;
}

export interface SemanticCatalogMetric {
  id: string;
  name: string;
  modelId: string;
  aggregation: string;
  expression: string | null;
}

const SEMANTIC_CATALOG_MAX_MODELS = 20;
const SEMANTIC_CATALOG_MAX_METRICS = 40;

/**
 * Pure formatter for the "Reusable semantic layer" prompt section: models
 * and metrics the caller (or earlier agent turns) already defined. Empty
 * inputs yield '' so callers can join unconditionally. Exported for tests.
 */
export function formatSemanticCatalogSection(
  models: SemanticCatalogModel[],
  metrics: SemanticCatalogMetric[],
  relationships: SemanticCatalogRelationship[] = []
): string {
  if (models.length === 0 && metrics.length === 0) return '';
  const shownModels = models.slice(0, SEMANTIC_CATALOG_MAX_MODELS);
  const shownMetrics = metrics.slice(0, SEMANTIC_CATALOG_MAX_METRICS);
  const shownRelationships = relationships.slice(0, 40);
  const nameById = new Map(models.map((m) => [m.id, m.name]));
  const relationshipsBySource = new Map<string, SemanticCatalogRelationship[]>();
  for (const relationship of shownRelationships) {
    const list = relationshipsBySource.get(relationship.sourceModelId) ?? [];
    list.push(relationship);
    relationshipsBySource.set(relationship.sourceModelId, list);
  }
  const lines = ['## Reusable semantic layer', ''];
  if (shownModels.length > 0) {
    lines.push(
      'Models (validated table + dimension sets — build metrics on these instead of re-exploring raw tables):'
    );
    for (const m of shownModels) {
      lines.push(
        `- ${m.name} (base \`${m.baseTable}\`, dims: ${m.dimensions.join(', ') || '—'}) — id \`${m.id}\``
      );
      for (const relationship of relationshipsBySource.get(m.id) ?? []) {
        lines.push(
          `  relationships: → ${relationship.targetModelName} (${relationship.cardinality}: ${relationship.sourceColumns.join(', ')} = ${relationship.targetColumns.join(', ')}${relationship.isActive ? ', active' : ', inactive'})`
        );
      }
    }
    if (models.length > shownModels.length) {
      lines.push(`- …and ${models.length - shownModels.length} more — call list_models to browse.`);
    }
    lines.push('');
  }
  if (shownMetrics.length > 0) {
    lines.push(
      'Metrics (validated aggregations — answer matching questions with a render_dashboard section using { query: { metric } }, no table exploration needed):'
    );
    for (const met of shownMetrics) {
      const modelName = nameById.get(met.modelId) ?? met.modelId;
      const expr = met.expression ? `(${met.expression})` : '';
      lines.push(
        `- ${met.name} (${met.aggregation}${expr} on ${modelName}) — metricId \`${met.id}\``
      );
    }
    if (metrics.length > shownMetrics.length) {
      lines.push(
        `- …and ${metrics.length - shownMetrics.length} more — call list_metrics to browse.`
      );
    }
    lines.push('');
  }
  if (shownRelationships.length > 0) {
    lines.push(
      'Use relationship paths in slayer_query: dimensions/filters may use a joined field path such as `customers.region`; measures may use `sum(customers.credit)` or a joined model measure such as `customers.ltv`. Never hand-write a JOIN when a relationship covers it. Call slayer_inspect for the exact joinedFields paths when a path is not obvious.'
    );
    lines.push('');
  } else if (shownModels.length > 1) {
    lines.push(
      'No relationships are defined yet. When two models clearly share a key, call define_relationship so their fields can be combined; do not hand-write a JOIN.'
    );
    lines.push('');
  }
  lines.push(
    'When a question matches a listed metric, answer it with a render_dashboard chart section using { query: { metric } } — no table exploration, no separate query call. When it matches a model but no metric, define_metric on that model instead of hand-writing the aggregation. Only explore raw tables for questions nothing here covers — and when a hand-written aggregation proves recurring, save it with define_model/define_metric so future turns reuse it.'
  );
  return lines.join('\n');
}

async function readCatalogList<T>(response: Response): Promise<T[]> {
  try {
    const payload = (await response.json()) as { success?: boolean; data?: unknown };
    return payload.success === true && Array.isArray(payload.data) ? (payload.data as T[]) : [];
  } catch {
    return [];
  }
}

/**
 * Build the semantic-catalog prompt section from the caller's visible
 * models/metrics (same permission filter as the Models UI — the handlers
 * enforce it). Best-effort and never throws: an empty catalog or any
 * failure yields '' so a missing/unreadable semantic layer can never break
 * a turn. Called once per analysis request.
 */
export async function buildSemanticCatalogSection(env: Env, ctx: Identity): Promise<string> {
  try {
    const modelsUrl = new URL('https://gateway.internal/api/models');
    const metricsUrl = new URL('https://gateway.internal/api/metrics');
    const relationshipsUrl = new URL('https://gateway.internal/api/relationships');
    const get = (url: URL) => new Request(url.toString(), { method: 'GET' });
    const [models, metrics, relationships] = await Promise.all([
      readCatalogList<{
        id: string;
        name: string;
        baseTable: string;
        dimensions: Array<{ name: string }>;
      }>(await handleModels(env, ctx, get(modelsUrl), modelsUrl)).then((rows) =>
        rows.map((m) => ({
          id: m.id,
          name: m.name,
          baseTable: m.baseTable,
          dimensions: Array.isArray(m.dimensions) ? m.dimensions.map((d) => d.name) : []
        }))
      ),
      readCatalogList<SemanticCatalogMetric>(
        await handleMetrics(env, ctx, get(metricsUrl), metricsUrl)
      ),
      readCatalogList<SemanticCatalogRelationship>(
        await handleRelationships(env, ctx, get(relationshipsUrl), relationshipsUrl)
      )
    ]);
    return formatSemanticCatalogSection(models, metrics, relationships);
  } catch {
    return '';
  }
}

export function queryFileS3Uri(env: Env, storageKey: string): string {
  return `s3://${agentBucketFor(env)}/${storageKey}`;
}

interface QueryFileSheet {
  name: string;
  columns: string[];
  derivedKey: string | null;
  rowCount: number;
  previewRows: unknown[][];
}

export function queryFileSheetsOf(schemaJson: string | null): QueryFileSheet[] {
  if (!schemaJson) return [];
  try {
    const parsed: unknown = JSON.parse(schemaJson);
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      !Array.isArray((parsed as { sheets?: unknown }).sheets)
    )
      return [];
    const out: QueryFileSheet[] = [];
    for (const entry of (parsed as { sheets: unknown[] }).sheets) {
      if (!entry || typeof entry !== 'object') continue;
      const record = entry as Record<string, unknown>;
      if (typeof record.name !== 'string' || !record.name) continue;
      out.push({
        name: record.name,
        columns: Array.isArray(record.columns) ? (record.columns as unknown[]).map(String) : [],
        derivedKey: typeof record.derivedKey === 'string' ? record.derivedKey : null,
        rowCount: typeof record.rowCount === 'number' ? record.rowCount : 0,
        previewRows: Array.isArray(record.previewRows) ? (record.previewRows as unknown[][]) : []
      });
    }
    return out;
  } catch {
    return [];
  }
}

/** Prompt/table-summary caps: enough to answer "what is this table" without
 * bloating the system prompt. Stored preview rows are capped at the same
 * shape on upload (see buildTableSheets). */
const TABLE_SUMMARY_MAX_CHARS = 4000;
const TABLE_SUMMARY_SAMPLE_ROWS = 3;
const TABLE_SUMMARY_CELL_CHARS = 200;

/** Best-effort column types inferred from sample values (labeled, never
 * authoritative — the live query returns real types). */
function inferColumnTypes(columns: string[], previewRows: unknown[][]): string[] {
  return columns.map((_, index) => {
    const values = previewRows
      .map((row) => (Array.isArray(row) ? row[index] : undefined))
      .filter((value) => value !== null && value !== undefined && value !== '');
    if (!values.length) return 'unknown';
    if (
      values.every(
        (value) =>
          typeof value === 'number' ||
          (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)))
      )
    )
      return 'number';
    if (values.every((value) => typeof value === 'boolean')) return 'boolean';
    if (values.every((value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)))
      return 'date';
    return 'string';
  });
}

function formatCell(value: unknown): string {
  if (typeof value !== 'string') return JSON.stringify(value) ?? 'null';
  return value.length > TABLE_SUMMARY_CELL_CHARS
    ? `${value.slice(0, TABLE_SUMMARY_CELL_CHARS)}…`
    : value;
}

/**
 * Exported for tests. One short paragraph where the agent prompt lists
 * tools: attached tables are queryable via `query_file`, with the schema
 * from `schema_json` and the exact S3 key the SQL must reference. Attached
 * images/documents are listed too, with an explicit pixels affirmation —
 * without it the "captions, not pixels" rule below makes the model distrust
 * its own just-produced vision description. Empty when the turn has no
 * attachments (no prompt bloat otherwise).
 */
// Reference resolution (always on): "this / these / the image / the
// table" without a name means the current turn's new attachments when
// present, otherwise the most recently mentioned file. Stated once here
// instead of per-section so follow-ups without attachments resolve the
// same way as the attaching turn. Exported for tests.
export const REFERENCE_RESOLUTION_RULE = `## Reference resolution
When the user says "this / these / the image / the table" without naming a file: if the current message has new attachment(s) (listed under "Attached files (this turn)" above), they are the referent. Otherwise refer to the most recently mentioned file in this thread (attached earlier, or read via a tool). Say which file you are answering about when it is not named.`;

export function buildAttachmentsPromptSection(
  env: Env,
  attachments: VerifiedAttachment[] | undefined,
  historyImageNames: string[] = []
): string {
  const tables = (attachments ?? []).filter((attachment) => attachment.kind === 'table');
  const images = (attachments ?? []).filter((attachment) => attachment.kind === 'image');
  const documents = (attachments ?? []).filter((attachment) => attachment.kind === 'document');
  if (!tables.length && !images.length && !documents.length && !historyImageNames.length) return '';
  const currentLines: string[] = [];
  for (const image of images) {
    currentLines.push(
      `- "${image.name}" (image, fileId \`${image.fileId}\`) — included in the current user message as full-resolution pixels. Describe what you actually see; never downgrade a pixel-based observation to an auto-generated caption, and never distrust an earlier turn's pixel-based description just because a later caption summary is coarser.`
    );
  }
  for (const document of documents) {
    currentLines.push(
      `- "${document.name}" (document, fileId \`${document.fileId}\`) — full parsed text is inlined below the user message; answer from it.`
    );
  }
  for (const table of tables) {
    const sheets = queryFileSheetsOf(table.schemaJson);
    if (sheets.length) {
      const perSheet = sheets
        .map((sheet) => {
          const key = sheet.derivedKey ?? table.storageKey;
          const types = inferColumnTypes(sheet.columns, sheet.previewRows);
          const cols = sheet.columns.map((name, index) => `${name} (${types[index] ?? 'unknown'})`);
          const colText =
            cols.length > 12
              ? `${cols.slice(0, 12).join(', ')}… +${cols.length - 12} more`
              : cols.join(', ');
          const samples = sheet.previewRows
            .slice(0, TABLE_SUMMARY_SAMPLE_ROWS)
            .map(
              (row) =>
                `[${(Array.isArray(row) ? row : []).slice(0, sheet.columns.length).map(formatCell).join(', ')}]`
            );
          const sampleText = samples.length ? ` sample rows: ${samples.join('; ')}` : '';
          return `${sheet.name} (${sheet.rowCount} rows; S3 \`${queryFileS3Uri(env, key)}\`; columns: ${colText}${sampleText})`;
        })
        .join('; ');
      currentLines.push(
        `- "${table.name}" (table, fileId \`${table.fileId}\`) sheets: ${perSheet} — queryable with the \`query_file\` tool ({ fileId, sql, sheet? }); pass \`sheet\` to select one.`
      );
      continue;
    }
    const schema = (table.schemaJson || '').trim();
    const shortSchema = schema.length > 2000 ? `${schema.slice(0, 2000)}…[truncated]` : schema;
    currentLines.push(
      `- "${table.name}" (table, fileId \`${table.fileId}\`, S3 \`${queryFileS3Uri(env, table.storageKey)}\`)${shortSchema ? ` schema: ${shortSchema}` : ''} — queryable with the \`query_file\` tool ({ fileId, sql }).`
    );
  }
  const sections: string[] = [];
  if (currentLines.length) {
    const attachedSection = [
      '## Attached files (this turn)',
      'The user attached the following file(s) to the current message:',
      ...currentLines,
      '',
      'Table files: always SELECT with LIMIT 200 unless the user asks for a full export. The SQL must reference ONLY the listed S3 key — no other storage URIs. If a query_file call fails, answer from the schema and sample rows listed here and say the live query failed — do not give up or ask the user to retry blindly.'
    ].join('\n');
    // Backstop: per-sheet rendering is already capped (columns, sample
    // rows, cell length), but a many-sheet workbook could still bloat.
    sections.push(
      attachedSection.length > TABLE_SUMMARY_MAX_CHARS
        ? `${attachedSection.slice(0, TABLE_SUMMARY_MAX_CHARS)}…[truncated]`
        : attachedSection
    );
  }
  if (historyImageNames.length) {
    sections.push(
      [
        '## Attached earlier in this thread (re-included as pixels below)',
        'The user is asking about image(s) attached to an earlier message in this conversation. They are appended to the current user message as full-resolution pixels for reference — same fidelity as a fresh attachment. Answer from them directly; do not ask for a re-upload, and do not fall back to auto-generated captions when the pixels are present.',
        ...historyImageNames.map(
          (name) => `- "${name}" (earlier attachment, pixels included below)`
        )
      ].join('\n')
    );
  }
  return sections.join('\n');
}

/**
 * Unified App output routing (Batch App-3; replaces the removed Data Apps
 * family and the frozen dashboard creation tools).
 *
 * Every visual result of a turn — chart, dashboard, or custom interactive
 * view — is produced with the app tools only: `render_app` to create (kind
 * 'chart' | 'dashboard' | 'custom'), `get_app_spec` to read, `patch_app`
 * to revise. `render_dashboard`, `create_dashboard_from_spec` and
 * `update_dashboard_filter` are frozen and no longer bound; existing boards
 * stay viewable and `get_dashboard_spec` / `patch_dashboard` remain for
 * legacy maintenance only. English only (prompt-language gate).
 */
export const DASHBOARD_SECTION = `## Apps (unified visual output)
All visualisation requests are served by the app tools only: call \`run_select_query\` (or a metric tool) first for the data, then \`render_app\` with kind 'chart' | 'dashboard' | 'custom' and the rows embedded as spec.data.snapshot (chart kind requires it). Use \`get_app_spec\` + \`patch_app\` (with the returned baseVersion) for follow-up revisions — never re-create an app to change it. There is no separate chart/dashboard output: never reference \`render_dashboard\`, \`create_dashboard_from_spec\`, \`update_dashboard_filter\`, Data Apps, \`create_data_app\`, \`modify_data_app\` or \`validate_data_app_definition\`. Legacy boards are managed with \`get_dashboard_spec\` / \`patch_dashboard\` only. Every chart mark in a custom/chart app (bar, slice, point, line segment, table row cell that represents a value) must carry a \`data-tip="<label>: <value>"\` attribute: the sandbox shows it as a live tooltip on hover, the same way a built-in chart tooltip works.

\`source\` must be a complete, responsive single-file HTML document. Include \`<meta name="viewport" content="width=device-width,initial-scale=1">\`, size the layout with fluid units (%, flex, grid) instead of a fixed desktop canvas width, let tall views fill the viewport height (min-height: 100vh or 100%), and add a media query for narrow viewports. The same document is shown in a narrow side panel (about 480px) and in fullscreen, so it must reflow between the two rather than clipping or leaving a fixed-width column.`;

/** The App this conversation is working on: the most recently created or
 * revised app of the thread (astonish parity: one active app per session,
 * revisions stay on it as new versions). */
export interface ActiveAppSummary {
  appId: string;
  title: string;
  latestVersion: number;
}

/**
 * Per-turn pointer to the thread's active App. Without it the model only
 * knows an app from the trimmed tool digest, so a revision request tends to
 * re-run render_app and create a second app. Empty when the thread has none.
 */
export function buildActiveAppSection(app: ActiveAppSummary | null): string {
  if (!app) return '';
  return `## Active app in this conversation
The app you produced earlier in this conversation is **${app.title}** (appId \`${app.appId}\`, version ${app.latestVersion}). When the user asks to change, refine, fix, restyle or extend that same view, revise it in place: call \`get_app_spec\` with this appId, then \`patch_app\` with the returned baseVersion and the complete new spec. That creates version ${app.latestVersion + 1} of the same app. Do not call render_app for a revision, even when the change looks large. Call \`render_app\` only when the user asks for a different, new visual.`;
}

export interface SystemPromptAssemblyInput {
  dashboardId?: string;
  threadId: string;
  /** Latest App of this thread (null when none). */
  activeApp?: ActiveAppSummary | null;
  attachments: VerifiedAttachment[];
  /** Names of earlier-thread images re-included as pixels this turn
   * (resolved, not merely referenced). */
  historyImageNames?: string[];
  /** P3: refIds pinned via @ mentions this turn — rendered as 本轮引用. */
  mentionRefs?: string[];
}

/**
 * Assemble the full system prompt from its sections (extracted from
 * streamAgentReply, zero behavior change). Section probes resolved for
 * mode classification are reused here (never re-queried); sections that
 * were irrelevant to the mode decision are built fresh.
 */
export async function assembleSystemPrompt(
  env: Env,
  ctx: Identity,
  input: SystemPromptAssemblyInput,
  requestCtx: AgentRequestContext
): Promise<string> {
  const { conn, uploadsProbe, fileOnlyMode } = requestCtx;
  const attachments = input.attachments;
  const historyImageNames = input.historyImageNames ?? [];
  // File-only mode has no connection: query_file executes DuckDB
  // SQL through the connector, so the DuckDB dialect notes apply.
  const dialectSection = conn ? buildDialectSection(conn.db_type) : buildDialectSection('duckdb');
  // Multi-source listing (replaces nothing — the default-engine dialect
  // above stays first-class): every visible connection plus the dialect
  // rules of each distinct engine, so non-default sources are queryable
  // with correct syntax. Single-source setups render exactly one line
  // and one dialect block.
  const sourcesSection = conn ? await buildDataSourcesSection(env, ctx, conn.id) : '';
  // Append the per-session "repeated aggregation pattern" hint when the
  // tracker has already seen patterns cross the threshold. This is the
  // trigger condition for `define_metric` (Batch 5 §2.1) and is purely
  // a hint: the LLM decides whether to call define_metric, and the
  // budget loop is unchanged. See ./metric-pattern-tracker.ts.
  const patternHint = metricPatternTracker.hint(input.threadId);
  const contextSection = input.dashboardId
    ? `## Current session context\nYou are currently on dashboard **${input.dashboardId}**. When the user asks to create, apply, or update a filter "on this dashboard" / "here" / without naming a different dashboard, use this dashboardId directly with update_dashboard_filter — do NOT ask the user which dashboard they mean. If the user names a *different* dashboard (by title or keyword) than this one, first call list_dashboards to resolve that dashboard's id, then pass the resolved id to update_dashboard_filter — do not reuse this context id for a differently-named dashboard.`
    : `## Current session context\nThis conversation was not opened from a specific dashboard page, so you have no dashboard context. If the user asks you to create or apply a dashboard filter, call list_dashboards (optionally with a title keyword) to resolve the target dashboard's id by name — do NOT ask the user for a raw id and do NOT guess one. Only if list_dashboards returns no matching dashboard should you ask the user to confirm the name or paste its id.`;
  // Plan 008: one short paragraph where the prompt lists tools —
  // attached tables are queryable via query_file (schema from
  // schema_json, always SELECT + LIMIT 200). Empty otherwise. Earlier-
  // thread images re-included as pixels are annotated by the builder.
  const attachmentsSection = buildAttachmentsPromptSection(env, attachments, historyImageNames);
  // P2: unified thread files manifest (current pointers + earlier + generated +
  // knowledge hint). Replaces the old upload-documents paragraph —
  // buildUploadDocumentsSection listed the same files a second time with
  // contradictory guidance. The manifest is the single files section.
  const manifestSection = await buildThreadFilesManifest(
    env,
    ctx,
    input.threadId,
    attachments,
    historyImageNames,
    input.mentionRefs
  ).catch(() => '');
  // P2 manifest folded into attachmentsSection above (single files section);
  // the old separate upload-documents paragraph is intentionally dropped.
  const documentsSection = '';
  // Plan 011: the caller's persistent upload tables (My Uploads source).
  // Empty when the caller has no tables. In file-only mode reuse the
  // probe from above instead of reading the catalog twice.
  const uploadsSection = conn === null ? uploadsProbe : await buildUploadsPromptSection(env, ctx);
  // Knowledge retrieval hint: only when at least one document reached
  // `ready` (i.e. has embeddings to search). Listing it here — rather
  // than in the documents section — keeps unindexed-only callers from
  // calling a tool that can only return empty hits.
  const knowledgeSection = await hasIndexedDocuments(env, ctx)
    .then((found) =>
      found
        ? '## Knowledge base\nSome uploads are indexed for semantic search (documents, plus images via their auto-generated captions). For targeted questions answerable from a passage, call `search_knowledge` (top passages with title + section) instead of reading whole documents. Cite the document title and section in the reply.'
        : ''
    )
    .catch(() => '');
  // File-only mode: the standard instructions assume live data tools,
  // so scope the model explicitly — files are answerable, everything
  // else still needs a real data source.
  const fileOnlyNote = fileOnlyMode
    ? 'No data source is connected in this workspace. Answer from the user\'s files only: attached table files (listed under "Attached files (this turn)" above) via the `query_file` tool, persistent upload tables (listed under "Files" above) via the data tools with dataConnectionId "__uploads__" — always pass that id explicitly, there is no default connection, thread files (listed under "Thread files" above, if any) via the `read_file` / `describe_file` / `view_image` tools by fileId, and indexed passages (see "Knowledge base" above, if present) via `search_knowledge`. Do not claim to query live databases or list live schemas. Charts over file data via `render_dashboard` (inline data, or a `{ query: { sql } }` section over uploads) are fine. If the request needs anything beyond these files, briefly mention the "Add data source" button in the Data Explorer sidebar.'
    : '';
  // Reusable semantic layer (models/metrics defined earlier by the
  // user or by previous agent turns — the Agentic BI memory). Listed
  // every turn so the model reuses instead of re-exploring raw tables.
  // Skipped without a live source (metric queries need a connection).
  const semanticSection =
    conn === null ? '' : await buildSemanticCatalogSection(env, ctx).catch(() => '');
  // Agent Skills discovery (metadata only — bodies load via load_skill).
  // Best-effort: a broken skills dir yields '' and never breaks a turn.
  let skillsSection = '';
  try {
    skillsSection = buildSkillPromptSection();
  } catch {
    skillsSection = '';
  }
  return [
    dialectSection,
    sourcesSection,
    contextSection,
    buildActiveAppSection(input.activeApp ?? null),
    REFERENCE_RESOLUTION_RULE,
    attachmentsSection,
    manifestSection,
    uploadsSection,
    documentsSection,
    knowledgeSection,
    semanticSection,
    DASHBOARD_SECTION,
    skillsSection,
    fileOnlyNote,
    DEFAULT_AGENT_PROFILE.instructions,
    patternHint
  ]
    .filter(Boolean)
    .join('\n\n');
}
