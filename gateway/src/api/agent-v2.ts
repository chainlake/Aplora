import {
  createUIMessageStream,
  createUIMessageStreamResponse,
  stepCountIs,
  streamText,
  tool as aiTool,
  zodSchema,
  type ModelMessage,
  type Tool,
  type UIMessage
} from 'ai';
import { failure } from '../lib/http';
import { billingOrgId, checkQuotaExceeded } from './org-billing';
import { requireMfaComplianceForActiveOrg } from '../auth/mfa-enforcement';
import {
  createAiSdkModel,
  persistLearnedEndpoint,
  positiveIntEnv,
  probeOpencodeEndpoint,
  resolveRequestEffort
} from '../agents/model-factory';
import { resolveGatewayAgentModel } from '../agents/models';
import { createAgentTools, type AgentTool } from '../agents/tools';
import { FILE_TOOL_NAMES } from '../agents/file-tools';
import {
  buildHistoryMessages,
  buildToolDigest,
  compactConversationHistory,
  createQueryFileTool,
  historyMaxChars,
  modelHasVision,
  persistAssistantReply,
  persistInvocationError,
  persistModelUsage,
  resolveAttachmentContext,
  scopeToolsForRequest,
  trimToolResultForHistory,
  withAttachmentPrefix
} from '../agents/service';
import type { AgentThinkingRecord } from '../agents/loop-infra';
import { extractAiSdkReasoning, summarizeThinkingStep } from '../agents/agent-loop-ai-sdk';
import { assembleSystemPrompt } from '../agents/system-prompt';
import { resolveRequestContext } from '../agents/request-context';
import {
  CAPABILITIES_PROMPT,
  classifyAgentRequest,
  NO_DATA_SOURCE_PROMPT,
  normalizeAgentPresentation,
  smalltalkReply
} from '../agents/request-mode';
import {
  DEFAULT_NAV_TOOL_LIMIT,
  DEFAULT_SUBSTANTIVE_TOOL_LIMIT,
  invokeToolWithHeartbeat,
  quotaExhaustedResult
} from '../agents/loop-infra';
import {
  ATTACHMENT_ID_RE,
  isUploadExpired,
  loadHistoryImages,
  loadThreadHistory,
  shouldAutoIncludeHistoryImages,
  toVerifiedAttachment,
  truncateThreadToCount,
  type VerifiedAttachment
} from '../api/agent';
import { slideEphemeralExpiry } from '../api/agent-files';
import { upsertThreadItem } from '../api/thread-items';
import { recordAgentToolItems } from '../api/thread-items';
import { parsePinBody, pinSessionItem, PinError } from '../api/session-pins';
import type { Env, Identity } from '../types';

/**
 * Batch 4 — official UIMessage stream at parity with the legacy path.
 *
 * - Same parallel path (`/api/ai-chat/stream-v2`); legacy SSE untouched.
 * - `streamText` owns the multi-step ReAct loop (`stopWhen: stepCountIs(24)`);
 *   each bound tool's `execute` wraps the existing connector implementation
 *   with the same quota/audit/heartbeat guarantees as the legacy manual loop.
 * - History, attachments (vision/doc/table), @ mentions, thinking summaries
 *   and workspace items all mirror `handleAgentStream`/`streamAgentReply`:
 *   the only difference is the wire protocol (official UIMessage stream
 *   instead of custom SSE), so turns stay mutually intelligible in history.
 * - Attachment fallbacks that the legacy path surfaces as `status` SSE
 *   deltas ride here as transient `data-status` parts.
 */

const MAX_AGENT_STEPS = 24;

/** Plain-text user/assistant turns out of a UIMessage transcript. */
function textTurnsOf(messages: UIMessage[]): { role: 'user' | 'assistant'; content: string }[] {
  const out: { role: 'user' | 'assistant'; content: string }[] = [];
  for (const message of messages ?? []) {
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    const text = (message.parts ?? [])
      .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
      .map((part) => (typeof part.text === 'string' ? part.text : ''))
      .join('\n');
    out.push({ role: message.role, content: text });
  }
  return out;
}

function reasoningTextOf(step: { reasoning?: unknown }): string {
  const parts = (step as { reasoning?: unknown }).reasoning;
  if (!Array.isArray(parts)) {
    const fallback = (step as { reasoningText?: unknown }).reasoningText;
    return typeof fallback === 'string' ? fallback : '';
  }
  return parts
    .map((part) =>
      part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
        ? ((part as { text: string }).text as string)
        : ''
    )
    .join('');
}

export async function handleAgentStreamV2(
  env: Env,
  ctx: Identity,
  request: Request
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  // Usage-based billing: block new turns once the org exhausted its
  // monthly token allowance (402 with upgrade hint; no partial work).
  const quotaBlock = await checkQuotaExceeded(env, billingOrgId(ctx), 'tokens');
  if (quotaBlock) return quotaBlock;

  const body = (await request.json()) as {
    threadId?: string | null;
    messages?: UIMessage[];
    modelId?: string;
    dashboardId?: string;
    reasoningEffort?: string;
    locale?: string;
    title?: string;
    keepMessageCount?: number;
    attachments?: { fileId?: string; kind?: string; sheet?: string }[];
    mentions?: { type?: unknown; id?: unknown; ref?: unknown }[];
  };
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return failure('messages[] is required.');
  }
  if (
    body.reasoningEffort !== undefined &&
    (typeof body.reasoningEffort !== 'string' || body.reasoningEffort.length > 32)
  ) {
    return failure('reasoningEffort must be a short string.');
  }
  if (body.locale !== undefined && (typeof body.locale !== 'string' || body.locale.length > 16)) {
    return failure('locale must be a short string.');
  }
  if (body.attachments !== undefined && !Array.isArray(body.attachments)) {
    return failure('attachments must be an array.');
  }
  if (Array.isArray(body.attachments) && body.attachments.length > 10) {
    return failure('Too many attachments (max 10).');
  }
  if (Array.isArray(body.attachments)) {
    for (const attachment of body.attachments) {
      if (
        !attachment ||
        typeof attachment !== 'object' ||
        typeof attachment.fileId !== 'string' ||
        !ATTACHMENT_ID_RE.test(attachment.fileId)
      ) {
        return failure('Each attachment needs a valid fileId.');
      }
    }
  }
  if (body.mentions !== undefined) {
    if (!Array.isArray(body.mentions)) return failure('mentions must be an array.', 400);
    if (body.mentions.length > 10) return failure('Too many mentions (max 10).', 400);
    for (const mention of body.mentions) {
      if (!mention || typeof mention !== 'object')
        return failure('Each mention needs type + id/ref.', 400);
    }
  }

  if (typeof body.threadId === 'string' && body.threadId) {
    const thread = await env.DB.prepare(
      'SELECT id FROM agent_threads WHERE id = ? AND org_id = ? AND user_id = ?'
    )
      .bind(body.threadId, ctx.orgId, ctx.sub)
      .first();
    if (!thread) return failure('Thread not found.', 404);
  }

  if (typeof body.title === 'string' && body.title.length > 128) {
    return failure('title must be a short string.');
  }
  if (typeof body.keepMessageCount === 'number' && body.threadId) {
    await truncateThreadToCount(env, body.threadId, body.keepMessageCount);
  }

  // Transcript text first: the lazy-created thread title comes from it,
  // and attachment verification needs the resolved thread id below.
  const turns = textTurnsOf(body.messages);
  const lastUserTurn = [...turns].reverse().find((t) => t.role === 'user' && t.content.trim());
  const lastText = lastUserTurn?.content.trim() ?? '';
  const now = new Date().toISOString();

  // Lazy thread creation: a first turn without a thread id mints the row
  // server-side (title from the first prompt), mirroring the legacy
  // create-on-first-send. The id rides back as a `data-thread` part so the
  // client can adopt it without a second round trip.
  const providedThreadId =
    typeof body.threadId === 'string' && body.threadId ? body.threadId : null;
  let autoCreatedThread = false;
  const activeThreadId: string = await (async () => {
    if (providedThreadId) return providedThreadId;
    const createdId = crypto.randomUUID();
    const title = (
      typeof body.title === 'string' && body.title.trim()
        ? body.title.trim()
        : lastText || 'New chat'
    ).slice(0, 56);
    await env.DB.prepare(
      'INSERT INTO agent_threads (id, org_id, user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
      .bind(createdId, ctx.orgId, ctx.sub, title, now, now)
      .run();
    autoCreatedThread = true;
    return createdId;
  })();

  // Verify EVERY attachment against the caller's own uploads (mirrors the
  // legacy path: unknown ids 404, expired 410, oversize images 413).
  const verified: VerifiedAttachment[] = [];
  if (Array.isArray(body.attachments)) {
    for (const attachment of body.attachments) {
      const row = await env.DB.prepare(
        'SELECT id, name, mime, kind, size_bytes, storage_key, schema_json, expires_at, is_ephemeral, created_at FROM agent_uploads WHERE id = ? AND org_id = ? AND user_id = ?'
      )
        .bind(attachment.fileId!, ctx.orgId, ctx.sub)
        .first<import('../api/agent').AgentUploadRef & { created_at: string }>();
      if (!row) return failure('File not found.', 404);
      if (isUploadExpired(row)) {
        const expired = failure('File expired.', 410);
        expired.headers.set('X-File-Expired', '1');
        return expired;
      }
      if (row.kind === 'image' && row.size_bytes > 10 * 1024 * 1024) {
        return failure('Image is too large for vision (max 10MB).', 413);
      }
      if ((row.is_ephemeral ?? 0) !== 0) {
        await env.DB.prepare(
          'UPDATE agent_uploads SET expires_at = ? WHERE id = ? AND is_ephemeral = 1'
        )
          .bind(slideEphemeralExpiry(row.created_at), row.id)
          .run();
      }
      const sheet =
        typeof attachment.sheet === 'string' && attachment.sheet.trim()
          ? attachment.sheet.trim()
          : undefined;
      verified.push(toVerifiedAttachment(row, sheet));
    }
    for (const entry of verified) {
      await upsertThreadItem(env, ctx, activeThreadId, {
        itemType: 'upload',
        refId: entry.fileId,
        addedVia: 'user_upload'
      });
    }
  }
  const historyImages = shouldAutoIncludeHistoryImages(env)
    ? await loadHistoryImages(env, ctx, activeThreadId, verified)
    : [];

  // (Transcript text + lazy thread creation already resolved above.)

  // Persist the user turn (with verified attachments) before the model
  // call — @ mention pins anchor to this row, same as the legacy path.
  const attachmentsJson = verified.length ? JSON.stringify(verified) : null;
  const userMessageId = crypto.randomUUID();
  if (lastText) {
    try {
      await env.DB.prepare(
        'INSERT INTO agent_messages (id, thread_id, role, content, attachments_json, created_at) VALUES (?, ?, ?, ?, ?, ?)'
      )
        .bind(userMessageId, activeThreadId, 'user', lastText.slice(0, 8000), attachmentsJson, now)
        .run();
    } catch {
      await env.DB.prepare(
        'INSERT INTO agent_messages (id, thread_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)'
      )
        .bind(userMessageId, activeThreadId, 'user', lastText.slice(0, 8000), now)
        .run();
    }
  }
  const mentionRefs: string[] = [];
  if (Array.isArray(body.mentions) && body.mentions.length) {
    for (const mention of body.mentions) {
      const m = mention as { type?: unknown; id?: unknown; ref?: unknown };
      let target;
      try {
        target = parsePinBody(
          m.type === 'db_table'
            ? { itemType: 'db_table', ref: m.ref }
            : { itemType: m.type, ref: m.id, fileId: typeof m.id === 'string' ? m.id : undefined }
        );
      } catch (error) {
        return failure(error instanceof Error ? error.message : 'Invalid mention.', 400);
      }
      try {
        const pinned = await pinSessionItem(
          env,
          ctx,
          activeThreadId,
          target,
          'user_pin',
          userMessageId,
          true
        );
        mentionRefs.push(pinned.refId);
      } catch (error) {
        if (error instanceof PinError) return failure(error.message, error.status);
        return failure('Could not pin that mention.', 500);
      }
    }
  }
  await env.DB.prepare('UPDATE agent_threads SET updated_at = ? WHERE id = ?')
    .bind(now, activeThreadId)
    .run();

  // Prefer the server-rebuilt history (carries tool_digest blocks); the
  // client transcript stays as the fallback for fresh threads.
  let turnMessages = turns.filter((t) => t.content.trim());
  try {
    const rebuilt = await loadThreadHistory(env, activeThreadId);
    if (rebuilt.length) turnMessages = rebuilt;
  } catch {
    // Best-effort — the in-memory transcript still works.
  }

  const tEntry = performance.now();
  let selected = await resolveGatewayAgentModel(env, ctx, body.modelId);
  if (
    (selected.tier === 'org' || selected.tier === 'personal') &&
    selected.nativeProviderSlug === 'opencode' &&
    !selected.endpoint
  ) {
    const learned = await probeOpencodeEndpoint(env, selected, activeThreadId);
    if (learned) {
      selected = { ...selected, endpoint: learned };
      void persistLearnedEndpoint(env, selected.id, learned);
    }
  }
  const effortOverride = resolveRequestEffort(body.reasoningEffort, selected);
  const aiModel = await createAiSdkModel(
    env,
    selected,
    activeThreadId,
    effortOverride,
    undefined,
    undefined
  );

  const requestCtx = await resolveRequestContext(env, ctx, { attachments: verified });
  const { conn, fileOnlyMode } = requestCtx;
  const statusNotes: string[] = [];
  const attachmentCtx = await resolveAttachmentContext(
    env,
    verified,
    { vision: modelHasVision(selected), historyImages },
    (data) => {
      if (data.type === 'status' && typeof data.status === 'string' && data.status.trim()) {
        statusNotes.push(data.status.trim());
      }
    }
  );
  const requestMessages = withAttachmentPrefix(
    compactConversationHistory(turnMessages, lastText, historyMaxChars(env)),
    attachmentCtx.textPrefix,
    attachmentCtx.manifestPrefix
  );

  const toolCalls: Record<string, unknown>[] = [];
  // 1-based step counter, advanced by each `start-step` chunk. Lives here (not
  // inside the stream execute body) so the tool observer below can stamp every
  // recorded call with its step: history rebuilds the interleaved
  // commentary/tool order from it, and a step-less call sorted to the end of
  // the transcript (all commentary first, then all tools).
  let chunkStepNo = 0;
  const observer = {
    onToolStart: ({ name, args }: { name: string; args: Record<string, unknown> }) => {
      toolCalls.push({ id: crypto.randomUUID(), name, args, step: chunkStepNo, status: 'running' });
    },
    onToolComplete: ({ name, result }: { name: string; result: Record<string, unknown> }) => {
      for (let index = toolCalls.length - 1; index >= 0; index -= 1) {
        const record = toolCalls[index] as Record<string, unknown>;
        if (record.name !== name || record.status !== 'running') continue;
        record.status = 'complete';
        record.result = trimToolResultForHistory(result);
        break;
      }
    }
  };

  const requestMode =
    verified.length + historyImages.length > 0
      ? 'analysis'
      : classifyAgentRequest(lastText || 'data question');

  // Smalltalk answers locally (no model call), exactly like the legacy path.
  if (requestMode === 'smalltalk') {
    const answer = smalltalkReply(lastText || 'hi');
    try {
      await persistAssistantReply(env, activeThreadId, answer);
    } catch {
      // Best-effort.
    }
    const stream = createUIMessageStream<UIMessage>({
      execute: ({ writer }) => {
        const id = crypto.randomUUID();
        writer.write({ type: 'text-start', id });
        const midpoint = Math.ceil(answer.length / 2);
        writer.write({ type: 'text-delta', id, delta: answer.slice(0, midpoint) });
        writer.write({ type: 'text-delta', id, delta: answer.slice(midpoint) });
        writer.write({ type: 'text-end', id });
      }
    });
    return createUIMessageStreamResponse({ stream });
  }

  let tools: AgentTool[] = [];
  if (requestMode === 'analysis' && (conn !== null || fileOnlyMode)) {
    const FILE_ONLY_TOOL_NAMES = new Set([
      'list_databases',
      'list_tables',
      'get_table_schema',
      'get_table_sample',
      'run_select_query',
      'render_dashboard',
      'read_upload_document',
      'search_knowledge',
      'get_current_time',
      'list_knowledge_documents',
      'list_session_files',
      'describe_file',
      'read_file',
      'view_image'
    ]);
    const audit = { sessionId: activeThreadId, dashboardId: body.dashboardId };
    if (fileOnlyMode) {
      tools = [
        ...createAgentTools(env, ctx, observer, audit).filter((t) =>
          FILE_ONLY_TOOL_NAMES.has(t.name)
        ),
        createQueryFileTool(env, ctx, observer, { sessionId: activeThreadId })
      ];
    } else {
      tools = scopeToolsForRequest(
        createAgentTools(env, ctx, observer, audit),
        lastText || 'data question',
        FILE_TOOL_NAMES
      );
      if (verified.some((attachment) => attachment.kind === 'table')) {
        tools.push(createQueryFileTool(env, ctx, observer, { sessionId: activeThreadId }));
      }
    }
    if (!modelHasVision(selected)) {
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
  }

  // System prompt mirrors the legacy decision tree (capabilities overview,
  // no-data-source fallback, full context assembly).
  let systemPrompt: string;
  if (requestMode === 'capabilities') {
    systemPrompt = CAPABILITIES_PROMPT;
  } else if (requestMode === 'analysis' && conn === null && !fileOnlyMode) {
    systemPrompt = NO_DATA_SOURCE_PROMPT;
  } else {
    systemPrompt = await assembleSystemPrompt(
      env,
      ctx,
      {
        dashboardId: body.dashboardId,
        threadId: activeThreadId,
        attachments: verified,
        historyImageNames: attachmentCtx.historyIncluded,
        mentionRefs
      },
      requestCtx
    );
  }
  const history: ModelMessage[] = buildHistoryMessages(
    systemPrompt,
    requestMessages,
    attachmentCtx
  );

  // Per-category quotas enforced inside execute (same limits as legacy loop).
  const navToolLimit = positiveIntEnv(env.AGENT_NAV_TOOL_LIMIT, DEFAULT_NAV_TOOL_LIMIT);
  const substantiveToolLimit = positiveIntEnv(
    env.AGENT_SUBSTANTIVE_TOOL_LIMIT,
    DEFAULT_SUBSTANTIVE_TOOL_LIMIT
  );
  let navigationCount = 0;
  let substantiveCount = 0;
  const countFor = (name: string) => {
    if (tools.find((t) => t.name === name)?.category === 'substantive') substantiveCount += 1;
    else navigationCount += 1;
  };

  const aiTools: Record<string, Tool> = {};
  for (const toolRef of tools) {
    aiTools[toolRef.name] = aiTool({
      description: toolRef.description,
      inputSchema: zodSchema(toolRef.schema),
      execute: async (args: unknown) => {
        const record = args as Record<string, unknown>;
        const category = toolRef.category;
        const limit = category === 'substantive' ? substantiveToolLimit : navToolLimit;
        const used = category === 'substantive' ? substantiveCount : navigationCount;
        if (used >= limit) {
          return quotaExhaustedResult(category, used, limit);
        }
        let result: Record<string, unknown>;
        try {
          // No SSE status beats on the official protocol (the transport
          // streams tool-call parts natively); heartbeat is a noop keepalive.
          result = await invokeToolWithHeartbeat(
            () => toolRef.execute(record),
            () => {}
          );
        } catch (error) {
          result = { error: error instanceof Error ? error.message : 'Tool execution failed.' };
        }
        if (!('error' in result)) countFor(toolRef.name);
        return result;
      }
    });
  }

  // Per-step thinking summaries (Claude-style trace titles): same model,
  // provider-default temperature, concurrent with tool execution.
  // AI SDK rejects system roles inside `messages` — the turn prompt lives
  // at history[0] (see buildHistoryMessages), so pass it as `system`,
  // mirroring the legacy manual loop.
  const [firstHistory, ...restHistory] = history;
  const system =
    firstHistory?.role === 'system' && typeof firstHistory.content === 'string'
      ? firstHistory.content
      : undefined;
  const modelMessages = system !== undefined ? restHistory : history;

  const thinkings: AgentThinkingRecord[] = [];
  // Per-step public text. The last step's text is the answer; everything
  // before it is commentary that the console folds into the Run activity
  // disclosure (see persistAssistantReply's commentary param).
  const stepTexts = new Map<number, string>();
  let lastStepNo = 0;
  const summaryTasks: Promise<void>[] = [];
  // Chat-completions thinking (DeepSeek `reasoning_content` et al) is not a
  // first-class AI SDK part — same manual extraction as the legacy loop
  // (agent-loop-ai-sdk `raw` branch). Without this, `step.reasoning` is
  // empty on those transports and no thinking is captured at all.
  // `includeRawChunks` is safe here: `toUIMessageStream` drops `raw` chunks
  // (verified), `onChunk` is the only consumer.
  const rawReasoningByStep = new Map<number, string>();
  const stream = createUIMessageStream<UIMessage>({
    execute: async ({ writer }) => {
      if (autoCreatedThread) {
        writer.write({ type: 'data-thread', data: { threadId: activeThreadId } });
      }
      for (const note of statusNotes) {
        writer.write({ type: 'data-status', data: { status: note } });
      }
      const result = streamText({
        abortSignal: request.signal,
        model: aiModel.model,
        system,
        messages: modelMessages,
        tools: aiTools,
        stopWhen: stepCountIs(MAX_AGENT_STEPS),
        temperature: aiModel.temperature,
        maxOutputTokens: aiModel.maxOutputTokens,
        maxRetries: 0,
        includeRawChunks: true,
        onChunk: ({ chunk }) => {
          if (chunk.type === 'start-step') {
            chunkStepNo += 1;
            return;
          }
          if (chunk.type !== 'raw' || aiModel.useResponses) return;
          const novel = extractAiSdkReasoning((chunk as { rawValue?: unknown }).rawValue);
          if (!novel) return;
          rawReasoningByStep.set(chunkStepNo, (rawReasoningByStep.get(chunkStepNo) ?? '') + novel);
        },
        onStepFinish: (step) => {
          const stepNo = (typeof step.stepNumber === 'number' ? step.stepNumber : 0) + 1;
          lastStepNo = Math.max(lastStepNo, stepNo);
          const stepText = typeof step.text === 'string' ? step.text : '';
          if (stepText.trim()) stepTexts.set(stepNo, stepText);
          const reasoningText = reasoningTextOf(step) + (rawReasoningByStep.get(stepNo) ?? '');
          if (!reasoningText.trim()) return;
          summaryTasks.push(
            summarizeThinkingStep(aiModel.model, reasoningText, body.locale)
              .then((summary) => {
                if (!summary) return;
                thinkings.push({ step: stepNo, summary });
                // Live thinking row, mirroring the legacy `thinking-summary`
                // event. Native `reasoning` parts carry the model id space;
                // a dedicated `thinking-step-N` id keeps summaries distinct
                // and lets the client coalesce them into its trace timeline.
                try {
                  const id = `thinking-step-${stepNo}`;
                  writer.write({ type: 'reasoning-start', id });
                  writer.write({ type: 'reasoning-delta', id, delta: summary });
                  writer.write({ type: 'reasoning-end', id });
                } catch {
                  // Stream already closed (fast single-step turns) — the
                  // persisted `thinkings` below still carry the summary.
                }
              })
              .catch(() => {
                // Summarizer must never break the user-facing turn.
              })
          );
        }
      });
      writer.merge(
        result.toUIMessageStream({
          messageMetadata: ({ part }) => {
            if (part.type === 'finish') return { usage: part.totalUsage };
            return undefined;
          },
          onFinish: async () => {
            try {
              await Promise.allSettled(summaryTasks);
              // Final answer = the LAST step's own text. Everything before it
              // is commentary (the model talking while still running tools)
              // and is persisted separately, so history rebuilds the same
              // folded Run activity the live stream showed. Joining all parts
              // here used to merge commentary into the answer, which is why a
              // reloaded thread could not tell them apart.
              const answerText = stepTexts.get(lastStepNo) ?? '';
              const normalized = normalizeAgentPresentation(answerText.trim());
              if (!normalized) throw new Error('The model returned an empty response.');
              const commentary = [...stepTexts.entries()]
                .filter(([stepNo]) => stepNo !== lastStepNo)
                .map(([step, text]) => ({ step, text }));
              const usages = await result.usage;
              const turnDurationMs = Math.round(performance.now() - tEntry);
              // Tail-latency fix: the client already shows the full answer,
              // but its action bar stays hidden until this onFinish resolves
              // and the stream closes — so the two independent D1 writes run
              // concurrently instead of serially. recordAgentToolItems still
              // follows (it needs the persisted message id). Error semantics
              // unchanged: usage persist stays best-effort, a failed reply
              // persist still records the invocation error and fails the
              // turn below.
              const replyPromise = persistAssistantReply(
                env,
                activeThreadId,
                normalized,
                [],
                toolCalls,
                thinkings,
                buildToolDigest(toolCalls),
                commentary,
                turnDurationMs
              );
              const usagePromise = persistModelUsage(env, ctx, {
                sessionId: activeThreadId,
                provider: selected.provider,
                modelId: selected.model,
                usages: [
                  {
                    inputTokens: usages.inputTokens ?? null,
                    outputTokens: usages.outputTokens ?? null,
                    totalTokens: usages.totalTokens ?? null
                  }
                ],
                durationMs: turnDurationMs
              }).catch(() => undefined);
              const messageId = await replyPromise;
              await usagePromise;
              await recordAgentToolItems(env, ctx, activeThreadId, messageId, toolCalls, () => {});
            } catch (error) {
              console.error(
                '[agent-v2] onFinish error:',
                error instanceof Error ? `${error.name}: ${error.message}` : String(error)
              );
              await persistInvocationError(env, ctx, {
                sessionId: activeThreadId,
                provider: selected.provider,
                modelId: selected.model,
                error,
                durationMs: Math.round(performance.now() - tEntry)
              });
              throw error;
            }
          }
        })
      );
    }
  });
  return createUIMessageStreamResponse({ stream });
}
