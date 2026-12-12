import { tool as aiTool, zodSchema, type ModelMessage } from 'ai';
import { z } from 'zod';
import { createToolCall, finishToolCall } from '../assets';
import type { Env, Identity } from '../types';
import { uploadOwnerOrgIds } from '../api/upload-scope';
import { billingOrgId } from '../api/org-billing';
import type { VerifiedAttachment } from '../api/agent';
import {
  DEFAULT_CONNECTOR_URL,
  headersFn,
  isDataSourceAccessDeniedError
} from '../connectors/connector';
import {
  CAPABILITIES_PROMPT,
  NO_DATA_SOURCE_PROMPT,
  classifyAgentRequest,
  normalizeAgentPresentation,
  smalltalkReply
} from './request-mode';
import { createSseEmitter, type SseLoopProgress } from './sse-stream';
import {
  isProtocolMismatchError,
  persistLearnedEndpoint,
  probeOpencodeEndpoint,
  resolveRequestEffort,
  type TokenUsage
} from './model-factory';
import type { AgentCommentaryRecord, AgentLoopStepState, AgentThinkingRecord } from './loop-infra';
import { DiagCollector, ReasoningLedger } from './loop-infra';
import { generateAiText, runAgentLoopAiSdk } from './agent-loop-ai-sdk';
import { createAiSdkModel } from './model-factory';
import { assembleSystemPrompt, queryFileS3Uri, queryFileSheetsOf } from './system-prompt';
import { recordAgentToolItems } from '../api/thread-items';
import { loadLatestThreadApp } from '../api/apps';
import { resolveRequestContext } from './request-context';
import { resolveGatewayAgentModel, inferVisionSupport, type GatewayAgentModel } from './models';
import { resolveTransport } from './model-transport';
import { createAgentTools, type AgentTool, type AgentToolObserver } from './tools';
import { FILE_TOOL_NAMES } from './file-tools';

export async function persistModelUsage(
  env: Env,
  ctx: Identity,
  input: {
    sessionId: string;
    provider: string;
    modelId: string;
    usages: TokenUsage[];
    durationMs?: number;
  }
): Promise<{ inputTokens: number; outputTokens: number; totalTokens: number }> {
  const summary = input.usages.reduce<{
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
  }>(
    (total, usage) => ({
      inputTokens: total.inputTokens + (usage.inputTokens ?? 0),
      outputTokens: total.outputTokens + (usage.outputTokens ?? 0),
      totalTokens: total.totalTokens + (usage.totalTokens ?? 0)
    }),
    { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
  );
  if (!input.usages.length) return summary;
  const now = new Date().toISOString();
  await env.DB.batch(
    input.usages.map((usage) =>
      env.DB.prepare(
        'INSERT INTO agent_model_invocations (id, org_id, session_id, provider, model_id, input_tokens, output_tokens, total_tokens, status, duration_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).bind(
        crypto.randomUUID(),
        billingOrgId(ctx),
        input.sessionId,
        input.provider,
        input.modelId,
        usage.inputTokens,
        usage.outputTokens,
        usage.totalTokens,
        'ok',
        input.durationMs ?? null,
        now
      )
    )
  );
  return summary;
}

/**
 * Records a FAILED model call so the org Logs page can show it. Failures
 * previously vanished (only successes were persisted), making "400 from
 * the provider" indistinguishable from "no call happened".
 */
export async function persistInvocationError(
  env: Env,
  ctx: Identity,
  input: {
    sessionId: string;
    provider: string;
    modelId: string;
    error: unknown;
    durationMs?: number;
  }
): Promise<void> {
  try {
    const message = input.error instanceof Error ? input.error.message : 'Agent request failed.';
    const status = (input.error as { status?: unknown })?.status;
    await env.DB.prepare(
      'INSERT INTO agent_model_invocations (id, org_id, session_id, provider, model_id, input_tokens, output_tokens, total_tokens, status, status_code, error_message, duration_ms, created_at) VALUES (?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?, ?, ?)'
    )
      .bind(
        crypto.randomUUID(),
        billingOrgId(ctx),
        input.sessionId,
        input.provider,
        input.modelId,
        'error',
        typeof status === 'number' ? status : null,
        message.slice(0, 500),
        input.durationMs ?? null,
        new Date().toISOString()
      )
      .run();
  } catch {
    // Observability must never break the user-facing error path.
  }
}

/**
 * History-safe tool result: full result sets (10k-row selects) must never
 * land verbatim in `tool_calls_json` — D1 rows and history payloads would
 * explode. Keeps the shapes the console actually reads (source/file/dsl
 * citations, semantic-layer ids, errors) and samples `rows` instead.
 */
const HISTORY_RESULT_JSON_LIMIT = 32768;
/** Dashboard trim caps (2.3 post-review): keep every board renderable from
 * history. Series keep 100 points (shape fidelity for re-render, ~0.5KB
 * per series); table rows keep 25 (same as the generic rows rule); long
 * prose capped at 2000 chars. Rationale: a 2000-point series is ~10KB —
 * two charts plus their dsl mirror already exceed the 32KB history
 * budget, while 100 points render identically at card scale. */
const TRIM_DASHBOARD_SERIES_POINTS = 100;
const TRIM_DASHBOARD_TABLE_ROWS = 25;
const TRIM_DASHBOARD_TEXT_CHARS = 2000;
const TRIM_DASHBOARD_ANNOUNCE_CHARS = 500;
/** App trim: the persisted apps row (not history) is the renderable copy —
 * history keeps only the rebuild handle (appId + versionNo + title/kind)
 * plus a small spec fingerprint. Rationale: App `source` HTML is routinely
 * 50–500KB; embedding it per turn would blow the 32KB history budget on the
 * first render and starve every later turn. Reload-time rendering resolves
 * `app:<id>` thread items from the DB, never from this copy. */

/** 2.3-style App result trim: keep the rebuild handle, drop the source. */
function trimRenderAppResult(result: Record<string, unknown>): Record<string, unknown> {
  const spec = (result.spec ?? {}) as Record<string, unknown>;
  const data = (spec.data ?? {}) as Record<string, unknown>;
  const snapshot = (data.snapshot ?? {}) as Record<string, unknown>;
  const rows = Array.isArray(snapshot.rows) ? (snapshot.rows as unknown[]) : [];
  return {
    ok: result.ok,
    appId: result.appId,
    versionNo: result.versionNo,
    title: result.title,
    kind: result.kind,
    specFingerprint: {
      kind: spec.kind,
      title: spec.title,
      hasSnapshot: !!snapshot.rows,
      snapshotRows: rows.length,
      sourceChars: typeof spec.source === 'string' ? spec.source.length : 0
    },
    ...(typeof result.error === 'string'
      ? { error: capText(result.error, TRIM_DASHBOARD_ANNOUNCE_CHARS) }
      : {})
  };
}

/** True for render_app / patch_app results (full spec present). Exported for tests. */
export function isRecordableAppResultShape(result: unknown): result is Record<string, unknown> {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return false;
  const record = result as Record<string, unknown>;
  if (record.ok !== true || typeof record.appId !== 'string' || !record.appId) return false;
  const spec = record.spec;
  return (
    !!spec &&
    typeof spec === 'object' &&
    !Array.isArray(spec) &&
    typeof (spec as Record<string, unknown>).source === 'string'
  );
}

function capText(value: unknown, cap: number): unknown {
  if (typeof value !== 'string' || value.length <= cap) return value;
  return `${value.slice(0, cap)}…`;
}

function trimChartData(data: unknown): unknown {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  const record = data as Record<string, unknown>;
  const out: Record<string, unknown> = { ...record };
  if (Array.isArray(record.categories))
    out.categories = record.categories.slice(0, TRIM_DASHBOARD_SERIES_POINTS);
  if (Array.isArray(record.series)) {
    out.series = record.series.map((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
      const series = entry as Record<string, unknown>;
      if (!Array.isArray(series.data)) return series;
      return { ...series, data: (series.data as unknown[]).slice(0, TRIM_DASHBOARD_SERIES_POINTS) };
    });
  }
  return out;
}

function trimDashboardSection(section: unknown): unknown {
  if (!section || typeof section !== 'object' || Array.isArray(section)) return section;
  const record = section as Record<string, unknown>;
  if (record.type === 'chart' && record.data !== undefined) {
    return { ...record, data: trimChartData(record.data) };
  }
  if (record.type === 'table' && Array.isArray(record.rows)) {
    return { ...record, rows: (record.rows as unknown[]).slice(0, TRIM_DASHBOARD_TABLE_ROWS) };
  }
  if (record.type === 'text') {
    return { ...record, content: capText(record.content, TRIM_DASHBOARD_TEXT_CHARS) };
  }
  if (record.type === 'row' && Array.isArray(record.columns)) {
    return {
      ...record,
      columns: (record.columns as unknown[]).map((col) =>
        Array.isArray(col) ? col.map(trimDashboardSection) : col
      )
    };
  }
  return record;
}

function trimDashboardDsl(dsl: unknown): unknown {
  if (!dsl || typeof dsl !== 'object' || Array.isArray(dsl)) return dsl;
  const record = dsl as Record<string, unknown>;
  const out: Record<string, unknown> = { ...record };
  const trimList = (sections: unknown): unknown =>
    Array.isArray(sections) ? sections.map(trimDashboardSection) : sections;
  if (Array.isArray(record.sections)) out.sections = trimList(record.sections);
  if (Array.isArray(record.tabs)) {
    out.tabs = (record.tabs as Record<string, unknown>[]).map((tab) =>
      tab &&
      typeof tab === 'object' &&
      !Array.isArray(tab) &&
      Array.isArray((tab as Record<string, unknown>).sections)
        ? { ...tab, sections: trimList((tab as Record<string, unknown>).sections) }
        : tab
    );
  }
  return out;
}

/**
 * 2.3 (post-review): render_dashboard results keep their renderable core
 * in history — title/charts/counts, trimmed sections, and a parseable
 * (data-capped) dsl. Never degrades to { truncated, preview }: the
 * workspace resolve path and reload-time rendering both read this copy.
 */
function trimRenderDashboardResult(result: Record<string, unknown>): Record<string, unknown> {
  const trimmedSections = Array.isArray(result.sections)
    ? (result.sections as unknown[]).map((section) => {
        if (!section || typeof section !== 'object' || Array.isArray(section)) return section;
        const record = section as Record<string, unknown>;
        const out: Record<string, unknown> = { ...record };
        if (record.note !== undefined)
          out.note = capText(record.note, TRIM_DASHBOARD_ANNOUNCE_CHARS);
        if (record.diagnostics !== undefined)
          out.diagnostics = capText(record.diagnostics, TRIM_DASHBOARD_ANNOUNCE_CHARS);
        if (record.error !== undefined)
          out.error = capText(record.error, TRIM_DASHBOARD_ANNOUNCE_CHARS);
        return out;
      })
    : result.sections;
  const out: Record<string, unknown> = {
    ok: result.ok,
    title: result.title,
    charts: result.charts,
    stats: result.stats,
    tables: result.tables,
    tabs: result.tabs,
    executedQueries: result.executedQueries,
    failedCount: result.failedCount,
    sections: trimmedSections,
    ...(result.source !== undefined ? { source: result.source } : {}),
    ...(result.saved !== undefined ? { saved: result.saved } : {}),
    ...(result.caveat !== undefined
      ? { caveat: capText(result.caveat, TRIM_DASHBOARD_ANNOUNCE_CHARS) }
      : {}),
    ...(result.announcement !== undefined
      ? { announcement: capText(result.announcement, TRIM_DASHBOARD_ANNOUNCE_CHARS) }
      : {}),
    dsl: trimDashboardDsl(result.dsl)
  };
  let dslTruncated = false;
  try {
    const before = JSON.stringify(result.dsl ?? null).length;
    const after = JSON.stringify(out.dsl ?? null).length;
    dslTruncated = after < before;
  } catch {
    dslTruncated = false;
  }
  if (dslTruncated) out.dslTruncated = true;
  try {
    if (JSON.stringify(out).length <= HISTORY_RESULT_JSON_LIMIT) return out;
  } catch {
    return out;
  }
  // Pathological oversize (gigantic titles/metadata): drop section data
  // but keep the renderable skeleton + flag. Structure always survives.
  try {
    out.dsl = JSON.parse(
      JSON.stringify(trimDashboardDsl(result.dsl), (_key, value: unknown) => {
        if (_key === 'data' && value && typeof value === 'object' && !Array.isArray(value)) {
          return { series: [] };
        }
        if ((_key === 'rows' || _key === 'categories') && Array.isArray(value)) return [];
        return value;
      })
    ) as unknown;
  } catch {
    // keep the soft-trimmed dsl
  }
  out.dslTruncated = true;
  return out;
}

/** Exported for tests. */
export function trimToolResultForHistory(result: unknown): unknown {
  if (result === null || typeof result !== 'object') return result ?? null;
  // Dashboard renders bypass the generic rows/whole-object trim: their
  // persisted copy must stay renderable (title/counts/parseable dsl).
  if (!Array.isArray(result)) {
    const record = result as Record<string, unknown>;
    if (isRecordableAppResultShape(record)) {
      try {
        return trimRenderAppResult(record);
      } catch {
        // Fall through to the generic path on unexpected shapes.
      }
    }
    if (
      record.dsl !== undefined &&
      typeof record.dsl === 'object' &&
      record.dsl !== null &&
      Array.isArray(record.sections)
    ) {
      try {
        return trimRenderDashboardResult(record);
      } catch {
        // Fall through to the generic path on unexpected shapes.
      }
    }
  }
  try {
    const json = JSON.stringify(result, (key, value: unknown) => {
      if (key === 'rows' && Array.isArray(value)) {
        return { truncatedRowCount: value.length, rows: value.slice(0, 25) };
      }
      return value;
    });
    if (json.length <= HISTORY_RESULT_JSON_LIMIT) return JSON.parse(json) as unknown;
    return { truncated: true, preview: json.slice(0, 4000) };
  } catch {
    // Unserializable (BigInt etc.) — never fail persistence over a record.
    return null;
  }
}

export async function persistAssistantReply(
  env: Env,
  threadId: string,
  answer: string,
  chartSpecs: Record<string, unknown>[] = [],
  toolCalls: Record<string, unknown>[] = [],
  thinkings: AgentThinkingRecord[] = [],
  toolDigest = '',
  /** Public commentary between tool steps. Kept out of `answer` so the
   * console can fold it into the Run activity disclosure. */
  commentary: AgentCommentaryRecord[] = [],
  /** Turn wall-clock duration (ms): history renders "Worked for 36s" from it. */
  durationMs?: number | null
): Promise<string> {
  const now = new Date().toISOString();
  const messageId = crypto.randomUUID();
  // Summaries resolve concurrently so arrival order can interleave steps —
  // store step-sorted for deterministic history.
  const orderedThinkings = [...thinkings].sort((a, b) => a.step - b.step);
  const orderedCommentary = [...commentary]
    .filter((entry) => entry.text.trim())
    .sort((a, b) => a.step - b.step);
  const commentaryJson = orderedCommentary.length ? JSON.stringify(orderedCommentary) : null;
  const digest = toolDigest ? toolDigest.slice(0, TOOL_DIGEST_MAX_CHARS) : null;
  const duration =
    typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0
      ? Math.round(durationMs)
      : null;
  try {
    await env.DB.prepare(
      'INSERT INTO agent_messages (id, thread_id, role, content, chart_specs_json, tool_calls_json, thinking_json, tool_digest, commentary_json, duration_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
      .bind(
        messageId,
        threadId,
        'assistant',
        answer,
        chartSpecs.length ? JSON.stringify(chartSpecs) : null,
        toolCalls.length ? JSON.stringify(toolCalls) : null,
        orderedThinkings.length ? JSON.stringify(orderedThinkings) : null,
        digest,
        commentaryJson,
        duration,
        now
      )
      .run();
  } catch {
    // Legacy databases predate the P2 tool_digest column — keep the turn
    // working without it (same pattern as the plan-008 attachments_json
    // fallback in api/agent.ts).
    await env.DB.prepare(
      'INSERT INTO agent_messages (id, thread_id, role, content, chart_specs_json, tool_calls_json, thinking_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    )
      .bind(
        messageId,
        threadId,
        'assistant',
        answer,
        chartSpecs.length ? JSON.stringify(chartSpecs) : null,
        toolCalls.length ? JSON.stringify(toolCalls) : null,
        orderedThinkings.length ? JSON.stringify(orderedThinkings) : null,
        now
      )
      .run();
  }
  await env.DB.prepare('UPDATE agent_threads SET updated_at = ? WHERE id = ?')
    .bind(now, threadId)
    .run();
  return messageId;
}

/**
 * Budget conversation history newest-first under the configured budget.
 * Priority (P2): the newest turn is always kept whole; earlier assistant
 * turns keep their head plus their [Previous tool results] block (results stay
 * citable without re-querying); earlier user turns are shortened to a
 * head sketch when over budget. Whole-turn drops are the last resort —
 * long threads keep early results instead of losing them entirely.
 * Exported for tests.
 */
export const MAX_HISTORY_CHARS = 6000;
export const DEFAULT_HISTORY_MAX_CHARS = 24000;
export function historyMaxChars(env: Env): number {
  const raw = Number((env.AGENT_HISTORY_MAX_CHARS ?? '').toString().trim());
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_HISTORY_MAX_CHARS;
}
/** Head chars kept for older assistant turns (digest block always kept). */
export const HISTORY_ASSISTANT_HEAD_CHARS = 1500;
/** Head chars kept for older user turns. */
export const HISTORY_USER_HEAD_CHARS = 800;
/** Per-round tool digest cap (chars) written to agent_messages.tool_digest. */
export const TOOL_DIGEST_MAX_CHARS = 2000;

const TOOL_DIGEST_MARKER = '[Previous tool results]';

export function compactConversationHistory(
  rawHistory: { role: 'user' | 'assistant'; content: string }[],
  currentMessage: string,
  budgetChars: number = DEFAULT_HISTORY_MAX_CHARS
): { role: 'user' | 'assistant'; content: string }[] {
  const withCurrent =
    rawHistory.at(-1)?.role === 'user' && rawHistory.at(-1)?.content === currentMessage
      ? rawHistory
      : [...rawHistory, { role: 'user' as const, content: currentMessage }];
  const history: { role: 'user' | 'assistant'; content: string }[] = [];
  let budget = budgetChars;
  for (let index = withCurrent.length - 1; index >= 0; index--) {
    const turn = withCurrent[index]!;
    if (index === withCurrent.length - 1) {
      history.unshift(turn);
      budget -= turn.content.length;
      continue;
    }
    if (turn.content.length <= budget) {
      history.unshift(turn);
      budget -= turn.content.length;
      continue;
    }
    // Over budget: shorten, never silently drop when something is keepable.
    if (turn.role === 'assistant') {
      const markerAt = turn.content.indexOf(TOOL_DIGEST_MARKER);
      const digest = markerAt >= 0 ? turn.content.slice(markerAt) : '';
      const head = turn.content.slice(0, HISTORY_ASSISTANT_HEAD_CHARS);
      const shortened = digest ? `${head}…\n\n${digest}` : `${head}…`;
      if (shortened.length <= budget || history.length === 0) {
        history.unshift({ role: turn.role, content: shortened });
        budget -= shortened.length;
      }
    } else {
      const shortened = `${turn.content.slice(0, HISTORY_USER_HEAD_CHARS)}…`;
      if (shortened.length <= budget || history.length === 0) {
        history.unshift({ role: turn.role, content: shortened });
        budget -= shortened.length;
      }
    }
  }
  return history;
}

/**
 * Compress one round's tool calls into a history-safe digest line set.
 * Sources: the in-memory toolCalls records (name/args + trimmed result).
 * Entity ids (file/query/chart/dashboard) ride along so later turns can
 * cite or re-fetch without re-running. Never throws.
 */
export function buildToolDigest(calls: Record<string, unknown>[]): string {
  const lines: string[] = [];
  for (const call of calls) {
    if (!call || typeof call !== 'object') continue;
    const name = typeof call.name === 'string' ? call.name : 'unknown';
    if (call.status !== 'complete' && call.status !== undefined) continue;
    const argsJson = (() => {
      try {
        return JSON.stringify(call.args ?? {});
      } catch {
        return '{}';
      }
    })();
    const argSketch = argsJson.length > 120 ? `${argsJson.slice(0, 120)}…` : argsJson;
    let resultSketch = '';
    try {
      const resultJson = JSON.stringify((call as Record<string, unknown>).result ?? null);
      resultSketch = resultJson.length > 300 ? `${resultJson.slice(0, 300)}…` : resultJson;
    } catch {
      resultSketch = '[unserializable]';
    }
    const ids: string[] = [];
    const args = (call.args ?? {}) as Record<string, unknown>;
    for (const key of [
      'fileId',
      'queryId',
      'chartId',
      'dashboardId',
      'dashboard_id',
      'sheet',
      'appId'
    ]) {
      if (typeof args[key] === 'string' && args[key]) ids.push(`${key}=${args[key]}`);
    }
    try {
      const result = (call as Record<string, unknown>).result as Record<string, unknown> | null;
      if (result && typeof result === 'object') {
        for (const key of ['queryId', 'chartId', 'dashboardId', 'fileId', 'appId']) {
          const nested = (result.file ?? result) as Record<string, unknown>;
          if (typeof nested?.[key] === 'string' && nested[key]) ids.push(`${key}=${nested[key]}`);
        }
      }
    } catch {
      // ids are best-effort.
    }
    lines.push(
      `• ${name}(${argSketch}): ${resultSketch}${ids.length ? ` [${[...new Set(ids)].join(', ')}]` : ''}`
    );
  }
  const joined = lines.join('\n');
  return joined.length > TOOL_DIGEST_MAX_CHARS
    ? `${joined.slice(0, TOOL_DIGEST_MAX_CHARS)}…`
    : joined;
}

/** Tools bound in file-only mode (no live data source). App follow-ups need
 * `patch_app` here too, or a revision can only be expressed as a new app. */
export const FILE_ONLY_TOOL_NAMES = new Set([
  'list_databases',
  'list_tables',
  'get_table_schema',
  'get_table_sample',
  'run_select_query',
  'render_app',
  'get_app_spec',
  'patch_app',
  'read_upload_document',
  'search_knowledge',
  'get_current_time',
  'list_knowledge_documents',
  'list_session_files',
  'describe_file',
  'read_file',
  'view_image'
]);

/**
 * Narrow the bound tool set for pure-exploration questions ("what tables
 * exist", "which data sources can you connect"). Those need discovery
 * (navigation) only — binding the writer/executor tools as well costs
 * ~1.5k prefill tokens for definitions the model will never call on such
 * a turn. Conservative by design: anything that is not unambiguously
 * exploration gets the FULL set. A false narrow (model needs a withheld
 * tool) costs a wasted step, which is worse than the tokens saved, so
 * when in doubt this returns everything.
 *
 * Exported for tests.
 */
export function scopeToolsForRequest<
  T extends { name: string; category: 'navigation' | 'substantive' }
>(tools: T[], message: string, alwaysKeep: string[] = []): T[] {
  const text = message.toLowerCase().trim();
  // NOTE: "how many" is deliberately NOT an exploration trigger — counting
  // ("how many rows/orders") needs a query; only "how many <catalog nouns>"
  // would be exploration and the two are indistinguishable cheaply, so both
  // take the full set.
  const explores =
    /^(list|show|what|which|describe|有哪些|有什么|看看|列出|介绍|查询有哪些|当前有)/.test(text) ||
    /(what|which) (tables|databases|data sources?|models?|metrics?|dashboards?|columns?|fields?)/.test(
      text
    ) ||
    /(有哪些|有什么).{0,12}(表|库|数据源|模型|指标|看板|字段)/.test(text);
  if (!explores) return tools;
  // Action verbs anywhere in the message veto narrowing: "list then query",
  // "list then publish a cleaned dataset", "查一下销售额", "画个图",
  // "预览清洗结果", "对比", "计算", "多少"...
  // ("多少/how many" alone still needs a query to count.)
  const acts =
    /(create|update|define|delete|query|querie|chart|plot|analy|filter|compar|calculat|prepare|prep|clean|transform|profile|preview|publish|save|purge|查|分析|创建|新建|更新|定义|画|删除|过滤|对比|计算|多少|趋势|预测|导出|修改|清洗|清理|整理|转换|处理|剖析|预览|发布|保存|加|求)/.test(
      text.replace(/(有哪些|有什么|查询有哪些)/g, '')
    );
  if (acts) return tools;
  const narrowed = tools.filter(
    (tool) => tool.category === 'navigation' || alwaysKeep.includes(tool.name)
  );
  return narrowed.length > 0 ? narrowed : tools;
}

// ---------------------------------------------------------------------------
// Plan 008 (agent attachments P2): route verified attachments into the model
// call. Images go to vision-capable models as OpenAI-style
// `image_url` parts; documents are inlined as fenced text blocks (capped);
// tables resolve via the `query_file` tool (Step 3); audio arrives already
// transcribed, so it is persisted + rendered only.
//
// The S3 + document-text machinery lives in ./attachment-docs (shared with
// the `read_upload_document` agent tool); this module keeps the turn-level
// resolution + prompt assembly. Test-only names stay re-exported so existing
// imports keep working.
// ---------------------------------------------------------------------------

import {
  __setAgentS3ClientForTests as __setAgentS3ClientForTestsImpl,
  agentBucketFor,
  ATTACHMENT_DOC_TEXT_CAP,
  fetchAttachmentDocText,
  readAttachmentBytes
} from './attachment-docs';

/** Test hook — same pattern as `__setS3ClientForTests` in src/api/agent-files.ts. */
export const __setAgentS3ClientForTests = __setAgentS3ClientForTestsImpl;
export { ATTACHMENT_DOC_TEXT_CAP };
export { isBinaryGarbageText } from './attachment-docs';

/** Plan 008: vision payload cap (bytes) — mirrored in src/api/agent.ts (413s there). */
export const ATTACHMENT_VISION_MAX_BYTES = 10 * 1024 * 1024;

function base64Encode(bytes: Uint8Array): string {
  let binary = '';
  const CHUNK = 0x8000;
  for (let index = 0; index < bytes.length; index += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(index, index + CHUNK));
  }
  return btoa(binary);
}

/** Exported for tests. Reads the Step-3 `vision` flag when present, else the models.ts name inference. */
export function modelHasVision(model: { vision?: boolean; model: string }): boolean {
  if (typeof model.vision === 'boolean') return model.vision;
  return inferVisionSupport(model.model);
}

export interface AttachmentVisionPart {
  type: 'image_url';
  image_url: { url: string };
}

export interface ResolvedAttachmentContext {
  /** Fenced document blocks, appended to the current user turn. Empty when no documents. */
  textPrefix: string;
  /** Structured per-turn attachment manifest ("This turn's attachments"), prepended to
   * the current user message so bare "这个/this" has an explicit referent
   * even when the model skims the system prompt. Empty when no current
   * attachments. */
  manifestPrefix: string;
  /** OpenAI-style vision parts for the current user turn. Empty when no (vision-usable) images. */
  imageParts: AttachmentVisionPart[];
  /** Names of earlier-thread images actually re-included as pixels (for the
   * prompt section; empty when none resolved). */
  historyIncluded: string[];
}

/**
 * Exported for tests. Resolve the verified attachments into model-call
 * inputs, plus the thread's recent earlier images (`opts.historyImages`)
 * for follow-up turns. All user-visible fallbacks reuse the existing
 * `status` delta — no new SSE delta types. History images resolve under
 * the same vision/storage rules but skip SILENTLY (an expired/gone older
 * file must never interrupt a follow-up). Never throws: unreadable files
 * are skipped.
 */
export async function resolveAttachmentContext(
  env: Env,
  attachments: VerifiedAttachment[] | undefined,
  opts: { vision: boolean; historyImages?: VerifiedAttachment[] },
  emit: (data: Record<string, unknown>) => void
): Promise<ResolvedAttachmentContext> {
  const resolved: ResolvedAttachmentContext = {
    textPrefix: '',
    manifestPrefix: '',
    imageParts: [],
    historyIncluded: []
  };
  if (!attachments?.length && !opts.historyImages?.length) return resolved;
  // Structured per-turn manifest (prepended to the user message): one line
  // per current-turn attachment so bare demonstratives ("这个", "this")
  // resolve without a system-prompt round trip.
  if (attachments?.length) {
    const manifestLines = attachments.map(
      (attachment) => `- ${attachment.name} (${attachment.kind}, fileId \`${attachment.fileId}\`)`
    );
    resolved.manifestPrefix = `[This turn's attachments]\n${manifestLines.join('\n')}`;
  }
  const docBlocks: string[] = [];
  const docNames: string[] = [];
  for (const attachment of attachments ?? []) {
    if (attachment.kind === 'image') {
      if (!opts.vision) {
        emit({
          type: 'status',
          status: `Attached image "${attachment.name}" needs a vision-capable model — continuing with text only.`
        });
        continue;
      }
      try {
        const bytes = await readAttachmentBytes(env, attachment.storageKey);
        if (bytes.length > ATTACHMENT_VISION_MAX_BYTES) {
          emit({
            type: 'status',
            status: `Attached image "${attachment.name}" exceeds 10MB — skipped.`
          });
          continue;
        }
        resolved.imageParts.push({
          type: 'image_url',
          image_url: {
            url: `data:${attachment.mime || 'application/octet-stream'};base64,${base64Encode(bytes)}`
          }
        });
      } catch {
        emit({
          type: 'status',
          status: `Attached image "${attachment.name}" could not be loaded — continuing with text only.`
        });
      }
    } else if (attachment.kind === 'document') {
      try {
        const { text } = await fetchAttachmentDocText(env, attachment);
        docBlocks.push(`--- attachment: ${attachment.name} ---\n${text}\n--- end ---`);
        docNames.push(attachment.name);
      } catch {
        emit({
          type: 'status',
          status: `Attached document "${attachment.name}" could not be read — continuing without it.`
        });
      }
    }
    // `table` resolves via the query_file tool; `audio` arrives transcribed —
    // both are persisted + rendered only, never inlined here.
  }
  if (docBlocks.length) {
    resolved.textPrefix = `\n\n${docBlocks.join('\n\n')}`;
    emit({ type: 'status', status: `Reading attached file(s): ${docNames.join(', ')}` });
  }
  // Follow-up context: earlier-thread images ride the same vision/storage
  // path but resolve silently — current AFTER history in pixel order would
  // bury the fresh attachment, so history appends after the current turn's
  // own images. A same-fileId re-upload in the current turn already won the
  // dedup upstream (agent.ts), so no double-send here.
  for (const attachment of opts.historyImages ?? []) {
    if (attachment.kind !== 'image' || !opts.vision) continue;
    try {
      const bytes = await readAttachmentBytes(env, attachment.storageKey);
      if (bytes.length > ATTACHMENT_VISION_MAX_BYTES) continue;
      resolved.imageParts.push({
        type: 'image_url',
        image_url: {
          url: `data:${attachment.mime || 'application/octet-stream'};base64,${base64Encode(bytes)}`
        }
      });
      resolved.historyIncluded.push(attachment.name);
    } catch {
      continue;
    }
  }
  return resolved;
}

/** Prepend the per-turn attachment manifest and append inlined document
 * text to the current (last user) turn. Exported for tests. */
export function withAttachmentPrefix(
  messages: { role: 'user' | 'assistant'; content: string }[],
  textPrefix: string,
  manifestPrefix?: string
): { role: 'user' | 'assistant'; content: string }[] {
  if (!textPrefix && !manifestPrefix) return messages;
  let target = -1;
  messages.forEach((message, index) => {
    if (message.role === 'user') target = index;
  });
  if (target < 0) return messages;
  return messages.map((message, index) => {
    if (index !== target) return message;
    let content = message.content;
    if (manifestPrefix) content = `${manifestPrefix}\n\n${content}`;
    if (textPrefix) content = `${content}${textPrefix}`;
    return { ...message, content };
  });
}

/**
 * Build AI SDK history with vision parts on the last user turn.
 * Exported for tests (image-parts assertion). Replaces the inline
 * `messages.map(...)` it supersedes — string-only behavior is unchanged
 * when no vision parts resolved.
 */
export function buildHistoryMessages(
  systemPrompt: string,
  messages: { role: 'user' | 'assistant'; content: string }[],
  attachmentCtx?: ResolvedAttachmentContext
): ModelMessage[] {
  let lastUserIndex = -1;
  messages.forEach((message, index) => {
    if (message.role === 'user') lastUserIndex = index;
  });
  const visionParts = attachmentCtx?.imageParts ?? [];
  const history: ModelMessage[] = [{ role: 'system', content: systemPrompt }];
  for (const [index, message] of messages.entries()) {
    if (message.role !== 'user') {
      history.push({ role: 'assistant', content: message.content });
      continue;
    }
    if (visionParts.length > 0 && index === lastUserIndex) {
      history.push({
        role: 'user',
        content: [
          { type: 'text', text: message.content },
          ...visionParts.map((part) => ({ type: 'image' as const, image: part.image_url.url }))
        ]
      });
      continue;
    }
    history.push({ role: 'user', content: message.content });
  }
  return history;
}

// ---------------------------------------------------------------------------
// Plan 008, Step 3: read-only `query_file` tool for attached table files.
// Mirrors `run_select_query` (agents/tools.ts) — a connector-backed read
// with capped rows — with three differences: no data_connections are
// involved (the file's own derived S3 key is the only readable URI, via a
// string allowlist); MinIO credentials come exclusively from server-side
// env, never tool input; and every failure is a tool-result `{ error }`
// object, never a throw (the ReAct loop surfaces those as retryable
// without consuming quota).
// ---------------------------------------------------------------------------

export const QUERY_FILE_ROW_LIMIT = 200;
const QUERY_FILE_CELL_MAX = 1000;
const QUERY_FILE_OUTPUT_MAX = 50_000;

const QUERY_FILE_DESCRIPTION =
  "Query an attached table file (CSV/spreadsheet) with read-only SQL. Pass the fileId of an attached table and a SELECT/WITH query that reads ONLY that file's S3 key (e.g. SELECT * FROM read_csv_auto('s3://bucket/key') LIMIT 200). Always SELECT with LIMIT 200 unless the user asks for a full export. The per-file S3 keys and schemas are listed in the system prompt under \"Attached files (this turn)\".";

const QUERY_FILE_READONLY_RE = /^\s*(select|with)\b/i;
const QUERY_FILE_FORBIDDEN_RE =
  /\b(insert|update|delete|drop|create|alter|truncate|copy|grant|revoke|attach|detach|install|load|call|execute)\b/i;

/** Connector timeout for query_file (ms). Override via CONNECTOR_QUERY_TIMEOUT_MS. */
function queryFileTimeoutMs(env: Env): number {
  const raw = Number(env.CONNECTOR_QUERY_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw > 0) return Math.min(raw, 300000);
  return 30000;
}

/** Backoff between the two query_file attempts (ms). Override via CONNECTOR_QUERY_RETRY_DELAY_MS. */
function queryFileRetryDelayMs(env: Env): number {
  const raw = Number(env.CONNECTOR_QUERY_RETRY_DELAY_MS);
  if (Number.isFinite(raw) && raw >= 0) return Math.min(raw, 30000);
  return 1000;
}

class QueryFileTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`connector execute timed out after ${timeoutMs}ms`);
    this.name = 'QueryFileTimeoutError';
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * POST to the connector with a timeout and one short-backoff retry.
 * Retries network errors, timeouts and 5xx (transient); 4xx and SQL errors
 * never retry. Throws QueryFileTimeoutError on timeout, the last fetch
 * error on unreachable, and returns non-OK responses for the caller to
 * classify (4xx vs 5xx are handled differently downstream).
 */
async function fetchConnectorExecute(
  env: Env,
  baseUrl: string,
  headers: HeadersInit,
  payload: Record<string, unknown>
): Promise<Response> {
  const timeoutMs = queryFileTimeoutMs(env);
  const retryDelayMs = queryFileRetryDelayMs(env);
  const url = `${baseUrl}/connectors/execute`;
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (response.status < 500 || attempt === 2) return response;
      // 5xx: transient, back off once before the final attempt.
      await sleep(retryDelayMs);
    } catch (error) {
      lastError = error;
      const timedOut = error instanceof Error && error.name === 'AbortError';
      if (attempt === 2) {
        if (timedOut) throw new QueryFileTimeoutError(timeoutMs);
        throw error;
      }
      await sleep(retryDelayMs);
    }
  }
  throw lastError;
}

function truncateQueryCell(value: unknown): unknown {
  if (typeof value !== 'string' || value.length <= QUERY_FILE_CELL_MAX) return value;
  return `${value.slice(0, QUERY_FILE_CELL_MAX)}…[truncated]`;
}

/**
 * The only storage URIs a query_file call may reference: the file's
 * derived `s3://bucket/key`, plus the endpoint-qualified http(s) form of
 * the same key (some DuckDB S3 setups address MinIO by URL). Anything
 * else in the SQL is rejected — this is what keeps one org's file from
 * ever reading another file's rows.
 */
function allowedQueryFileUris(env: Env, storageKey: string): Set<string> {
  return allowedQueryFileUrisForKeys(env, [storageKey]);
}

function allowedQueryFileUrisForKeys(env: Env, storageKeys: string[]): Set<string> {
  const allow = new Set<string>();
  for (const key of storageKeys) {
    allow.add(`s3://${agentBucketFor(env)}/${key}`);
  }
  const endpoint = (env.MINIO_ENDPOINT || '').trim().replace(/\/+$/, '');
  if (endpoint) {
    try {
      const url = new URL(endpoint);
      for (const key of storageKeys) {
        allow.add(`${url.protocol}//${url.host}/${agentBucketFor(env)}/${key}`);
      }
    } catch {
      // Malformed endpoint — the s3:// form is still enforced.
    }
  }
  return allow;
}

export function referencesOnlyAllowed(sql: string, allow: Set<string>): boolean {
  const lowered = sql.toLowerCase();
  const allowed = [...allow].map((uri) => uri.toLowerCase());
  const TERMINATORS = new Set(["'", '"', '`', ')', ',', ';', ' ', '\t', '\n', '\r']);
  let sawAllowed = false;
  for (let i = 0; i < lowered.length; i++) {
    const isStorage =
      lowered.startsWith('s3://', i) ||
      lowered.startsWith('http://', i) ||
      lowered.startsWith('https://', i);
    if (!isStorage) continue;
    const hit = allowed.find((uri) => lowered.startsWith(uri, i));
    const end = hit ? i + hit.length : -1;
    if (hit && (end >= lowered.length || TERMINATORS.has(lowered[end]!))) {
      sawAllowed = true;
      i = end - 1;
      continue;
    }
    return false;
  }
  return sawAllowed;
}

interface QueryFileUploadRow {
  id: string;
  name: string;
  kind: string;
  storage_key: string;
  schema_json: string | null;
  expires_at: string;
  is_ephemeral: number | null;
}

/**
 * Exported for tests. Runs one read-only DuckDB query against an attached
 * table file. Returns `{ file, columns, rows, rowCount }` (rows capped at
 * 200, cells truncated) or `{ error }` — never throws across this
 * boundary, per the plan's tool-result-strings-only contract.
 */
export async function runQueryFile(
  env: Env,
  ctx: Identity,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  try {
    return await runQueryFileInner(env, ctx, args);
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'File query failed.' };
  }
}

async function runQueryFileInner(
  env: Env,
  ctx: Identity,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const fileId = typeof args.fileId === 'string' ? args.fileId.trim() : '';
  const sql = typeof args.sql === 'string' ? args.sql.trim() : '';
  if (!fileId) return { error: 'query_file error: fileId is required.' };
  if (!sql) return { error: 'query_file error: sql is required.' };
  if (!env.MINIO_ENDPOINT || !env.MINIO_ACCESS_KEY || !env.MINIO_SECRET_KEY) {
    return { error: 'query_file error: file query backend is not configured.' };
  }
  // Ownership + expiry re-check at tool time (the turn's verification in
  // src/api/agent.ts already passed, but the tool may run later and files
  // can expire or be deleted in between). Missing rows read as "not
  // found" — never 403-style leaks, same as the upload handlers.
  const row = await env.DB.prepare(
    'SELECT id, name, kind, storage_key, schema_json, expires_at, is_ephemeral FROM agent_uploads WHERE id = ? AND org_id IN (?, ?) AND user_id = ?'
  )
    .bind(fileId, ...uploadOwnerOrgIds(ctx), ctx.sub)
    .first<QueryFileUploadRow>();
  if (!row) return { error: 'query_file error: file not found.' };
  // Saved uploads never expire (only ephemeral rows age out).
  if (
    (row.is_ephemeral ?? 0) !== 0 &&
    Number.isFinite(Date.parse(row.expires_at)) &&
    Date.parse(row.expires_at) <= Date.now()
  ) {
    return { error: 'query_file error: file expired.' };
  }
  if (row.kind !== 'table') {
    return {
      error: `query_file error: "${row.name}" is not a table file (kind: ${row.kind}). query_file only queries attached table files (CSV/spreadsheets).`
    };
  }
  if (!QUERY_FILE_READONLY_RE.test(sql)) {
    return { error: 'query_file error: only read-only SELECT/WITH queries are allowed.' };
  }
  if (QUERY_FILE_FORBIDDEN_RE.test(sql)) {
    return {
      error:
        'query_file error: only read-only SELECT queries are allowed — the statement contains a forbidden keyword.'
    };
  }
  // Plan 009: per-sheet scope. Empty schema_json keeps EXACT legacy
  // behavior (raw-key scope); a null-derived sheet (CSV) falls back to the
  // same raw-key path; otherwise the allowlist is ALL derived sheet URIs.
  const sheets = queryFileSheetsOf(row.schema_json);
  const sheetArg =
    typeof args.sheet === 'string' && args.sheet.trim() ? args.sheet.trim() : undefined;
  let expected = queryFileS3Uri(env, row.storage_key);
  let allow: Set<string>;
  if (!sheets.length) {
    allow = allowedQueryFileUris(env, row.storage_key);
  } else {
    if (sheetArg !== undefined) {
      const match = sheets.find((sheet) => sheet.name === sheetArg);
      if (!match) {
        return {
          error: `query_file error: unknown sheet "${sheetArg}" for file "${row.name}" — available: ${sheets.map((sheet) => sheet.name).join(', ') || 'none'}.`
        };
      }
      if (match.derivedKey) expected = queryFileS3Uri(env, match.derivedKey);
    }
    const derivedKeys = sheets
      .map((sheet) => sheet.derivedKey)
      .filter((key): key is string => Boolean(key));
    if (!derivedKeys.length) {
      allow = allowedQueryFileUris(env, row.storage_key);
    } else {
      const keys = [...derivedKeys];
      if (sheets.some((sheet) => !sheet.derivedKey)) keys.push(row.storage_key);
      allow = allowedQueryFileUrisForKeys(env, keys);
      const primaryDerived =
        sheetArg !== undefined
          ? sheets.find((sheet) => sheet.name === sheetArg)?.derivedKey
          : sheets[0]?.derivedKey;
      if (primaryDerived) expected = queryFileS3Uri(env, primaryDerived);
    }
  }
  // Storage references are matched by PREFIX against the allowlist (not by
  // extracting whitespace-delimited tokens): upload keys may contain spaces
  // (`sanitizeFileName` keeps them), so tokenizing on whitespace truncates
  // `s3://bucket/.../Remote job Application.xlsx` to `.../Remote` and
  // wrongly rejects it. Keys can never contain quote characters (sanitized
  // at upload), so a URI match ending at a string terminator is exact — and
  // a longer key sharing the allowed prefix (`.../k-evil`) fails the
  // terminator check and is still rejected.
  if (!referencesOnlyAllowed(sql, allow)) {
    return {
      error: `query_file error: SQL must read only the attached file "${expected}" — no other storage references are allowed.`
    };
  }
  const baseUrl = env.CONNECTOR_ORIGIN || DEFAULT_CONNECTOR_URL;
  const timeoutMs = queryFileTimeoutMs(env);
  const retryDelayMs = queryFileRetryDelayMs(env);
  let response: Response;
  try {
    response = await fetchConnectorExecute(env, baseUrl, headersFn(env), {
      type: 'duckdb',
      parameters: {
        s3_endpoint: env.MINIO_ENDPOINT,
        s3_access_key: env.MINIO_ACCESS_KEY,
        s3_secret_key: env.MINIO_SECRET_KEY
      },
      sql
    });
  } catch (error) {
    if (error instanceof QueryFileTimeoutError) {
      console.error('query_file backend timed out', {
        fileId,
        orgId: ctx.orgId,
        timeoutMs,
        error: error.message
      });
      return {
        error: `query_file error: file query backend timed out after ${Math.round(timeoutMs / 1000)}s. You can still answer from the attached table's schema/columns listed in the prompt, or retry the query shortly.`
      };
    }
    console.error('query_file backend unreachable', {
      fileId,
      orgId: ctx.orgId,
      error:
        error instanceof Error
          ? `${error.name}: ${error.message.slice(0, 200)}`
          : String(error).slice(0, 200)
    });
    return {
      error:
        "query_file error: file query backend is unreachable (network error). You can still answer from the attached table's schema/columns listed in the prompt, or retry the query shortly."
    };
  }
  if (!response.ok) {
    const detail = await response.text().then(
      (text) => text.slice(0, 500),
      () => ''
    );
    if (response.status >= 500) {
      console.error('query_file backend failed', {
        fileId,
        orgId: ctx.orgId,
        status: response.status,
        detail: detail.slice(0, 200)
      });
      return {
        error: `query_file error: backend failed (${response.status})${detail ? `: ${detail}` : '.'} You can still answer from the attached table's schema/columns listed in the prompt, or retry the query shortly.`
      };
    }
    return {
      error: `query_file error: backend rejected the request (${response.status})${detail ? `: ${detail}` : '.'} Check the SQL against the attached schema (table and column names must match exactly) and retry.`
    };
  }
  const payload = (await response.json()) as {
    columns?: unknown;
    column_types?: unknown;
    rows?: unknown;
    row_count?: unknown;
  };
  const columns = Array.isArray(payload.columns)
    ? payload.columns.map((column) => String(column))
    : [];
  const columnTypes = Array.isArray(payload.column_types)
    ? (payload.column_types as unknown[])
    : [];
  const rawRows = Array.isArray(payload.rows) ? (payload.rows as unknown[][]) : [];
  let outRows = rawRows.slice(0, QUERY_FILE_ROW_LIMIT).map((raw) => {
    const record: Record<string, unknown> = {};
    columns.forEach((name, index) => {
      record[name] = truncateQueryCell(Array.isArray(raw) ? raw[index] : null);
    });
    return record;
  });
  let truncatedNote: string | null =
    rawRows.length > QUERY_FILE_ROW_LIMIT
      ? `showing ${QUERY_FILE_ROW_LIMIT} of ${rawRows.length} rows…`
      : null;
  while (JSON.stringify(outRows).length > QUERY_FILE_OUTPUT_MAX && outRows.length > 1) {
    outRows = outRows.slice(0, Math.ceil(outRows.length / 2));
    truncatedNote = `showing ${outRows.length} rows (output capped at ${QUERY_FILE_OUTPUT_MAX} chars)…`;
  }
  return {
    file: { id: row.id, name: row.name },
    columns: columns.map((name, index) => ({
      name,
      type: typeof columnTypes[index] === 'string' ? columnTypes[index] : 'String'
    })),
    rows: outRows,
    rowCount: typeof payload.row_count === 'number' ? payload.row_count : rawRows.length,
    ...(truncatedNote ? { truncated: truncatedNote } : {})
  };
}

export function createQueryFileTool(
  env: Env,
  ctx: Identity,
  observer: AgentToolObserver,
  audit: { sessionId: string }
): AgentTool {
  const schema = z.object({ fileId: z.string(), sql: z.string(), sheet: z.string().optional() });
  const execute = async (input: unknown): Promise<Record<string, unknown>> => {
    const args = input as Record<string, unknown>;
    observer.onToolStart({ name: 'query_file', args });
    const auditCall = await createToolCall(env, ctx, { ...audit, name: 'query_file', args });
    try {
      const result = await runQueryFile(env, ctx, args);
      await finishToolCall(env, { id: auditCall.id, startedAt: auditCall.startedAt, result });
      observer.onToolComplete({ name: 'query_file', result });
      return result;
    } catch (error) {
      // runQueryFile never throws by contract — this is defense-in-depth
      // so a bug here degrades to a tool error, never a failed turn.
      const result = { error: error instanceof Error ? error.message : 'File query failed.' };
      await finishToolCall(env, { id: auditCall.id, startedAt: auditCall.startedAt, result });
      observer.onToolComplete({ name: 'query_file', result });
      return result;
    }
  };
  return {
    name: 'query_file',
    description: QUERY_FILE_DESCRIPTION,
    category: 'substantive',
    schema,
    execute,
    // NOTE: no `execute` here on purpose — see createTool in tools.ts.
    // The wrapper's execute is the single source of truth; handing one to
    // the AI SDK would run every query_file call twice.
    ai: aiTool({
      description: QUERY_FILE_DESCRIPTION,
      inputSchema: zodSchema(schema)
    })
  };
}

export async function streamAgentReply(
  env: Env,
  ctx: Identity,
  input: {
    threadId: string;
    message: string;
    messages?: { role: string; content: string }[];
    modelId?: string;
    dashboardId?: string;
    reasoningEffort?: string;
    locale?: string;
    attachments?: import('../api/agent').VerifiedAttachment[];
    historyAttachments?: import('../api/agent').VerifiedAttachment[];
    mentionRefs?: string[];
  }
): Promise<Response> {
  // TTFT observability (Oct 2026: users report ~4s to first thinking on
  // thin networks). One log line per message: pre = model/history setup
  // before streaming starts, ttft = setup-to-first visible delta.
  const tEntry = performance.now();
  let selectedModel = await resolveGatewayAgentModel(env, ctx, input.modelId);
  // Tenant-native OpenCode models without an explicit endpoint get one
  // probed (chat first, responses on 404/500) and learned into the DB, so
  // the caller never picks — and every later request skips the probe.
  if (
    (selectedModel.tier === 'org' || selectedModel.tier === 'personal') &&
    selectedModel.nativeProviderSlug === 'opencode' &&
    !selectedModel.endpoint
  ) {
    const learned = await probeOpencodeEndpoint(env, selectedModel, input.threadId);
    if (learned) {
      selectedModel = { ...selectedModel, endpoint: learned };
      void persistLearnedEndpoint(env, selectedModel.id, learned);
    }
  }
  // P2 thinking-strength picker: validated per-request override (undefined
  // = env default). Computed once against the final model and reused by
  // every model construction below.
  const effortOverride = resolveRequestEffort(input.reasoningEffort, selectedModel);
  // Conversation history is client-supplied plain user/assistant text (no
  // tool-call coherence to preserve — tool traffic lives server-side), so
  // old turns can be dropped wholesale. The previous `.slice(-12)` kept up
  // to 12 FULL turns: long sessions accumulated ~6k+ tokens of history and
  // every follow-up paid the full prefill again (measured 8k/call), with
  // TTFT degrading as the chat grew. Budget newest-first instead: always
  // the newest turn, older turns while they fit. ~6k chars ≈ 1.5k tokens.
  const rawHistory = (input.messages || [])
    .filter(
      (item): item is { role: 'user' | 'assistant'; content: string } =>
        (item.role === 'user' || item.role === 'assistant') && typeof item.content === 'string'
    )
    .slice(-12);
  const messages = compactConversationHistory(rawHistory, input.message, historyMaxChars(env));

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const tStreamStart = performance.now();
      // Tracks whether the stream has been torn down. Every SSE event — not just
      // `thinking-delta` — funnels through `emit`, and some of those emits can be
      // triggered from async callbacks (e.g. a late DeltaBatcher timer) whose
      // timing races with controller.close(). Once closed, emitting again throws
      // "Invalid state: Controller is already closed", and because it happens
      // inside a timer callback (untethered from the request stack) it is
      // uncatchable here and would crash the whole process.
      // Progress snapshot for the [agent-ttft] line (mutated by the ReAct
      // loop below). Declared up here — not next to the loop — because the
      // early-return paths (smalltalk/capabilities/no-data-source) also
      // emit done, and referencing a later `const` from emit would throw a
      // TDZ ReferenceError that the emit try/catch would swallow as a
      // closed controller.
      const loopProgress: SseLoopProgress = { steps: 0, inputChars: 0, tools: 0 };
      const emitter = createSseEmitter({
        controller,
        model: selectedModel.model,
        transport: resolveTransport(selectedModel),
        driver: 'aisdk',
        threadIdPrefix: input.threadId.slice(0, 8),
        tEntry,
        tStreamStart,
        progress: loopProgress
      });
      const emit = emitter.emit;
      const chartSpecs: Record<string, unknown>[] = [];
      try {
        // Plan 008: resolve the current turn's verified attachments (plus
        // the thread's recent images for follow-ups) before
        // classification — attached files force the full analysis path (a
        // "hi" with an image still needs vision/doc-inlining) and every
        // fallback below is text-only safe.
        const attachments = input.attachments ?? [];
        const historyAttachments = input.historyAttachments ?? [];
        const attachmentCtx = await resolveAttachmentContext(
          env,
          attachments,
          { vision: modelHasVision(selectedModel), historyImages: historyAttachments },
          emit
        );
        const requestMessages = withAttachmentPrefix(
          messages,
          attachmentCtx.textPrefix,
          attachmentCtx.manifestPrefix
        );
        const requestMode =
          attachments.length + historyAttachments.length > 0
            ? 'analysis'
            : classifyAgentRequest(input.message);
        if (requestMode === 'smalltalk') {
          const answer = smalltalkReply(input.message);
          await persistAssistantReply(env, input.threadId, answer);
          emit({ type: 'text-delta', text: answer });
          emit({ type: 'done' });
          return;
        }

        if (requestMode === 'capabilities') {
          emit({ type: 'status', status: 'Preparing a concise overview…' });
          let outCap: Awaited<ReturnType<typeof generateAiText>>;
          try {
            const aiModelCap = await createAiSdkModel(
              env,
              selectedModel,
              input.threadId,
              effortOverride,
              undefined,
              undefined
            );
            outCap = await generateAiText(aiModelCap, [
              { role: 'system', content: CAPABILITIES_PROMPT },
              ...requestMessages
            ]);
          } catch (error) {
            if (!isProtocolMismatchError(error)) throw error;
            const primary = await createAiSdkModel(
              env,
              selectedModel,
              input.threadId,
              effortOverride,
              undefined,
              undefined
            );
            const flipped = await createAiSdkModel(
              env,
              selectedModel,
              input.threadId,
              effortOverride,
              undefined,
              undefined,
              {
                forceResponses: !primary.useResponses
              }
            );
            outCap = await generateAiText(flipped, [
              { role: 'system', content: CAPABILITIES_PROMPT },
              ...requestMessages
            ]);
          }
          const answer = normalizeAgentPresentation(outCap.text.trim());
          const modelUsages = outCap.usage ? [outCap.usage] : [];
          if (!answer) throw new Error('The model returned an empty response.');
          const usage = await persistModelUsage(env, ctx, {
            sessionId: input.threadId,
            provider: selectedModel.provider,
            modelId: selectedModel.model,
            usages: modelUsages,
            durationMs: Math.round(performance.now() - tEntry)
          });
          await persistAssistantReply(env, input.threadId, answer);
          emit({ type: 'text-delta', text: answer });
          emit({ type: 'usage', usage });
          emit({ type: 'done' });
          return;
        }

        const diagEnabled = env.AGENT_DIAG === '1' || env.AGENT_DIAG === 'true';
        const diag = diagEnabled ? new DiagCollector() : undefined;

        emit({ type: 'status', status: 'Inspecting data context…' });

        const requestCtx = await resolveRequestContext(env, ctx, {
          attachments
        });
        const { conn, fileOnlyMode } = requestCtx;
        if (conn === null) emit({ type: 'notice', code: 'no_data_source' });
        if (conn === null && !fileOnlyMode) {
          // No data source connected at all is a normal, self-serviceable
          // state (as opposed to DataSourceAccessDeniedError, which the user
          // can't fix themselves) — answer conversationally without binding
          // any data tools instead of hard-erroring the whole request. This
          // is what lets greetings, "who are you", and general capability
          // questions still work with nothing connected yet; the model is
          // told about the missing connection so it only mentions it when
          // the user's request actually needed data access.
          // Plan 008: vision/doc attachments need no data source, so they
          // still apply on this path.
          const noDataHistory = buildHistoryMessages(
            NO_DATA_SOURCE_PROMPT,
            requestMessages,
            attachmentCtx
          );
          let outNoData: Awaited<ReturnType<typeof generateAiText>>;
          try {
            const aiModelNoData = await createAiSdkModel(
              env,
              selectedModel,
              input.threadId,
              effortOverride,
              undefined,
              undefined
            );
            outNoData = await generateAiText(aiModelNoData, noDataHistory);
          } catch (error) {
            if (!isProtocolMismatchError(error)) throw error;
            const primary = await createAiSdkModel(
              env,
              selectedModel,
              input.threadId,
              effortOverride,
              undefined,
              undefined
            );
            const flipped = await createAiSdkModel(
              env,
              selectedModel,
              input.threadId,
              effortOverride,
              undefined,
              undefined,
              {
                forceResponses: !primary.useResponses
              }
            );
            outNoData = await generateAiText(flipped, noDataHistory);
          }
          const answer = normalizeAgentPresentation(outNoData.text.trim());
          const modelUsages = outNoData.usage ? [outNoData.usage] : [];
          if (!answer) throw new Error('The model returned an empty response.');
          const usage = await persistModelUsage(env, ctx, {
            sessionId: input.threadId,

            provider: selectedModel.provider,
            modelId: selectedModel.model,
            usages: modelUsages,
            durationMs: Math.round(performance.now() - tEntry)
          });
          await persistAssistantReply(env, input.threadId, answer);
          emit({ type: 'text-delta', text: answer });
          emit({ type: 'usage', usage });
          emit({ type: 'done' });
          return;
        }

        const toolCalls: Record<string, unknown>[] = [];
        const stepState: AgentLoopStepState = { current: 0 };
        // Start timestamps for durationMs, stacked per tool name so back to
        // back same-name calls (e.g. a guided list_tables retry) pair up
        // correctly with their completion.
        const toolStartTimes = new Map<string, number[]>();
        const toolObserver: AgentToolObserver = {
          onToolStart: ({ name, args }) => {
            // Stable id shared with the persisted tool_calls_json row below:
            // the console adopts it as the call id so live tiles, history
            // reloads and workspace refs all address the same call.
            const toolCallId = crypto.randomUUID();
            emit({ type: 'tool-call', tool: name, args, step: stepState.current, toolCallId });
            const starts = toolStartTimes.get(name) ?? [];
            starts.push(Date.now());
            toolStartTimes.set(name, starts);
            toolCalls.push({
              id: toolCallId,
              name,
              args,
              step: stepState.current,
              status: 'running'
            });
          },
          onToolComplete: ({ name, result }) => {
            const startedAt = toolStartTimes.get(name)?.pop();
            // Patch the matching in-flight record in place: history rows
            // then carry step + real result + duration instead of piling up
            // as identical step-less, result-less entries.
            let completedId: string | undefined;
            for (let index = toolCalls.length - 1; index >= 0; index -= 1) {
              const record = toolCalls[index] as Record<string, unknown>;
              if (record.name !== name || record.status !== 'running') continue;
              completedId = typeof record.id === 'string' ? record.id : undefined;
              // A tool that returns { error } FAILED — it must not be
              // recorded as complete, or the chat renders a green check for
              // a failed call. The audit table already derives failed from
              // the same field (finishToolCall); history must agree.
              const failed =
                result !== null &&
                typeof result === 'object' &&
                typeof (result as Record<string, unknown>).error === 'string';
              record.status = failed ? 'failed' : 'complete';
              record.result = trimToolResultForHistory(result);
              if (startedAt !== undefined) {
                record.durationMs = Math.max(0, Date.now() - startedAt);
              }
              break;
            }
            emit({
              type: 'tool-complete',
              tool: name,
              result,
              step: stepState.current,
              ...(completedId ? { toolCallId: completedId } : {})
            });
            // NOTE: dashboard cards render from the render_dashboard result
            // (data/dashboard part) — pushing per-chart specs here as well
            // would render everything twice, so chartSpecs stays empty.
          }
        };
        // File-only mode (no live source, but answerable files exist):
        // every bound tool resolves without a default connection —
        // `query_file` reads attached tables by S3 key, and the read-only
        // data tools serve the uploads catalog when called with
        // dataConnectionId "__uploads__" (see `runUploadsAgentTool`).
        // Writers and live-source tools stay unbound so the model cannot
        // wander into calls that require a real connection.
        // P2 session file tools stay bound in file-only mode (thread reads
        // need no live source); read_upload_document keeps its alias role.
        let tools = fileOnlyMode
          ? [
              ...createAgentTools(env, ctx, toolObserver, {
                sessionId: input.threadId,
                dashboardId: input.dashboardId
              }).filter((toolRef) => FILE_ONLY_TOOL_NAMES.has(toolRef.name)),
              createQueryFileTool(env, ctx, toolObserver, { sessionId: input.threadId })
            ]
          : scopeToolsForRequest(
              createAgentTools(env, ctx, toolObserver, {
                sessionId: input.threadId,
                dashboardId: input.dashboardId
              }),
              input.message,
              // P2: a thread with files must keep its file tools — exploration
              // narrowing drops substantive tools (read_file/view_image).
              FILE_TOOL_NAMES
            );
        // Plan 008: turns with table attachments bind the read-only
        // query_file tool (appended after narrowing so exploration-mode
        // narrowing cannot drop it — same treatment as run_select_query
        // gets via the substantive category + quota below). Skipped in
        // file-only mode, where query_file is already the whole tool set.
        if (!fileOnlyMode && attachments.some((attachment) => attachment.kind === 'table')) {
          tools.push(createQueryFileTool(env, ctx, toolObserver, { sessionId: input.threadId }));
        }
        // Agent Skills: discovery/activation tools ride every turn (all
        // modes, including file-only and Responses-shallowed sets — their
        // schemas are shallow). Appended after narrowing/filtering so
        // exploration narrowing can never drop them.
        try {
          const { buildSkillTools } = await import('./skill-runtime/skill-tools');
          tools.push(
            ...buildSkillTools(env, ctx, toolObserver, {
              sessionId: input.threadId,
              dashboardId: input.dashboardId
            })
          );
        } catch {
          // Skills must never break a turn — a loader failure degrades to
          // no skill tools this turn.
        }
        // NOTE (2026-11): tool input schemas used to exceed the Responses API
        // JSON-schema depth cap (render_dashboard's DashboardDSL object hit
        // depth 20) and 400'd every turn for Responses-shaped models, so the
        // deep tools were stripped here. The deep inputs are now JSON strings
        // (dslJson/opsJson), every tool is within the cap (see
        // tool-schema-depth.test.ts), and this filter is intentionally gone —
        // do not reintroduce model-family special-casing for schema depth.
        // Plan 008: also handle the file attachment case here after the
        // isResponses filter (order matters: file tool must survive narrowing).
        // Already handled above — this second push is a no-op keeper for the
        // catalog probe not to have reordered the logic.
        // P2: view_image pixels need a vision-capable model. Without vision
        // the tool degrades to caption-only: strip the pixel payload so no
        // dataUrl rides the loop, and say so explicitly in the result.
        if (!modelHasVision(selectedModel)) {
          const viewImage = tools.find((t) => t.name === 'view_image');
          if (viewImage) {
            const pixelExecute = viewImage.execute;
            viewImage.execute = async (args: Record<string, unknown>) => {
              const result = await pixelExecute(args);
              if (result && typeof result === 'object' && '__viewImage' in result) {
                const { __viewImage: _dropped, ...rest } = result as Record<string, unknown>;
                return {
                  ...rest,
                  viewed: false,
                  note: 'This model cannot take image input — pixels withheld. Answer from the caption only and say the image could not be viewed directly.'
                };
              }
              return result;
            };
          }
        }
        loopProgress.tools = tools.length;
        const activeApp = await loadLatestThreadApp(
          env,
          ctx.organizationId ?? ctx.orgId,
          input.threadId
        ).catch(() => null);
        const systemPrompt = await assembleSystemPrompt(
          env,
          ctx,
          {
            dashboardId: input.dashboardId,
            threadId: input.threadId,
            activeApp,
            attachments,
            historyImageNames: attachmentCtx.historyIncluded,
            mentionRefs: input.mentionRefs
          },
          requestCtx
        );
        const ledger = new ReasoningLedger();
        const toolsByName = new Map<string, AgentTool>(
          tools.map((toolRef) => [toolRef.name, toolRef])
        );
        const history = buildHistoryMessages(systemPrompt, requestMessages, attachmentCtx);

        // Same input contract and SSE event sequence on both drivers.
        // thinkings rides alongside toolCalls: the loop appends per-step
        // rounds (text immediately, model summary when it lands) for
        // persistence into thinking_json.
        const thinkings: AgentThinkingRecord[] = [];
        const loopInputBase = {
          env,
          ctx,
          toolsByName,
          history,
          toolCalls,
          thinkings,
          locale: input.locale,
          step: stepState,
          emit,
          ledger,
          diag,
          audit: { sessionId: input.threadId },
          progress: loopProgress
        };
        let finalAnswer: string;
        let usages: TokenUsage[];
        let commentary: AgentCommentaryRecord[];
        try {
          const primaryModel = await createAiSdkModel(
            env,
            selectedModel,
            input.threadId,
            effortOverride,
            ledger,
            diag
          );
          ({ finalAnswer, usages, commentary } = await runAgentLoopAiSdk({
            ...loopInputBase,
            aiModel: primaryModel
          }));
        } catch (error) {
          if (!isProtocolMismatchError(error)) throw error;
          // Protocol mismatch (e.g. chat vs responses) — retry once with the alternative wire shape.
          // Rebuild fresh history/state so the retry is clean (no partial tool results from the failed attempt).
          const retryHistory = buildHistoryMessages(systemPrompt, requestMessages, attachmentCtx);
          const retryToolCalls: Record<string, unknown>[] = [];
          const retryThinkings: AgentThinkingRecord[] = [];
          const retryStepState: AgentLoopStepState = { current: 0 };
          const retryProgress: SseLoopProgress = { steps: 0, inputChars: 0, tools: tools.length };
          const retryLedger = new ReasoningLedger();
          const primaryForShape = await createAiSdkModel(
            env,
            selectedModel,
            input.threadId,
            effortOverride,
            undefined,
            undefined
          );
          const flippedModel = await createAiSdkModel(
            env,
            selectedModel,
            input.threadId,
            effortOverride,
            retryLedger,
            diag,
            {
              forceResponses: !primaryForShape.useResponses
            }
          );
          ({ finalAnswer, usages, commentary } = await runAgentLoopAiSdk({
            env,
            ctx,
            toolsByName,
            history: retryHistory,
            toolCalls: retryToolCalls,
            thinkings: retryThinkings,
            locale: input.locale,
            step: retryStepState,
            emit,
            ledger: retryLedger,
            diag,
            audit: { sessionId: input.threadId },
            progress: retryProgress,
            aiModel: flippedModel
          }));
          // Propagate retry state back to the outer scope for persistence.
          toolCalls.splice(0, toolCalls.length, ...retryToolCalls);
          thinkings.splice(0, thinkings.length, ...retryThinkings);
          stepState.current = retryStepState.current;
          loopProgress.steps = retryProgress.steps;
          loopProgress.inputChars = retryProgress.inputChars;
        }

        if (!finalAnswer.trim()) throw new Error('The model returned an empty response.');
        const answer = normalizeAgentPresentation(finalAnswer);
        emit({ type: 'text-delta', text: answer });
        // Tail-latency fix: the client already shows the full answer, but
        // its action bar stays hidden until `done` arrives — so the two
        // independent D1 writes run concurrently instead of serially.
        // recordAgentToolItems still follows (it needs the persisted
        // message id, and its workspace_item_added emits must precede
        // `done`: the console stops reading the stream at `done`).
        // P2: this round's tool calls are compressed into a history-safe
        // digest (buildToolDigest) so later turns can cite results without
        // re-running tools.
        const replyPromise = persistAssistantReply(
          env,
          input.threadId,
          answer,
          chartSpecs,
          toolCalls,
          thinkings,
          buildToolDigest(toolCalls),
          commentary,
          performance.now() - tEntry
        );
        const usagePromise = persistModelUsage(env, ctx, {
          sessionId: input.threadId,
          provider: selectedModel.provider,
          modelId: selectedModel.model,
          usages,
          durationMs: Math.round(performance.now() - tEntry)
        });
        const assistantMessageId = await replyPromise;
        const usage = await usagePromise;
        // Session workspace: record agent-generated dashboards/charts (ref
        // tool:<callId> / chart:<chartId>) and push workspace_item_added so
        // the console panel updates live. Best-effort, never fails the turn.
        await recordAgentToolItems(env, ctx, input.threadId, assistantMessageId, toolCalls, emit);
        emit({ type: 'usage', usage });
        emit({ type: 'done' });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Agent request failed.';
        // Persist the failure for the org Logs page (fire-and-forget inside
        // the helper — observability never breaks this path).
        await persistInvocationError(env, ctx, {
          sessionId: input.threadId,

          provider: selectedModel.provider,
          modelId: selectedModel.model,
          error,
          durationMs: Math.round(performance.now() - tEntry)
        });
        // A "no visible data source" denial will not clear on retry — surface
        // it as non-retryable so the frontend does not offer a useless retry.
        // (NoDataSourceConfiguredError never reaches here: it's caught and
        // handled as a graceful conversational fallback above.)
        emit({
          type: 'error',
          error: message,
          retryable: isDataSourceAccessDeniedError(error) ? false : true,
          code: isDataSourceAccessDeniedError(error) ? 'access_denied' : undefined
        });
      } finally {
        emitter.dispose();
        controller.close();
      }
    }
  });
  return new Response(stream, {
    headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform' }
  });
}
