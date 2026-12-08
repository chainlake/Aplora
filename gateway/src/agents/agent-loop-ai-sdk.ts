import {
  generateText,
  stepCountIs,
  streamText,
  type LanguageModel,
  type ModelMessage,
  type Tool
} from 'ai';
import { createToolCall, finishToolCall } from '../assets';
import type { AgentTool, AgentToolCategory } from './tools';
import { DEFAULT_RETRY_DELAYS_MS, isRetryableProviderError, withProviderRetry } from './provider-retry';
import { positiveIntEnv, type TokenUsage } from './model-factory';
import type { Env, Identity } from '../types';
import {
  DEFAULT_NAV_TOOL_LIMIT,
  DEFAULT_SUBSTANTIVE_TOOL_LIMIT,
  DELTA_BATCH_MS,
  quotaExhaustedResult,
  invokeToolWithHeartbeat,
  DeltaBatcher,
  type AgentLoopResult,
  type AgentLoopStepState,
  type AgentThinkingRecord,
  type AgentCommentaryRecord,
  type ReasoningLedger,
  type DiagCollector
} from './loop-infra';
import type { SseEmit, SseLoopProgress } from './sse-stream';

/**
 * ReAct tool loop over the AI SDK.
 *
 * Manual per-step loop (one model call per iteration, no auto tool
 * execution): quota checks, audit rows and the length-truncation recovery
 * stay in the loop body. ModelMessage history is threaded through directly.
 *
 * Two deliberate transport adaptations (long-standing gateway quirks, see
 * model-factory.ts):
 * - Tools carry their own execute (audit + observer inside); the loop
 *   calls it directly after the quota check.
 * - DeepSeek-style `reasoning_content` deltas are not a concept AI SDK's
 *   OpenAI chat provider surfaces, so chat-path thinking is read off raw
 *   provider chunks (Responses-API models use native reasoning parts).
 *   Request-side reasoning re-injection lives in the fetch shim
 *   (reasoningAwareFetch).
 */

// Parity with agent-loop.ts: same caps, enforced in code, not the prompt.
const MAX_AGENT_STEPS = 24;
const MAX_CONVERGE_ROUNDS = 3;

export interface AiSdkLoopModel {
  model: LanguageModel;
  temperature: number | undefined;
  maxOutputTokens: number;
  /** True when the Responses API serves this turn (native reasoning parts; raw fallback off). */
  useResponses: boolean;
}

export interface AiSdkLoopInput {
  env: Env;
  ctx: Identity;
  aiModel: AiSdkLoopModel;
  toolsByName: Map<string, AgentTool>;
  history: ModelMessage[];
  toolCalls: Record<string, unknown>[];
  /** Per-step thinking rounds, appended by the loop for persistence (mirrors the toolCalls pattern). */
  thinkings: AgentThinkingRecord[];
  /** UI locale for generated summaries (e.g. 'en' | 'zh'); undefined keeps the thinking's own language. */
  locale?: string;
  /** Test hook: per-retry backoff for throttled step calls (default 5s/10s). */
  retryDelaysMs?: number[];
  step: AgentLoopStepState;
  emit: SseEmit;
  ledger: ReasoningLedger;
  diag: DiagCollector | undefined;
  audit: { sessionId: string };
  progress: SseLoopProgress;
}

/**
 * Thinking delta off a raw OpenAI-chat-completions SSE chunk (DeepSeek
 * `reasoning_content` / MiMo `reasoning` text). Responses-API turns use
 * native reasoning parts instead — never both, so callers gate on
 * useResponses to avoid double emission.
 */
export function extractAiSdkReasoning(rawValue: unknown): string {
  if (!rawValue || typeof rawValue !== 'object') return '';
  const choices = (rawValue as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return '';
  const delta = (choices[0] as { delta?: unknown }).delta;
  if (!delta || typeof delta !== 'object') return '';
  const record = delta as Record<string, unknown>;
  if (typeof record.reasoning_content === 'string' && record.reasoning_content) {
    return record.reasoning_content;
  }
  const reasoning = record.reasoning;
  if (typeof reasoning === 'string' && reasoning) return reasoning;
  if (reasoning && typeof reasoning === 'object') {
    const text = (reasoning as Record<string, unknown>).content ?? (reasoning as Record<string, unknown>).text;
    if (typeof text === 'string' && text) return text;
  }
  return '';
}

type PendingToolCall = { id: string; name: string; args: Record<string, unknown> };

type SdkToolResultMessage = {
  role: 'tool';
  content: [
    {
      type: 'tool-result';
      toolCallId: string;
      toolName: string;
      output: { type: 'text'; value: string };
    }
  ];
};

/** Append one tool result to the conversation history. */
function appendToolResult(history: ModelMessage[], call: { id: string; name: string }, resultJson: string): void {
  const message: SdkToolResultMessage = {
    role: 'tool',
    content: [
      {
        type: 'tool-result',
        toolCallId: call.id,
        toolName: call.name,
        output: { type: 'text', value: resultJson }
      }
    ]
  };
  history.push(message);
}

/**
 * Single text answer without tools (capabilities + no-data-source early
 * returns).
 */
export async function generateAiText(
  aiModel: AiSdkLoopModel,
  messages: ModelMessage[]
): Promise<{ text: string; usage: TokenUsage | null }> {
  const first = messages[0];
  const system = first?.role === 'system' && typeof first.content === 'string' ? first.content : undefined;
  const rest = system !== undefined ? messages.slice(1) : messages;
  // Single-shot calls have no partial output to protect: retry throttling
  // directly (same 5s/10s budget as the step loop below).
  const result = await withProviderRetry(() =>
    generateText({
      model: aiModel.model,
      system,
      messages: rest,
      temperature: aiModel.temperature,
      maxOutputTokens: aiModel.maxOutputTokens,
      maxRetries: 0
    })
  );
  // Same fallback as usageFrom: total defaults to input+output when the
  // provider omits it, so persistModelUsage sees identical shapes.
  const inputTokens = result.usage.inputTokens ?? null;
  const outputTokens = result.usage.outputTokens ?? null;
  return {
    text: result.text,
    usage: {
      inputTokens,
      outputTokens,
      totalTokens: result.usage.totalTokens ?? (inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null)
    }
  };
}

/**
 * One-sentence summary of a thinking round (Claude-style trace title).
 * Same model, provider-default temperature (reasoning models reject
 * anything but their default). The output cap must leave room for the
 * model's own reasoning trace — reasoning models burn output budget on
 * thinking first, so a tiny cap (e.g. 64) yields empty text every time.
 * Short thinkings skip the call — the console falls back to its
 * first-sentence heuristic. Never throws: a failed summary must not break
 * the user-facing turn.
 */
const THINKING_SUMMARY_MIN_CHARS = 120;
const THINKING_SUMMARY_MAX_INPUT_CHARS = 2000;
/**
 * Hard cap for one thinking-summary call. The summary tasks run concurrently
 * with tool execution, but the stream cannot finish until they settle
 * (`await Promise.allSettled(summaryTasks)` gates both the v1 `done` event
 * and the v2 `onFinish`) — an uncapped call used to hold the client's
 * "Working…" state (and its copy/retry/timing bar) for seconds after the
 * answer text was already on screen. On timeout generateText rejects and
 * the turn falls back to the console's first-sentence heuristic.
 */
const THINKING_SUMMARY_TIMEOUT_MS = 10_000;

/**
 * Strip a subject ("Agent", "The model", "I") and a planning preamble
 * ("plans to …", "will …") from an activity title so it opens with the action
 * itself: "Agent plans to inspect the schema" → "Inspect the schema".
 *
 * The prompt below already asks for that shape; this is the guard for models
 * that mirror the framing anyway. Mirrored in the console
 * (`stripActivitySubject` in utils/helpers.ts) — keep the two in sync.
 * Exported for tests.
 */
export function normalizeActivitySummary(raw: string): string | null {
  let title = raw
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^["'“‘]+|["'”’]+$/g, '')
    .replace(/[.\u3002]+$/, '')
    .trim();
  if (!title) return null;
  title = title.replace(
    /^(?:the\s+)?(?:ai\s+|assistant\s+)?(?:agent|assistant|model)\b\s*/i,
    ''
  );
  title = title.replace(
    /^(?:plans?\s+to|is\s+planning\s+to|is\s+going\s+to|will|wants?\s+to|needs?\s+to|intends?\s+to|aims?\s+to)(?:\s+|$)/i,
    ''
  );
  title = title.replace(/^(?:i(?:'m| am)\s+going\s+to|i\s+will|i(?:'ll)?)(?:\s+|$)/i, '');
  title = title.trim();
  if (!title) return null;
  return title.charAt(0).toUpperCase() + title.slice(1);
}

export async function summarizeThinkingStep(
  model: LanguageModel,
  text: string,
  locale?: string,
  /** Override for tests (a hanging model + short timeout must fail fast). */
  timeoutMs: number = THINKING_SUMMARY_TIMEOUT_MS
): Promise<string | null> {
  const trimmed = text.trim();
  if (trimmed.length < THINKING_SUMMARY_MIN_CHARS) return null;
  const languageLine =
    locale && locale.toLowerCase().startsWith('zh')
      ? 'Respond in Simplified Chinese.'
      : locale
        ? 'Respond in English.'
        : 'Use the same language as the thinking.';
  try {
    const { text: summary } = await generateText({
      model,
      abortSignal: AbortSignal.timeout(timeoutMs),
      system: `Write ONE activity label (max 12 words) for the action described in the thinking below, like the step titles in Claude or ChatGPT.
Rules:
- Open with the action itself: a bare verb or gerund ("Inspect the column mapping", "Building the dashboard", "Comparing the totals").
- Never name a subject: no "Agent", "Assistant", "The model", "I", "We".
- No planning preamble ("plans to", "is going to", "will"), no quotes, no preamble text, no trailing period.
${languageLine}`,
      prompt:
        trimmed.length > THINKING_SUMMARY_MAX_INPUT_CHARS
          ? trimmed.slice(0, THINKING_SUMMARY_MAX_INPUT_CHARS)
          : trimmed,
      maxOutputTokens: 1024,
      maxRetries: 0
    });
    return normalizeActivitySummary(summary);
  } catch {
    return null;
  }
}

export async function runAgentLoopAiSdk(input: AiSdkLoopInput): Promise<AgentLoopResult> {
  const {
    env,
    ctx,
    toolsByName,
    history,
    toolCalls,
    thinkings,
    step,
    emit,
    ledger,
    diag,
    audit,
    progress,
    aiModel
  } = input;
  // Fire-and-forget summary tasks: each resolves into a late
  // `thinking-summary` delta and fills its record for persistence. Awaited
  // once before returning so persistence always sees settled summaries —
  // by then they have usually resolved during tool execution, so the tail
  // latency is ~zero.
  const summaryTasks: Promise<void>[] = [];

  // Tools arrive prebuilt with execute (audit + observer inside).
  // Quota stays in charge here: execute runs only after the quota check.
  const aiTools: Record<string, Tool> = {};
  for (const toolRef of toolsByName.values()) aiTools[toolRef.name] = toolRef.ai;

  const usages: TokenUsage[] = [];
  let finalAnswer = '';
  // Public commentary emitted between tool steps (each step's text that is
  // NOT the final answer). Persisted separately so the console can fold it
  // into one Run activity disclosure per turn.
  const commentary: AgentCommentaryRecord[] = [];
  // Per-category tool call quotas, enforced in code (not just the prompt).
  // Only successful calls consume quota; a failed call can be corrected and
  // retried without eating into the budget (tunable via the same wrangler vars).
  const navToolLimit = positiveIntEnv(env.AGENT_NAV_TOOL_LIMIT, DEFAULT_NAV_TOOL_LIMIT);
  const substantiveToolLimit = positiveIntEnv(
    env.AGENT_SUBSTANTIVE_TOOL_LIMIT,
    DEFAULT_SUBSTANTIVE_TOOL_LIMIT
  );
  let navigationCount = 0;
  let substantiveCount = 0;
  let quotaExceeded = false;
  let blockedRounds = 0;

  for (step.current = 1; step.current <= MAX_AGENT_STEPS; step.current += 1) {
    diag?.beginStep(step.current);
    progress.steps = step.current;
    if (!progress.inputChars) {
      try {
        progress.inputChars = JSON.stringify(history).length;
      } catch {
        progress.inputChars = -1;
      }
    }
    // AI SDK rejects system roles inside `messages` — the turn prompt is
    // always history[0] (see buildHistoryMessages), so pass it as `system`.
    const [first, ...rest] = history;
    const systemMessage = first?.role === 'system' ? first : undefined;
    const system =
      systemMessage && typeof systemMessage.content === 'string' ? systemMessage.content : undefined;
    const messages = systemMessage ? rest : history;
    // Per-attempt buffers (reset on every provider retry below).
    let reasoningText = '';
    let contentChunks: string[] = [];
    let stepToolCalls: PendingToolCall[] = [];
    let finishReason: string | undefined;

    const deltaBatcher = new DeltaBatcher(DELTA_BATCH_MS, (reasoning, content) => {
      if (reasoning) {
        reasoningText += reasoning;
        emit({ type: 'thinking-delta', step: step.current, text: reasoning });
      }
      if (content) contentChunks.push(content);
    });
    for (let attempt = 0; ; attempt++) {
      reasoningText = '';
      contentChunks = [];
      stepToolCalls = [];
      finishReason = undefined;
      try {
        const result = streamText({
          model: aiModel.model,
          system,
          messages,
          tools: aiTools,
          stopWhen: stepCountIs(1),
          temperature: aiModel.temperature,
          maxOutputTokens: aiModel.maxOutputTokens,
          maxRetries: 0,
        // Chat-completions thinking (DeepSeek reasoning_content) is not a
        // first-class AI SDK part — it arrives here for manual extraction
        // (see the 'raw' branch below). Responses models use native parts.
        includeRawChunks: true
      });
      for await (const part of result.fullStream) {
        switch (part.type) {
          case 'text-delta':
            deltaBatcher.push('', part.text);
            break;
          case 'reasoning-delta':
            // Responses-API models surface thinking natively.
            deltaBatcher.push(part.text, '');
            break;
          case 'tool-call':
            stepToolCalls.push({
              id: part.toolCallId,
              name: part.toolName,
              args:
                part.input !== undefined && part.input !== null && typeof part.input === 'object'
                  ? (part.input as Record<string, unknown>)
                  : {}
            });
            break;
          case 'raw':
            // Chat-completions path (DeepSeek et al): thinking arrives as
            // reasoning_content on raw provider chunks, which the OpenAI
            // provider does not surface as reasoning parts.
            if (!aiModel.useResponses) {
              const novel = extractAiSdkReasoning((part as { rawValue?: unknown }).rawValue);
              if (novel) deltaBatcher.push(novel, '');
            }
            break;
          case 'finish-step': {
            finishReason = part.finishReason;
            const inputTokens = part.usage.inputTokens ?? null;
            const outputTokens = part.usage.outputTokens ?? null;
            usages.push({
              inputTokens,
              outputTokens,
              totalTokens:
                part.usage.totalTokens ?? (inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null)
            });
            break;
          }
          case 'error': {
            const error = (part as { error?: unknown }).error;
            throw error instanceof Error ? error : new Error('AI SDK stream error');
          }
          default:
            break;
        }
      }
        break;
      } catch (error) {
        // Provider-side throttling (429 / cell-at-capacity): retry the whole
        // step call ONLY when nothing was emitted yet — retrying after
        // partial deltas or tool calls would duplicate content downstream.
        // Anything else (or an exhausted budget) keeps the old behavior and
        // propagates to the turn-level error event.
        // Flush first: coalesced-but-unflushed deltas must count as emitted,
        // otherwise a retry would re-emit them a second time.
        deltaBatcher.flush();
        const emitted = reasoningText !== '' || contentChunks.length > 0 || stepToolCalls.length > 0;
        const budget = input.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
        if (attempt >= budget.length || emitted || !isRetryableProviderError(error)) throw error;
        emit({ type: 'status', status: 'Upstream throttled; retrying the model call…', step: step.current });
        await new Promise((resolve) => setTimeout(resolve, budget[attempt]));
        continue;
      } finally {
        // A pending coalescing timer must never fire after controller.close().
        deltaBatcher.flush();
      }
    }

    if (reasoningText) {
      const stepNo = step.current;
      // Summaries must not delay tools: summarize concurrently with tool
      // execution, then record + emit a late delta when done. Only
      // summarized rounds are recorded — full thinking text is never
      // persisted (see AgentThinkingRecord). The console shows its
      // first-sentence heuristic until the model summary lands.
      summaryTasks.push(
        summarizeThinkingStep(aiModel.model, reasoningText, input.locale)
          .then((summary) => {
            if (!summary) return;
            thinkings.push({ step: stepNo, summary });
            try {
              emit({ type: 'thinking-summary', step: stepNo, summary });
            } catch {
              // Stream already closed (fast single-step turns) — persistence
              // below still carries the summary; the emit try/catch in the
              // emitter likewise swallows closed-controller races.
            }
          })
          .catch(() => {
            // Summarizer must never break the user-facing turn.
          })
      );
      if (stepToolCalls.length) {
        ledger.record(
          stepToolCalls.map((call) => call.id).filter((id): id is string => Boolean(id)),
          reasoningText
        );
      }
      emit({ type: 'thinking-done', step: stepNo });
    }

    if (stepToolCalls.length) {
      // The assistant turn (with tool calls) is appended before execution
      // so a mid-turn failure still leaves
      // coherent history, and the request-side reasoning re-injection
      // (fetch shim) sees the same rows.
      const assistantText = contentChunks.join('');
      // This step's text is commentary, not the answer (the model still had
      // tools to run). The final answer is the step that breaks the loop.
      if (assistantText.trim()) commentary.push({ step: step.current, text: assistantText });
      history.push({
        role: 'assistant',
        content: [
          ...(assistantText ? [{ type: 'text' as const, text: assistantText }] : []),
          ...stepToolCalls.map((call) => ({
            type: 'tool-call' as const,
            toolCallId: call.id,
            toolName: call.name,
            input: call.args
          }))
        ]
      });

      // Output token cap hit while producing tool call arguments: do NOT
      // execute (partial args risk semantically truncated SQL); feed the
      // model a retry prompt so it regenerates this step. Calls never
      // executed consume no quota, same exemption as a failed call.
      if (finishReason === 'length') {
        for (const call of stepToolCalls) {
          const result = {
            error:
              'Tool call output was truncated because the output length limit was reached. The arguments above may be incomplete. Regenerate this tool call in full; do not reuse the partial arguments.',
            truncated: true,
            name: call.name
          };
          const auditCall = await createToolCall(env, ctx, {
            sessionId: audit.sessionId,
              name: call.name,
            args: call.args
          });
          await finishToolCall(env, { id: auditCall.id, startedAt: auditCall.startedAt, result });
          emit({ type: 'tool-call', tool: call.name, args: call.args, step: step.current, truncated: true });
          emit({ type: 'tool-complete', tool: call.name, result, step: step.current, truncated: true });
          toolCalls.push({ id: auditCall.id, name: call.name, args: call.args, status: 'failed', truncated: true });
          appendToolResult(history, call, JSON.stringify(result));
        }
        emit({ type: 'status', status: 'Tool call output was truncated; asking the model to regenerate.' });
        if (diag?.current) emit({ type: 'diag', ...diag.stepSummary(diag.current) });
        continue;
      }

      let blockedThisStep = false;
      // F2 (post-review): image payloads collected here, appended as user
      // messages only AFTER every tool result of this step is in history.
      // Appending mid-loop would interleave user messages between tool
      // results (assistant → tool → user(image) → tool), which OpenAI-style
      // interfaces reject with 400. Order of images follows call order.
      const stepViewImages: { dataUrl: string; name: string }[] = [];
      for (const call of stepToolCalls) {
        const toolRef = toolsByName.get(call.name);
        const category: AgentToolCategory = toolRef?.category ?? 'navigation';
        const limit = category === 'substantive' ? substantiveToolLimit : navToolLimit;
        const used = category === 'substantive' ? substantiveCount : navigationCount;

        if (used >= limit) {
          blockedThisStep = true;
          if (!quotaExceeded) {
            quotaExceeded = true;
            emit({ type: 'status', status: 'Tool call quota reached; asking the model to finalize with the information gathered.' });
          }
          const result = quotaExhaustedResult(category, used, limit);
          const auditCall = await createToolCall(env, ctx, {
            sessionId: audit.sessionId,
              name: call.name,
            args: call.args
          });
          await finishToolCall(env, { id: auditCall.id, startedAt: auditCall.startedAt, result });
          emit({ type: 'tool-call', tool: call.name, args: call.args, step: step.current, quotaExceeded: true });
          emit({ type: 'tool-complete', tool: call.name, result, step: step.current, quotaExceeded: true });
          toolCalls.push({ id: auditCall.id, name: call.name, args: call.args, status: 'failed', quotaExceeded: true });
          appendToolResult(history, call, JSON.stringify(result));
          continue;
        }

        let result: Record<string, unknown>;
        try {
          result = toolRef
            ? await invokeToolWithHeartbeat(
                () => toolRef.execute(call.args),
                () => emit({ type: 'status', status: `Still running: ${call.name}…`, step: step.current })
              )
            : { error: `Unknown tool: ${call.name}` };
        } catch (error) {
          result = { error: error instanceof Error ? error.message : 'Tool execution failed.' };
        }
        if (!('error' in result)) {
          if (category === 'substantive') substantiveCount += 1;
          else navigationCount += 1;
        }
        // ── Synchronous: JSON.stringify(result) ──
        // P2 view_image: pixels never ride tool-result JSON (multi-MB
        // base64 would blow context + persisted history). Strip the
        // payload here and re-attach it as a user image message — the
        // same encoding buildHistoryMessages uses for attachments.
        const viewImagePayload =
          result !== null &&
          typeof result === 'object' &&
          (result as Record<string, unknown>).__viewImage !== undefined
            ? (result as Record<string, unknown>).__viewImage as { dataUrl?: unknown; name?: unknown }
            : null;
        if (viewImagePayload !== null) {
          delete (result as Record<string, unknown>).__viewImage;
        }
        const trs0 = diag ? performance.now() : 0;
        const resultJson = JSON.stringify(result);
        const trs1 = diag ? performance.now() : 0;
        if (diag) {
          diag.recordToolResult({ toolName: call.name, result_bytes: resultJson.length, stringify_ms: trs1 - trs0 });
        }
        appendToolResult(history, call, resultJson);
        if (
          viewImagePayload !== null &&
          typeof viewImagePayload.dataUrl === 'string' &&
          viewImagePayload.dataUrl.startsWith('data:image/')
        ) {
          stepViewImages.push({
            dataUrl: viewImagePayload.dataUrl,
            name: typeof viewImagePayload.name === 'string' ? viewImagePayload.name : call.name
          });
        }
      }
      for (const image of stepViewImages) {
        history.push({
          role: 'user',
          content: [
            { type: 'text' as const, text: `[view_image: ${image.name} — pixels attached below; answer from them, not from any caption.]` },
            { type: 'image' as const, image: image.dataUrl }
          ]
        });
      }
      if (blockedThisStep) blockedRounds += 1;
      else blockedRounds = 0;
      if (blockedRounds >= MAX_CONVERGE_ROUNDS) {
        throw new Error('Tool call quota exhausted and the model did not converge to a final answer.');
      }
      if (diag?.current) emit({ type: 'diag', ...diag.stepSummary(diag.current) });
      continue;
    }

    finalAnswer = contentChunks.join('');
    if (diag?.current) emit({ type: 'diag', ...diag.stepSummary(diag.current) });
    break;
  }

  await Promise.allSettled(summaryTasks);
  return { finalAnswer, usages, commentary };
}
