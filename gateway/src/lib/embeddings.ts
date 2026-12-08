import type { Env } from '../types';

/**
 * Text embeddings + rerank via Cloudflare Workers AI (bge-m3 / bge-reranker-base).
 *
 * Called DIRECTLY against api.cloudflare.com — NOT through the AI Gateway
 * `workers-ai` route. Verified live: the gateway route answers 401/2009
 * `Unauthorized` for credentials that work everywhere else (BYOK chat via
 * the same gateway is unaffected), while the direct API returns vectors
 * immediately. Fewer moving parts, no dashboard spelunking; the only cost
 * is losing gateway-side observability for these tiny non-streaming calls.
 */

export const EMBEDDING_MODEL = '@cf/baai/bge-m3';
export const EMBEDDING_DIMS = 1024;
export const RERANK_MODEL = '@cf/baai/bge-reranker-base';
/**
 * Image captioning for image RAG (P2): the same Workers AI account/token as
 * embeddings, vision-instruct model instead of bge. Captions become ordinary
 * text chunks, so images are searchable via the existing pgvector pipeline
 * with no new credentials and no new serving.
 */
export const IMAGE_CAPTION_MODEL = '@cf/meta/llama-3.2-11b-vision-instruct';
/** Vision payload cap — mirrors ATTACHMENT_VISION_MAX_BYTES in agents/service. */
export const IMAGE_CAPTION_MAX_BYTES = 10 * 1024 * 1024;
/** Caption length cap — keeps the artifact to 1-2 chunks by construction. */
export const IMAGE_CAPTION_MAX_TOKENS = 1024;
/** Texts per embedding request (keeps payloads small and failures cheap). */
export const EMBED_BATCH_SIZE = 16;
/** Per-text input cap (chars) — bge-m3 truncates at 8192 tokens server-side;
 *  chunks are ≤2000 chars by construction, this only guards ad-hoc callers. */
export const EMBED_TEXT_CAP = 8000;
/** Default parallel embedding batches (env `EMBED_CONCURRENCY`, min 1).
 *  Small enough to stay far below Workers AI rate limits; large enough that
 *  a 100-chunk document embeds in ~6 round trips instead of ~100 serially. */
export const EMBED_CONCURRENCY_DEFAULT = 3;

export function embedConcurrency(env: Env): number {
  const raw = Number.parseInt(env.EMBED_CONCURRENCY ?? '', 10);
  if (!Number.isFinite(raw)) return EMBED_CONCURRENCY_DEFAULT;
  return Math.min(Math.max(raw, 1), 8);
}

/**
 * Bounded parallel map preserving input order (exported for tests). Worker
 * pool of `limit`: a rejection stops scheduling new items but in-flight
 * work runs to completion; the first error propagates.
 */
export async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  let failed: unknown = null;
  const workers = Array.from(
    { length: Math.min(Math.max(limit, 1), Math.max(items.length, 1)) },
    async () => {
      while (true) {
        if (failed !== null) return;
        const index = next;
        next += 1;
        if (index >= items.length) return;
        try {
          out[index] = await fn(items[index]!, index);
        } catch (error) {
          if (failed === null) failed = error;
          return;
        }
      }
    }
  );
  await Promise.all(workers);
  if (failed !== null) throw failed;
  return out;
}

export function embeddingEndpoint(env: Env, model: string): string {
  return `https://api.cloudflare.com/client/v4/accounts/${env.AI_GATEWAY_ACCOUNT_ID}/ai/run/${model}`;
}

/**
 * Credential for Workers AI routes (embeddings/rerank/whisper) — the only
 * Cloudflare surface left after the Batch 3 AI Gateway removal.
 */
export function workersAiToken(env: Env): string | undefined {
  return env.WORKERS_AI_TOKEN || undefined;
}

/** Headers for a direct Workers AI call (standard Authorization bearer). */
export function workersAiHeaders(env: Env): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${workersAiToken(env) ?? ''}`
  };
}

function requireEmbeddingConfig(env: Env): void {
  if (!env.AI_GATEWAY_ACCOUNT_ID || !workersAiToken(env)) {
    throw new Error('Embedding is not configured.');
  }
}

/**
 * Embed one API batch. Single request; see embedTexts for batching policy.
 */
async function embedBatch(env: Env, batch: string[]): Promise<number[][]> {
  let response: Response;
  try {
    response = await fetch(embeddingEndpoint(env, EMBEDDING_MODEL), {
      method: 'POST',
      headers: workersAiHeaders(env),
      body: JSON.stringify({ text: batch }),
      signal: AbortSignal.timeout(60000)
    });
  } catch {
    throw new Error('Embedding provider unavailable.');
  }
  if (!response.ok) {
    // 401 here means the Cloudflare credential has no Workers AI grant
    // (chat/BYOK routes can work while workers-ai stays forbidden) — say
    // so explicitly instead of a bare status.
    if (response.status === 401) {
      throw new Error('Embedding rejected (401): the Cloudflare token lacks Workers AI permission.');
    }
    throw new Error(`Embedding failed (${response.status}).`);
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error('Embedding failed (unparseable response).');
  }
  const data = (payload as { result?: { data?: unknown } } | null)?.result?.data;
  if (!Array.isArray(data) || data.length !== batch.length) {
    throw new Error('Embedding failed (unexpected response shape).');
  }
  const out: number[][] = [];
  for (const vector of data) {
    if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIMS || !vector.every((v) => typeof v === 'number' && Number.isFinite(v))) {
      throw new Error('Embedding failed (unexpected vector shape).');
    }
    out.push(vector as number[]);
  }
  return out;
}

/**
 * Embed texts -> one 1024-dim vector each, order-preserved. Batched at
 * EMBED_BATCH_SIZE with bounded parallelism (`embedConcurrency`). A failed
 * batch throws with the same taxonomy as before. Callers persist per
 * batch (see embedDocumentChunks), so a retry resumes at the remaining
 * NULL rows idempotently instead of restarting the document.
 */
export async function embedTexts(env: Env, texts: string[]): Promise<number[][]> {
  requireEmbeddingConfig(env);
  if (texts.length === 0) return [];
  const batches: string[][] = [];
  for (let start = 0; start < texts.length; start += EMBED_BATCH_SIZE) {
    batches.push(texts.slice(start, start + EMBED_BATCH_SIZE).map((text) => text.slice(0, EMBED_TEXT_CAP)));
  }
  const results = await mapLimit(batches, embedConcurrency(env), (batch) => embedBatch(env, batch));
  return results.flat();
}

/** pgvector text input for a bound param (`CAST(? AS VECTOR)` at the call site). */
export function formatVectorParam(vector: number[]): string {
  return `[${vector.join(',')}]`;
}

/** Worker-safe base64 (btoa over 32KB slices — no Node Buffer in workers). */
function base64EncodeBytes(bytes: Uint8Array): string {
  let binary = '';
  const CHUNK = 0x8000;
  for (let index = 0; index < bytes.length; index += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(index, index + CHUNK));
  }
  return btoa(binary);
}

const IMAGE_CAPTION_PROMPT =
  'Describe this image in detail: what it shows, key objects, people, setting, and any notable visual details. ' +
  'Then transcribe ALL text visible in the image verbatim under a "Visible text:" line (write "Visible text: none" when there is none). ' +
  'Be factual — do not guess beyond what is visible.';

/**
 * Image captioning providers. `workers-ai` is the historical default
 * (Cloudflare Workers AI vision-instruct, same account/token as
 * embeddings). `litellm` routes through the LiteLLM proxy's OpenAI-compatible
 * chat/completions with a data-URL image (same baseURL + master-key
 * convention as model-factory.ts). `auto` (default) prefers LiteLLM when
 * it is configured and falls back to Workers AI; Workers-AI-only deploys
 * behave exactly as before.
 */
export type ImageCaptionProviderName = 'litellm' | 'workers-ai';

export interface ImageCaptionResult {
  text: string;
  provider: ImageCaptionProviderName;
  model: string;
}

/** `config` = fix the setup (protocol/permission/model), never retry;
 *  `transient` = may succeed later (network/timeout/429/5xx). */
export type ImageCaptionErrorKind = 'config' | 'transient';

export class ImageCaptionError extends Error {
  readonly httpStatus: number | null;
  readonly providerCode: number | string | null;
  readonly providerMessage: string | null;
  readonly kind: ImageCaptionErrorKind;
  readonly provider: ImageCaptionProviderName;

  constructor(opts: {
    message: string;
    kind: ImageCaptionErrorKind;
    provider: ImageCaptionProviderName;
    httpStatus?: number | null;
    providerCode?: number | string | null;
    providerMessage?: string | null;
  }) {
    super(opts.message);
    this.name = 'ImageCaptionError';
    this.kind = opts.kind;
    this.provider = opts.provider;
    this.httpStatus = opts.httpStatus ?? null;
    this.providerCode = opts.providerCode ?? null;
    this.providerMessage = opts.providerMessage ?? null;
  }
}

/** Cloudflare error code meaning "call the model once with prompt `agree`".
 *  The gateway must never auto-accept on the account holder's behalf. */
const MODEL_AGREEMENT_CODE = 5016;

function truncateProviderText(text: string, cap = 300): string {
  return text.length > cap ? `${text.slice(0, cap)}\u2026` : text;
}

interface ProviderFailure {
  code: number | string | null;
  message: string | null;
}

/** Read a provider error body without ever throwing (unparseable -> {}). */
async function readProviderFailure(response: Response): Promise<ProviderFailure> {
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return { code: null, message: null };
  }
  const record = (payload ?? {}) as Record<string, unknown>;
  // Cloudflare Workers AI: { success: false, errors: [{ code, message }] }.
  const cfError = Array.isArray(record.errors) ? (record.errors[0] as Record<string, unknown> | undefined) : undefined;
  if (cfError) {
    return {
      code:
        typeof cfError.code === 'number' || typeof cfError.code === 'string' ? cfError.code : null,
      message: typeof cfError.message === 'string' ? cfError.message : null
    };
  }
  // OpenAI-compatible (LiteLLM): { error: { message, type/code } }.
  const oaiError = record.error as Record<string, unknown> | undefined;
  if (oaiError && typeof oaiError === 'object') {
    return {
      code:
        typeof oaiError.code === 'number' || typeof oaiError.code === 'string'
          ? oaiError.code
          : typeof oaiError.type === 'string'
            ? oaiError.type
            : null,
      message: typeof oaiError.message === 'string' ? oaiError.message : null
    };
  }
  return { code: null, message: null };
}

function classifyCaptionFailure(status: number | null, code: number | string | null): ImageCaptionErrorKind {
  if (code === MODEL_AGREEMENT_CODE) return 'config';
  if (status === 401 || status === 403) return 'config';
  if (status === 429) return 'transient';
  if (status !== null && status >= 500) return 'transient';
  if (status === null) return 'transient';
  // Other 4xx (e.g. 400): the request itself is rejected — retrying the
  // same bytes cannot help, so this is terminal, not transient.
  return 'config';
}

function agreementHint(model: string): string {
  return (
    `Image captioning needs a one-time model-license agreement on this Cloudflare account ` +
    `(code 5016): call ${model} once with prompt "agree" using the same token, then retry. ` +
    `The gateway never auto-accepts on the account holder's behalf.`
  );
}

function captionErrorMessage(args: {
  provider: ImageCaptionProviderName;
  model: string;
  status: number | null;
  code: number | string | null;
  providerMessage: string | null;
}): string {
  const where = `${args.provider}/${args.model}`;
  if (args.code === MODEL_AGREEMENT_CODE) return `${agreementHint(args.model)} [${where}]`;
  const detail = args.providerMessage ? truncateProviderText(args.providerMessage) : null;
  const statusPart = args.status !== null ? ` (${args.status})` : '';
  const codePart = args.code !== null ? ` [code ${args.code}]` : '';
  if (args.provider === 'litellm' && !detail) {
    return `Image captioning via LiteLLM${statusPart} failed${codePart} with no error detail.`;
  }
  if (args.provider === 'workers-ai' && args.status === 401) {
    return 'Image captioning rejected (401): the Cloudflare token lacks Workers AI permission.';
  }
  if (args.provider === 'workers-ai' && args.status === 403 && !detail) {
    return 'Image captioning rejected (403): the vision model is not available for this Cloudflare account, or the token lacks permission.';
  }
  return `Image captioning via ${where}${statusPart} failed${codePart}${detail ? `: ${detail}` : '.'}`;
}

/** Which caption provider to try first (and whether to fall back). */
function resolveCaptionRoute(env: Env): {
  primary: ImageCaptionProviderName;
  fallback: ImageCaptionProviderName | null;
  model: string;
} {
  const configured = (env.IMAGE_CAPTION_MODEL || '').trim();
  const litellmReady = !!env.LITELLM_PROXY_URL?.trim() && configured !== '';
  const setting = (env.IMAGE_CAPTION_PROVIDER || 'auto').trim().toLowerCase();
  if (setting === 'litellm') {
    if (!litellmReady) {
      throw new ImageCaptionError({
        message:
          'Image captioning provider is "litellm" but IMAGE_CAPTION_MODEL or LITELLM_PROXY_URL is not configured.',
        kind: 'config',
        provider: 'litellm'
      });
    }
    return { primary: 'litellm', fallback: null, model: configured };
  }
  if (setting === 'workers-ai') {
    return { primary: 'workers-ai', fallback: null, model: IMAGE_CAPTION_MODEL };
  }
  if (setting !== 'auto') {
    throw new ImageCaptionError({
      message: `Unknown IMAGE_CAPTION_PROVIDER ${JSON.stringify(setting)} (expected litellm, workers-ai or auto).`,
      kind: 'config',
      provider: 'workers-ai'
    });
  }
  if (litellmReady) return { primary: 'litellm', fallback: 'workers-ai', model: configured };
  return { primary: 'workers-ai', fallback: null, model: IMAGE_CAPTION_MODEL };
}

async function captionViaWorkersAI(
  env: Env,
  image: { bytes: Uint8Array; mime: string; name: string }
): Promise<string> {
  const mime = (image.mime || 'image/jpeg').split(';')[0].trim() || 'image/jpeg';
  let response: Response;
  try {
    response = await fetch(embeddingEndpoint(env, IMAGE_CAPTION_MODEL), {
      method: 'POST',
      headers: workersAiHeaders(env),
      body: JSON.stringify({
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: IMAGE_CAPTION_PROMPT },
              { type: 'image_url', image_url: { url: `data:${mime};base64,${base64EncodeBytes(image.bytes)}` } }
            ]
          }
        ],
        max_tokens: IMAGE_CAPTION_MAX_TOKENS
      }),
      signal: AbortSignal.timeout(180000)
    });
  } catch (error) {
    throw new ImageCaptionError({
      message: `Image captioning via workers-ai unreachable: ${error instanceof Error ? error.message : String(error)}`,
      kind: 'transient',
      provider: 'workers-ai'
    });
  }
  if (!response.ok) {
    const failure = await readProviderFailure(response);
    const kind = classifyCaptionFailure(response.status, failure.code);
    throw new ImageCaptionError({
      message: captionErrorMessage({
        provider: 'workers-ai',
        model: IMAGE_CAPTION_MODEL,
        status: response.status,
        code: failure.code,
        providerMessage: failure.message
      }),
      kind,
      provider: 'workers-ai',
      httpStatus: response.status,
      providerCode: failure.code,
      providerMessage: failure.message ? truncateProviderText(failure.message) : null
    });
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new ImageCaptionError({
      message: 'Image captioning via workers-ai returned an unparseable response.',
      kind: 'config',
      provider: 'workers-ai',
      httpStatus: 200
    });
  }
  const text = (payload as { result?: { response?: unknown } } | null)?.result?.response;
  if (typeof text !== 'string' || !text.trim()) {
    throw new ImageCaptionError({
      message: 'Image captioning via workers-ai returned an unexpected response shape.',
      kind: 'config',
      provider: 'workers-ai',
      httpStatus: 200
    });
  }
  return text.trim();
}

async function captionViaLiteLLM(
  env: Env,
  image: { bytes: Uint8Array; mime: string; name: string },
  model: string
): Promise<string> {
  // Same transport convention as model-factory.ts: LITELLM_PROXY_URL already
  // carries the /v1 prefix, Bearer LITELLM_MASTER_KEY. Raw fetch (not the AI
  // SDK): a single non-streaming call with the OpenAI chat format.
  const base = (env.LITELLM_PROXY_URL || '').trim().replace(/\/+$/, '');
  const key = env.LITELLM_MASTER_KEY?.trim() || '';
  const mime = (image.mime || 'image/jpeg').split(';')[0].trim() || 'image/jpeg';
  let response: Response;
  try {
    response = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: IMAGE_CAPTION_PROMPT },
              {
                type: 'image_url',
                image_url: { url: `data:${mime};base64,${base64EncodeBytes(image.bytes)}` }
              }
            ]
          }
        ],
        max_tokens: IMAGE_CAPTION_MAX_TOKENS
      }),
      signal: AbortSignal.timeout(180000)
    });
  } catch (error) {
    throw new ImageCaptionError({
      message: `Image captioning via LiteLLM unreachable: ${error instanceof Error ? error.message : String(error)}`,
      kind: 'transient',
      provider: 'litellm'
    });
  }
  if (!response.ok) {
    const failure = await readProviderFailure(response);
    const kind = classifyCaptionFailure(response.status, failure.code);
    throw new ImageCaptionError({
      message: captionErrorMessage({
        provider: 'litellm',
        model,
        status: response.status,
        code: failure.code,
        providerMessage: failure.message
      }),
      kind,
      provider: 'litellm',
      httpStatus: response.status,
      providerCode: failure.code,
      providerMessage: failure.message ? truncateProviderText(failure.message) : null
    });
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new ImageCaptionError({
      message: 'Image captioning via LiteLLM returned an unparseable response.',
      kind: 'config',
      provider: 'litellm',
      httpStatus: 200
    });
  }
  const message = (payload as { choices?: Array<{ message?: { content?: unknown } }> } | null)?.choices?.[0]
    ?.message?.content;
  const text = Array.isArray(message)
    ? message
        .map((part) => (typeof part === 'object' && part !== null && 'text' in part ? String((part as { text: unknown }).text) : ''))
        .join('')
    : typeof message === 'string'
      ? message
      : '';
  if (!text.trim()) {
    throw new ImageCaptionError({
      message: 'Image captioning via LiteLLM returned an unexpected response shape.',
      kind: 'config',
      provider: 'litellm',
      httpStatus: 200
    });
  }
  return text.trim();
}

/**
 * Caption one image -> plain text, ready to chunk + embed like any
 * document. Provider routing: IMAGE_CAPTION_PROVIDER `litellm` |
 * `workers-ai` | `auto` (default; LiteLLM first when configured, Workers AI
 * fallback). Returns the text plus which provider/model produced it so the
 * index can stamp parser_version for ops.
 *
 * Detached-path only (tens of seconds): throws ImageCaptionError (with
 * kind/providerCode, never tokens or request bodies) so callers can
 * classify config vs transient. Oversized input throws immediately
 * (resizing needs an image library the worker lacks — the console already
 * downscales uploads to <=2048px JPEG client-side).
 */
export async function captionImage(
  env: Env,
  image: { bytes: Uint8Array; mime: string; name: string }
): Promise<ImageCaptionResult> {
  requireEmbeddingConfig(env);
  if (!image.bytes.length) throw new ImageCaptionError({
    message: 'Image captioning failed (empty image).',
    kind: 'config',
    provider: 'workers-ai'
  });
  if (image.bytes.length > IMAGE_CAPTION_MAX_BYTES) {
    throw new ImageCaptionError({
      message: `Image "${image.name}" exceeds the 10MB captioning limit \u2014 re-upload a smaller image.`,
      kind: 'config',
      provider: 'workers-ai'
    });
  }
  const route = resolveCaptionRoute(env);
  const attempt = route.primary === 'litellm'
    ? () => captionViaLiteLLM(env, image, route.model)
    : () => captionViaWorkersAI(env, image);
  try {
    const text = await attempt();
    return { text, provider: route.primary, model: route.model };
  } catch (error) {
    const primaryFailed = error instanceof ImageCaptionError ? error : new ImageCaptionError({
      message: error instanceof Error ? error.message : String(error),
      kind: 'transient',
      provider: route.primary
    });
    // Fallback only exists in auto mode: a malformed LiteLLM request (400)
    // is our bug, not an outage — surface it instead of masking it.
    const fallbackable =
      route.fallback !== null &&
      !(primaryFailed instanceof ImageCaptionError && primaryFailed.httpStatus === 400);
    if (!fallbackable) throw primaryFailed;
    console.warn('image caption falling back', {
      from: `${route.primary}/${route.model}`,
      to: `${route.fallback}/${IMAGE_CAPTION_MODEL}`,
      reason: truncateProviderText(primaryFailed.message, 200)
    });
    try {
      const text = await captionViaWorkersAI(env, image);
      return { text, provider: 'workers-ai', model: IMAGE_CAPTION_MODEL };
    } catch (fallbackError) {
      const fallbackFailed = fallbackError instanceof ImageCaptionError ? fallbackError : new ImageCaptionError({
        message: fallbackError instanceof Error ? fallbackError.message : String(fallbackError),
        kind: 'transient',
        provider: 'workers-ai'
      });
      throw new ImageCaptionError({
        message:
          `Image captioning failed on both providers ` +
          `(litellm: ${truncateProviderText(primaryFailed.message, 200)}; ` +
          `workers-ai: ${truncateProviderText(fallbackFailed.message, 200)}).`,
        kind: primaryFailed.kind === 'transient' || fallbackFailed.kind === 'transient' ? 'transient' : 'config',
        provider: 'litellm'
      });
    }
  }
}

export interface RerankedEntry {
  index: number;
  score: number;
}

/**
 * Rerank (query, passage) pairs -> relevance scores in [0,1], order of input.
 * Best-effort BY CONTRACT: any failure (transport, shape, empty) returns null
 * and callers keep vector order — rerank must never fail a search.
 */
export async function rerankPairs(env: Env, query: string, passages: string[]): Promise<RerankedEntry[] | null> {
  if (passages.length === 0) return [];
  try {
    requireEmbeddingConfig(env);
    const response = await fetch(embeddingEndpoint(env, RERANK_MODEL), {
      method: 'POST',
      headers: workersAiHeaders(env),
      body: JSON.stringify({
        query,
        contexts: passages.map((text) => ({ text: text.slice(0, EMBED_TEXT_CAP) }))
      }),
      signal: AbortSignal.timeout(60000)
    });
    if (!response.ok) return null;
    const payload = (await response.json()) as { result?: { response?: unknown } };
    const entries = payload?.result?.response;
    if (!Array.isArray(entries) || entries.length !== passages.length) return null;
    const out: RerankedEntry[] = [];
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index] as { score?: unknown; index?: unknown; id?: unknown } | null;
      const score = typeof entry?.score === 'number' && Number.isFinite(entry.score) ? entry.score : null;
      if (score === null) return null;
      const rawIndex = typeof entry?.index === 'number' ? entry.index : typeof entry?.id === 'number' ? entry.id : index;
      out.push({ index: rawIndex, score });
    }
    return out;
  } catch {
    return null;
  }
}
