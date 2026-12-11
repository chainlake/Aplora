import type { Env, Identity } from '../types';
import { resolveTenantModelCallConfig, type GatewayAgentModel } from './models';
import { resolveTransport } from './model-transport';
import { getSlimCatalogFromCache, resolveProviderShape } from './model-catalog';
import type { ReasoningLedger, DiagCollector } from './loop-infra';

/** Parse a positive integer from an env var, falling back to `fallback`. */
export function positiveIntEnv(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Model transport + inference factory. Turns a resolved GatewayAgentModel
 * into a streamable AI SDK language model, with all provider quirks
 * (reasoning_effort shapes, temperature bans, opencode endpoint probing,
 * reasoning-field rewrites) contained here.
 */
// DeepSeek accepts `low` | `high` | `max`.  Keep at `low`: high/max generates
// Default reasoning_effort sent to DeepSeek. Valid API variants (per the
// error "unknown variant ... expected one of none, minimal, low, medium,
// high, xhigh, max") are passed through; `default` is NOT accepted, so the
// fallback pins to a concrete tier.
const DEFAULT_REASONING_EFFORT = 'high';
const REASONING_EFFORT_VALUES = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

// Explicit per-response output cap (sent as `max_tokens`). DeepSeek's opaque
// default is small enough that a long thinking + tool-call step can hit it
// mid-arguments; making it explicit (default 16k, well above a typical SQL tool
// call) turns "when truncation happens" into a controllable knob. Tunable via
// AGENT_MAX_TOKENS.

const DEFAULT_AGENT_MAX_TOKENS = 16384;

/**
 * Resolve a per-request reasoning_effort override from the stream body.
 * Mirrors opencode's resolveModelVariant: absent/`default` means "no
 * override" (the AGENT_REASONING_EFFORT default applies). An explicit
 * value must be a known tier AND — when the catalog knows this model's
 * options (P0 `reasoningEffortOptions`) — one of them. Anything else is
 * dropped (silently defaulting is safer than 500ing a provider call on
 * an arbitrary body param). Exported for tests.
 */
export type TokenUsage = {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
};

export function resolveRequestEffort(
  requested: unknown,
  selected: Pick<GatewayAgentModel, 'reasoningEffortOptions'>
): string | undefined {
  if (typeof requested !== 'string') return undefined;
  const raw = requested.trim();
  if (raw === '' || raw === 'default') return undefined;
  if (!(REASONING_EFFORT_VALUES as readonly string[]).includes(raw)) return undefined;
  const known = selected.reasoningEffortOptions;
  if (known && known.length > 0 && !known.includes(raw)) return undefined;
  return raw;
}

/**
 * Resolve the reasoning_effort request body param from AGENT_REASONING_EFFORT.
 * - unset/empty -> default `high`
 * - `off`/`none`/`disabled` -> do not send the param
 * - a valid DeepSeek tier (`minimal`/`low`/`medium`/`high`/`xhigh`/`max`) -> use it
 * - anything else (incl. the invalid `default`) -> fall back to the default `high`
 */
function resolveReasoningEffort(value: string | undefined): string | undefined {
  const raw = value?.trim() ?? '';
  if (raw === '') return DEFAULT_REASONING_EFFORT;
  if (raw === 'off' || raw === 'none' || raw === 'disabled') return undefined;
  if ((REASONING_EFFORT_VALUES as readonly string[]).includes(raw)) return raw;
  return DEFAULT_REASONING_EFFORT;
}

/** Direct OpenCode Zen base for tenant BYOK calls (no proxy hop). */
const DIRECT_OPENCODE_BASE_URL = 'https://opencode.ai/inference/go/openai/v1';

export const OPENCODE_SESSION_HEADER = 'x-opencode-session';

/**
 * Whether a tenant provider base URL points at OpenCode's own Zen endpoints.
 * Only there do we attach the session header below — the value is an
 * internal agent thread id and must never leak to arbitrary providers.
 */
export function isOpencodeZenBaseUrl(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  try {
    const url = new URL(baseUrl);
    return (
      url.hostname.toLowerCase() === 'opencode.ai' &&
      url.pathname.toLowerCase().startsWith('/zen/go/')
    );
  } catch {
    return false;
  }
}

/**
 * OpenCode Go/Zen routes and caches by conversation and rejects requests
 * without a stable per-conversation session id (400 "missing
 * x-opencode-session"). The agent thread id is exactly that stable id.
 * Returns undefined when there is nothing to attach (no session, or the
 * provider is not an OpenCode Zen endpoint) — callers spread it
 * conditionally so unrelated providers see byte-identical requests.
 */
export function opencodeSessionHeaders(
  baseUrl: string | undefined,
  sessionId: string | undefined,
  opts?: { forceOpencode?: boolean }
): Record<string, string> | undefined {
  if (!sessionId) return undefined;
  if (!opts?.forceOpencode && !isOpencodeZenBaseUrl(baseUrl)) return undefined;
  return { [OPENCODE_SESSION_HEADER]: sessionId };
}

/**
 * Whether an endpoint-probe failure means "wrong endpoint, try the other
 * one" (wrong path 404s, wrong model-for-endpoint 500s — both observed live)
 * versus "don't bother retrying" (auth, billing, rate limits, network).
 */
export function isEndpointMismatchError(error: unknown): boolean {
  const record = (error ?? {}) as { status?: unknown; statusCode?: unknown };
  const status = record.status ?? record.statusCode;
  return status === 404 || status === 500;
}

export function isProtocolMismatchError(error: unknown): boolean {
  const msg =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : String((error as Record<string, unknown>)?.['message'] ?? error ?? '');
  if (msg.toLowerCase().includes('does not support this protocol')) return true;
  // AI SDK wraps as APICallError with cause/data containing the upstream body.
  const cause = (error as { cause?: unknown })?.cause;
  if (
    cause instanceof Error &&
    cause.message.toLowerCase().includes('does not support this protocol')
  )
    return true;
  const data = (error as { data?: unknown })?.data;
  if (typeof data === 'string' && data.toLowerCase().includes('does not support this protocol'))
    return true;
  return false;
}

export type OpencodeEndpoint = 'responses' | 'chat-completions';

/**
 * Learn which OpenCode endpoint serves a tenant-native model. Tries
 * chat/completions first (mimo-class default), then responses
 * (spark-class), with a minimal non-streaming probe. Returns undefined when
 * neither works or the failure is clearly not endpoint-shaped (auth, rate
 * limits) — the real request then proceeds normally and surfaces the error.
 * Only fills blanks: an explicitly configured endpoint is never probed.
 */
export async function probeOpencodeEndpoint(
  env: Env,
  selected: GatewayAgentModel,
  sessionId: string | undefined
): Promise<OpencodeEndpoint | undefined> {
  if (selected.endpoint === 'responses' || selected.endpoint === 'chat-completions') {
    return selected.endpoint;
  }
  const { generateText } = await import('ai');
  for (const endpoint of ['chat-completions', 'responses'] as const) {
    try {
      const probe = await buildTenantOpencodeAiSdk(
        env,
        { ...selected, endpoint },
        sessionId,
        undefined,
        undefined,
        undefined
      );
      await generateText({ model: probe.model, prompt: 'ok', maxOutputTokens: 16, maxRetries: 0 });
      return endpoint;
    } catch (error) {
      if (!isEndpointMismatchError(error)) return undefined;
    }
  }
  return undefined;
}

export async function persistLearnedEndpoint(
  env: Env,
  modelId: string,
  endpoint: OpencodeEndpoint
): Promise<void> {
  try {
    await env.DB.prepare(
      'UPDATE org_provider_models SET endpoint = ?, updated_at = ? WHERE id = ? AND endpoint IS NULL'
    )
      .bind(endpoint, new Date().toISOString(), modelId)
      .run();
  } catch {
    // Cache only — the next request simply probes again.
  }
}

/**
 * Extract visible text from a streamed chunk. Responses-API chunks carry an
 * array of `{ type: 'text' }` blocks instead of a plain string — without this
 * the answer text would silently drop alongside the thinking.
 */
/**
 * Extract the reasoning delta from a streamed model chunk, across every
 * shape our providers can produce:
 * - DeepSeek-style chat completions: `additional_kwargs.reasoning_content`.
 * - OpenAI Responses API (used whenever tools are bound): `additional_kwargs`
 *   `.reasoning` (`{ summary: [{ text }] }`, sometimes a plain string) or a
 *   `{ type: 'reasoning' }` block inside an array `content`.
 * Anything else yields '' — the caller treats it as "no thinking this chunk".
 */
export function extractReasoningDelta(message: {
  additional_kwargs?: unknown;
  content?: unknown;
}): string {
  const kwargs = message?.additional_kwargs as
    | { reasoning_content?: unknown; reasoning?: unknown }
    | undefined;
  if (typeof kwargs?.reasoning_content === 'string' && kwargs.reasoning_content) {
    return kwargs.reasoning_content;
  }
  const reasoning = kwargs?.reasoning;
  if (typeof reasoning === 'string' && reasoning) return reasoning;
  if (reasoning && typeof reasoning === 'object') {
    const summary = (reasoning as { summary?: unknown }).summary;
    if (Array.isArray(summary)) {
      const text = summary
        .map((part) =>
          part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
            ? (part as { text: string }).text
            : ''
        )
        .join('');
      if (text) return text;
    }
  }
  const content = message?.content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (!block || typeof block !== 'object') return '';
        const typed = block as { type?: unknown; reasoning?: unknown; text?: unknown };
        if (typed.type !== 'reasoning') return '';
        if (typeof typed.reasoning === 'string') return typed.reasoning;
        if (typeof typed.text === 'string') return typed.text;
        return '';
      })
      .join('');
  }
  return '';
}

export function extractContentDelta(message: { content?: unknown }): string {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (!block || typeof block !== 'object') return '';
        const typed = block as { type?: unknown; text?: unknown };
        return typed.type === 'text' && typeof typed.text === 'string' ? typed.text : '';
      })
      .join('');
  }
  return '';
}

/**
 * De-duplicate reasoning across chunk shapes. Incremental deltas
 * (DeepSeek) append; cumulative re-emits (Responses-API item snapshots that
 * repeat the whole summary so far) contribute only their novel suffix;
 * exact retransmits contribute nothing. Returns the new accumulated text
 * plus the delta the caller should emit.
 */
export function appendNovelReasoning(
  emitted: string,
  next: string
): { updated: string; delta: string } {
  if (!next || next === emitted) return { updated: emitted, delta: '' };
  if (next.startsWith(emitted)) return { updated: next, delta: next.slice(emitted.length) };
  if (emitted.includes(next)) return { updated: emitted, delta: '' };
  return { updated: emitted + next, delta: next };
}

/**
 * Rewrite one SSE line: some OpenAI-compatible providers (e.g. MiMo via
 * OpenCode) stream thinking as a top-level `reasoning` field on the choice
 * delta, which the AI SDK chat parser does not surface (it only knows
 * `reasoning_content`) — so the Trace would show tool calls with no
 * thinking. Copying it to `reasoning_content` makes the whole downstream
 * pipeline (extraction, ledger re-injection, thinking-delta) work unchanged.
 * Anything that doesn't match passes through byte-identical (modulo JSON
 * whitespace) — DeepSeek deltas already carry `reasoning_content` and
 * Responses-API events have no `choices` array, so both are untouched.
 */
export function rewriteReasoningSseLine(line: string): string {
  if (!line.startsWith('data:')) return line;
  const payload = line.slice(5).trimStart();
  if (!payload || payload === '[DONE]') return line;
  try {
    const event = JSON.parse(payload) as {
      choices?: Array<{ delta?: Record<string, unknown> }>;
    };
    const delta = event?.choices?.[0]?.delta;
    if (
      delta &&
      typeof delta.reasoning === 'string' &&
      delta.reasoning &&
      delta.reasoning_content === undefined
    ) {
      delta.reasoning_content = delta.reasoning;
    }
    return 'data: ' + JSON.stringify(event);
  } catch {
    return line;
  }
}

/**
 * Wrap an SSE response so every `data:` line goes through
 * rewriteReasoningSseLine. Non-SSE responses pass through untouched.
 * Chunk-boundary safe: partial lines are buffered until the newline lands.
 */
export function rewriteReasoningField(response: Response): Response {
  const contentType = response.headers.get('content-type') ?? '';
  if (!response.body || !contentType.includes('text/event-stream')) return response;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = '';
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        const newline = buffer.indexOf('\n');
        if (newline >= 0) {
          let line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (line.endsWith('\r')) line = line.slice(0, -1);
          controller.enqueue(encoder.encode(rewriteReasoningSseLine(line) + '\n'));
          return;
        }
        const { done, value } = await reader.read();
        if (done) {
          if (buffer) controller.enqueue(encoder.encode(rewriteReasoningSseLine(buffer)));
          controller.close();
          return;
        }
        buffer += decoder.decode(value, { stream: true });
      }
    },
    cancel() {
      void reader.cancel();
    }
  });
  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers
  });
}

function reasoningAwareFetch(
  ledger: ReasoningLedger | undefined,
  underlying: typeof fetch,
  diag?: DiagCollector
): typeof fetch {
  if (!ledger) return underlying;
  return async (input, init) => {
    if (
      init?.body &&
      typeof init.body === 'string' &&
      (init.method?.toUpperCase() ?? 'GET') === 'POST'
    ) {
      try {
        const bodyStr = init.body;
        // ── Synchronous block: no await between t0 and t3 ──────────────────
        const t0 = diag ? performance.now() : 0;
        const body = JSON.parse(bodyStr) as { messages?: unknown[] };
        const t1 = diag ? performance.now() : 0;
        if (Array.isArray(body.messages) && body.messages.length) {
          body.messages = ledger.apply(body.messages);
          const t2 = diag ? performance.now() : 0;
          const newBodyStr = JSON.stringify(body);
          const t3 = diag ? performance.now() : 0;
          init = { ...init, body: newBodyStr };
          // ── End synchronous block ──────────────────────────────────────────
          if (diag) {
            diag.recordFetch({
              bodyBefore_bytes: bodyStr.length,
              bodyAfter_bytes: newBodyStr.length,
              parse_ms: t1 - t0,
              apply_ms: t2 - t1,
              stringify_ms: t3 - t2,
              syncBlock_ms: t3 - t0
            });
          }
        }
      } catch {
        // Non-JSON body: forward unchanged.
      }
    }
    const response = await underlying(input, init);
    if (!response.ok) {
      // Upstream (LiteLLM proxy, tenant-direct provider, or Zen behind
      // them) rejected the call. Log route + status + body snippet so the next
      // "An error occurred" can be correlated server-side instead of
      // guessed from the browser. No headers or keys are logged — the URL
      // carries none, and error bodies are provider error envelopes.
      try {
        const rawUrl =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        let where = '?';
        try {
          const parsed = new URL(rawUrl);
          where = `${parsed.hostname}${parsed.pathname}`;
        } catch {
          /* keep placeholder */
        }
        let model = '?';
        if (init?.body && typeof init.body === 'string') {
          try {
            const parsedBody = JSON.parse(init.body) as { model?: unknown };
            if (typeof parsedBody.model === 'string') model = parsedBody.model;
          } catch {
            /* keep placeholder */
          }
        }
        const snippet = (
          await response
            .clone()
            .text()
            .catch(() => '')
        ).slice(0, 300);
        console.error(
          `[agent-upstream] model=${model} ${where} -> HTTP ${response.status} :: ${snippet}`
        );
      } catch {
        /* logging must never break traffic */
      }
    }
    return rewriteReasoningField(response);
  };
}

/**
 * Merge extra top-level body params into JSON POST requests (AI SDK driver).
 * Mirrors the old `modelKwargs` approach for the same turn: DeepSeek
 * chat needs the flat `reasoning_effort`, while LiteLLM-routed reasoning
 * models need the nested `reasoning: { effort }` shape the proxy maps to
 * the Responses protocol. Absent when there is nothing to add.
 */
export function withExtraBody(
  underlying: typeof fetch,
  extra: Record<string, unknown> | undefined
): typeof fetch {
  if (!extra) return underlying;
  return (async (input: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
    let nextInit = init;
    if (init?.body && typeof init.body === 'string') {
      try {
        const parsed = JSON.parse(init.body) as Record<string, unknown>;
        nextInit = { ...init, body: JSON.stringify({ ...parsed, ...extra }) };
      } catch {
        // Non-JSON body — pass through untouched.
      }
    }
    return underlying(input, nextInit);
  }) as typeof fetch;
}

export interface AiSdkLoopModel {
  model: import('ai').LanguageModel;
  temperature: number | undefined;
  maxOutputTokens: number;
  /** True when the Responses API serves this turn (native reasoning parts; raw fallback off). */
  useResponses: boolean;
}

/**
 * AI SDK model factory: same transport decision, same tenant
 * credential handling, same endpoint probing — but returns a LanguageModel
 * backed by the shared fetch shim (reasoning re-injection + effort body).
 * Uses the Responses API for tenant opencode `responses` endpoints;
 * everything else is chat-completions.
 */
/**
 * Tenant-native OpenCode direct-to-Zen model (shared by probing and the
 * real call). Routes strictly by endpoint: explicit 'responses' keeps the
 * Responses API, everything else uses chat completions.
 */
async function buildTenantOpencodeAiSdk(
  env: Env,
  selected: GatewayAgentModel,
  sessionId: string | undefined,
  effort: string | undefined,
  ledger: import('./loop-infra').ReasoningLedger | undefined,
  diag: import('./loop-infra').DiagCollector | undefined
): Promise<AiSdkLoopModel> {
  const { createOpenAI } = await import('@ai-sdk/openai');
  const maxOutputTokens = positiveIntEnv(env.AGENT_MAX_TOKENS, DEFAULT_AGENT_MAX_TOKENS);
  const fetchWithShim = (extra: Record<string, unknown> | undefined) =>
    reasoningAwareFetch(ledger, withExtraBody(fetch, extra), diag);
  const { apiKey } = await resolveTenantModelCallConfig(env, selected, { requireBaseUrl: false });
  const sessionHeaders = opencodeSessionHeaders(undefined, sessionId, { forceOpencode: true });
  const isResponses = selected.endpoint === 'responses';
  const isClaudeTenant = /claude/i.test(selected.model);
  // Responses takes { reasoning: { effort } }, chat takes the flat reasoning_effort;
  // chat takes the flat reasoning_effort; claude takes neither.
  const extra =
    !effort || isClaudeTenant
      ? undefined
      : isResponses
        ? { reasoning: { effort } }
        : { reasoning_effort: effort };
  const provider = createOpenAI({
    baseURL: DIRECT_OPENCODE_BASE_URL,
    apiKey,
    headers: sessionHeaders ?? undefined,
    fetch: fetchWithShim(extra)
  });
  return {
    model: isResponses ? provider.responses(selected.model) : provider.chat(selected.model),
    temperature: isResponses ? undefined : 0,
    maxOutputTokens,
    useResponses: isResponses
  };
}

/**
 * Reasoning effort for a tenant (BYOK) chat call.
 *
 * Self-hosted OpenAI-compatible servers (Ollama, vLLM, llama.cpp) are not in
 * the models.dev catalog, so nothing tells us whether they reason. The
 * DeepSeek-tuned default `high` makes thinking models (e.g. qwen3) burn the
 * whole completion budget on reasoning and never emit a tool call, so send
 * `none` unless the request or the operator asked otherwise, or the catalog
 * marks the model as a reasoning model.
 */
export function resolveTenantEffort(input: {
  providerType: string;
  /** `requestOverride ?? configured default`. */
  effort: string | undefined;
  requestOverride: string | undefined;
  envValue: string | undefined;
  catalogReasoning: boolean | undefined;
}): string | undefined {
  if (input.providerType !== 'openai-compatible') return input.effort;
  if (input.requestOverride) return input.requestOverride;
  if ((input.envValue ?? '').trim() !== '') return input.effort;
  if (input.catalogReasoning === true) return input.effort;
  return 'none';
}

export async function createAiSdkModel(
  env: Env,
  selected: GatewayAgentModel,
  sessionId: string | undefined,
  reasoningEffortOverride: string | undefined,
  ledger: import('./loop-infra').ReasoningLedger | undefined,
  diag: import('./loop-infra').DiagCollector | undefined,
  opts?: { forceResponses?: boolean }
): Promise<AiSdkLoopModel> {
  const { createOpenAI } = await import('@ai-sdk/openai');
  const rawEffortEnv = env.AGENT_REASONING_EFFORT?.trim() ?? '';
  const effort = reasoningEffortOverride ?? resolveReasoningEffort(env.AGENT_REASONING_EFFORT);
  const maxOutputTokens = positiveIntEnv(env.AGENT_MAX_TOKENS, DEFAULT_AGENT_MAX_TOKENS);
  const fetchWithShim = (extra: Record<string, unknown> | undefined) =>
    reasoningAwareFetch(ledger, withExtraBody(fetch, extra), diag);

  if (resolveTransport(selected) === 'direct-tenant') {
    if (selected.nativeProviderSlug === 'opencode' && !selected.endpoint) {
      const learned = await probeOpencodeEndpoint(env, selected, sessionId);
      if (learned) {
        selected = { ...selected, endpoint: learned };
        void persistLearnedEndpoint(env, selected.id, learned);
      }
    }
    if (selected.nativeProviderSlug === 'opencode') {
      if (opts?.forceResponses !== undefined) {
        selected = {
          ...selected,
          endpoint: opts.forceResponses ? 'responses' : 'chat-completions'
        };
      }
      return buildTenantOpencodeAiSdk(env, selected, sessionId, effort, ledger, diag);
    }
    const { apiKey, baseUrl, providerType } = await resolveTenantModelCallConfig(env, selected);
    const sessionHeaders = opencodeSessionHeaders(baseUrl, sessionId);
    const tenantEffort = resolveTenantEffort({
      providerType,
      effort,
      requestOverride: reasoningEffortOverride,
      envValue: rawEffortEnv,
      catalogReasoning: selected.reasoning
    });
    const provider = createOpenAI({
      baseURL: baseUrl ?? DIRECT_OPENCODE_BASE_URL,
      apiKey,
      headers: sessionHeaders ?? undefined,
      fetch: fetchWithShim(tenantEffort ? { reasoning_effort: tenantEffort } : undefined)
    });
    return {
      model: provider.chat(selected.model),
      temperature: 0,
      maxOutputTokens,
      useResponses: false
    };
  }

  // Platform (LiteLLM): claude takes neither reasoning nor temperature.
  // Luna/spark historically required the Responses API. Now directory-driven:
  // `provider.shape` from models.dev (`responses` vs `completions`) is the
  // primary signal via `resolveProviderShape` (family fallback covers the
  // `openai/gpt-6-luna` case where the canonical entry has no shape but
  // `aixy/…` does). Hard-coded family regex remains only as the last
  // resort when the catalog is unavailable (cold start).
  const isClaudePlatform = /claude/i.test(selected.model);
  let isLunaSpark: boolean;
  if (opts?.forceResponses !== undefined) {
    isLunaSpark = opts.forceResponses;
  } else if (isClaudePlatform) {
    isLunaSpark = false;
  } else {
    let shape: string | undefined;
    try {
      const catalog = await getSlimCatalogFromCache(env).catch(() => null);
      shape = resolveProviderShape(catalog, selected.model);
    } catch {
      shape = undefined;
    }
    if (shape === 'responses') isLunaSpark = true;
    else if (shape === 'completions' || shape === 'chat' || shape === 'chat_completions')
      isLunaSpark = false;
    else if (shape) isLunaSpark = shape.toLowerCase().includes('response');
    else isLunaSpark = /luna|spark/i.test(selected.model);
  }
  const litellmKey = env.LITELLM_MASTER_KEY?.trim();
  if (!litellmKey) throw new Error('LITELLM_MASTER_KEY is not configured.');
  const litellmBaseUrl = env.LITELLM_PROXY_URL?.trim();
  if (!litellmBaseUrl)
    throw new Error(
      'LITELLM_PROXY_URL is not configured. Point it at the LiteLLM proxy (e.g. http://litellm:4000/v1).'
    );
  const sessionExtraHeaders = opencodeSessionHeaders(undefined, sessionId, { forceOpencode: true });
  if (isLunaSpark) {
    const provider = createOpenAI({
      baseURL: litellmBaseUrl,
      apiKey: litellmKey,
      headers: sessionExtraHeaders ? { ...sessionExtraHeaders } : undefined,
      fetch: fetchWithShim(
        effort || sessionExtraHeaders
          ? {
              ...(effort ? { reasoning: { effort } } : {}),
              ...(sessionExtraHeaders ? { extra_headers: sessionExtraHeaders } : {})
            }
          : undefined
      )
    });
    return {
      model: provider.responses(selected.model),
      temperature: undefined,
      maxOutputTokens,
      useResponses: true
    };
  }
  const reasoningBody = !effort || isClaudePlatform ? undefined : { reasoning_effort: effort };
  const provider = createOpenAI({
    baseURL: litellmBaseUrl,
    apiKey: litellmKey,
    headers: sessionExtraHeaders ? { ...sessionExtraHeaders } : undefined,
    fetch: fetchWithShim(
      reasoningBody || sessionExtraHeaders
        ? {
            ...(reasoningBody ?? {}),
            ...(sessionExtraHeaders ? { extra_headers: sessionExtraHeaders } : {})
          }
        : undefined
    )
  });
  return {
    model: provider.chat(selected.model),
    temperature: isClaudePlatform ? undefined : 0,
    maxOutputTokens,
    useResponses: false
  };
}
