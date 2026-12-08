import type { AgentChartSpec, AgentThinking, AgentToolCall } from './types';
import type { AgentAttachment } from './attachments';
import { gatewayApiUrl, gatewayFetch } from '@/lib/gateway-client';
import { getUserManager } from '@/lib/auth/user-manager';
import { getCurrentLanguageCode } from '@/lib/i18n';
import { useActiveOrgStore } from '@/lib/auth/use-active-org';

// Stall detection: if no SSE event arrives within this window the stream is
// considered interrupted (e.g. the backend worker was force-terminated and the
// connection silently dropped). A normal long Thinking stream keeps emitting
// events, so the window measures inter-event silence, not total duration.
const STALL_TIMEOUT_MS = 30000;
// After a `tool-call` event the backend legitimately goes silent while the tool
// executes (SQL cap is ~30s), so allow a longer silence window there.
const TOOL_STALL_TIMEOUT_MS = 60000;

/** Thrown when the SSE stream is interrupted abnormally (stall, dropped connection, or premature close without an end event). */
export class AgentStreamInterruptedError extends Error {
  constructor() {
    super('The response stream was interrupted.');
    this.name = 'AgentStreamInterruptedError';
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

export interface AgentStatus {
  enabled: boolean;
}

export interface AgentModel {
  id: string;
  name: string;
  provider: string;
  isDefault: boolean;
  /** Native provider slug (org/personal models); mirrors the gateway payload. */
  nativeProviderSlug?: string;
  /** Model tier (platform/org/personal); mirrors the gateway payload. */
  tier?: 'platform' | 'org' | 'personal';
  // P0 model-picker metadata (opencode parity), enriched by the gateway
  // from the models.dev catalog. All optional: unknown for custom
  // models the catalog cannot match.
  /** USD per million tokens. */
  cost?: { input: number; output: number };
  modalities?: { input: string[]; output: string[] };
  reasoning?: boolean;
  /** Thinking-strength options; absent/empty = no selector UI. */
  reasoningEffortOptions?: string[];
  /** `limit.context` from the catalog. */
  contextLimit?: number;
  family?: string;
  /** ISO `release_date` from the catalog (drives the Latest badge). */
  releaseDate?: string;
  /** `last_updated` from the catalog (shown as Updated). */
  lastUpdated?: string;
  /** Platform-funded (free to the org user) vs tenant BYOK. */
  free?: boolean;
}

export interface AgentThreadRecord {
  id: string;
  userId: string;
  title: string | null;
  connectionId: string | null;
  /** Pinned threads sort first. Absent on older gateways. */
  pinned?: boolean;
  /** Latest user message snippet (≤120 chars) for list previews.
   * Provided by the gateway list endpoints; absent on older gateways. */
  preview?: string | null;
  /** Total message count for the thread. Absent on older gateways. */
  messageCount?: number;
  createdAt: string;
  updatedAt: string;
}

export interface AgentCommentary {
  /** 1-based tool step the commentary belongs to (same space as thinking). */
  step: number;
  text: string;
}

export interface AgentMessageRecord {
  id: string;
  threadId: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
  thinking?: AgentThinking[] | null;
  toolCalls?: Array<AgentToolCall> | null;
  chartSpecs?: AgentChartSpec[] | null;
  attachments?: AgentAttachment[] | null;
  /** Public commentary between tool steps (0056); folded into Run activity. */
  commentary?: AgentCommentary[] | null;
  /** Measured turn duration (0057): history renders "Worked for 36s". */
  durationMs?: number | null;
}

export interface AgentStreamDelta {
  type:
    | 'text-delta'
    | 'done'
    | 'error'
    | 'notice'
    | 'status'
    | 'tool-call'
    | 'tool-complete'
    | 'chart-data'
    | 'usage'
    | 'thinking-delta'
    | 'thinking-done'
    // Late model-generated summary for an already-completed thinking step
    // (gateway summarizer resolves concurrently with tool execution).
    // Carries `step` + `summary`; never touches status/text.
    | 'thinking-summary'
    // Session workspace (P1): backend-pushed item arrivals. Handled by the
    // workspace subscription; unknown to older surfaces (default-ignored).
    | 'workspace_item_added';
  text?: string;
  error?: string;
  retryable?: boolean;
  // Present on 'error' (e.g. 'access_denied') and 'notice' (e.g.
  // 'no_data_source') deltas so the UI can react to specific, known
  // conditions instead of matching on message text.
  code?: string;
  status?: string;
  tool?: string;
  args?: Record<string, unknown>;
  summary?: string | null;
  result?: unknown;
  step?: number;
  chartSpec?: AgentChartSpec;
  usage?: AgentSessionUsage;
  /** Stable server-side tool call id (matches persisted tool_calls_json).
   * When present the console adopts it as the call id so live tiles,
   * history reloads and workspace refs address the same call. */
  toolCallId?: string;
  /** workspace_item_added payload (itemType/refId/title/...). */
  itemType?: string;
  refId?: string;
  itemId?: string;
  title?: string;
  chartCount?: number;
  dashboardId?: string | null;
}

export interface AgentToolCallRecord extends AgentToolCall {
  sessionId: string;
  inputParams?: Record<string, unknown>;
  outputSummary?: string | null;
}

export interface QueryEditorContext {
  sqlText: string;
  databaseName?: string | null;
  params?: Record<string, unknown> | null;
}

export interface AgentSessionUsage {
  invocationCount: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number | null;
}

export interface AgentThreadShareRecord {
  id: string;
  threadId: string;
  orgId: string;
  createdBy: string;
  token: string;
  expiresAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  sharedByName: string;
}

export interface SharedAgentSessionData {
  threadId: string;
  title: string;
  sharedByName: string;
  sharedAt: string;
  messages: Array<{ id: string; role: 'user' | 'assistant'; content: string; createdAt: string }>;
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  headers.set('Content-Type', 'application/json');

  const response = await gatewayFetch(`/api${path}`, {
    cache: 'no-store',
    ...init,
    headers
  });

  const rawBody = await response.text().catch(() => '');
  const payload = rawBody
    ? (() => {
        try {
          return JSON.parse(rawBody);
        } catch {
          return null;
        }
      })()
    : null;

  if (!response.ok) {
    const message =
      payload &&
      typeof payload === 'object' &&
      'error' in payload &&
      payload.error &&
      typeof payload.error === 'object' &&
      'message' in payload.error
        ? String(
            (payload.error as { message?: unknown }).message ??
              `Request failed with status ${response.status}`
          )
        : rawBody.trim() || `Request failed with status ${response.status}`;
    throw new Error(message);
  }

  if (payload && typeof payload === 'object' && 'success' in payload && payload.success === false) {
    const message =
      'error' in payload &&
      payload.error &&
      typeof payload.error === 'object' &&
      'message' in payload.error
        ? String((payload.error as { message?: unknown }).message ?? 'Request failed')
        : 'Request failed';
    throw new Error(message);
  }

  return payload as T;
}

export async function getAgentStatus(): Promise<AgentStatus> {
  const payload = await requestJson<{ success: true; data: AgentStatus }>('/ai-chat/status');
  return payload.data;
}

export async function getAgentModels(): Promise<AgentModel[]> {
  const payload = await requestJson<{ success: true; data: AgentModel[] }>('/ai-chat/models');
  return payload.data;
}

export async function listAgentThreads(connectionId?: string | null): Promise<AgentThreadRecord[]> {
  const params = connectionId ? `?connectionId=${encodeURIComponent(connectionId)}` : '';
  const path = `/ai-chat/threads${params}`;
  const payload = await requestJson<{ success: true; data: AgentThreadRecord[] }>(path);
  return payload.data;
}

export interface AgentThreadPage {
  threads: AgentThreadRecord[];
  /** Opaque keyset cursor; null when there are no more pages. */
  nextCursor: string | null;
}

export interface AgentThreadPageOptions {
  limit?: number;
  cursor?: string;
  /** Server-side title substring filter (case-insensitive). */
  q?: string;
  connectionId?: string | null;
}

/**
 * One keyset page of the thread list. The legacy full-list `listAgentThreads`
 * stays for the runtime adapter and compact consumers (header popover,
 * title lookups); the rendered sidebar uses this so long lists load on
 * demand behind "Load more" instead of rendering everything up front.
 */
export async function listAgentThreadPage(
  options: AgentThreadPageOptions = {}
): Promise<AgentThreadPage> {
  const params = new URLSearchParams();
  if (options.limit !== undefined) params.set('limit', String(options.limit));
  if (options.cursor !== undefined) params.set('cursor', options.cursor);
  if (options.q !== undefined && options.q.trim()) params.set('q', options.q.trim());
  if (options.connectionId) params.set('connectionId', options.connectionId);
  // `limit` always set here so the gateway returns the paged shape;
  // default the page size when the caller only passes cursor/q.
  if (!params.has('limit')) params.set('limit', '50');
  const path = `/ai-chat/threads?${params.toString()}`;
  const payload = await requestJson<{ success: true; data: AgentThreadPage }>(path);
  return payload.data;
}

export async function createAgentThread(
  title?: string,
  connectionId?: string | null
): Promise<AgentThreadRecord> {
  const payload = await requestJson<{ success: true; data: AgentThreadRecord }>(
    '/ai-chat/threads',
    {
      method: 'POST',
      body: JSON.stringify({ title, connectionId })
    }
  );
  return payload.data;
}

export async function getAgentThread(
  threadId: string
): Promise<AgentThreadRecord & { messages: AgentMessageRecord[] }> {
  const payload = await requestJson<{
    success: true;
    data: AgentThreadRecord & { messages: AgentMessageRecord[] };
  }>(`/ai-chat/threads/${threadId}`);
  return payload.data;
}

export async function updateAgentThreadTitle(threadId: string, title: string): Promise<void> {
  await requestJson(`/ai-chat/threads/${threadId}`, {
    method: 'PATCH',
    body: JSON.stringify({ title })
  });
}

/** Pin/unpin a thread. Pinning preserves updated_at server-side. */
export async function updateAgentThreadPin(threadId: string, pinned: boolean): Promise<void> {
  await requestJson(`/ai-chat/threads/${threadId}`, {
    method: 'PATCH',
    body: JSON.stringify({ pinned })
  });
}

export async function deleteAgentThread(threadId: string): Promise<void> {
  await requestJson(`/ai-chat/threads/${threadId}`, {
    method: 'DELETE'
  });
}

/** Best-effort removal of an uploaded file (frees MinIO + row). */
export async function deleteAgentFile(fileId: string): Promise<void> {
  await requestJson(`/ai-chat/files/${encodeURIComponent(fileId)}`, { method: 'DELETE' });
}

export async function getAgentToolCalls(sessionId: string): Promise<AgentToolCallRecord[]> {
  const payload = await requestJson<{ success: true; data: AgentToolCallRecord[] }>(
    `/agent/sessions/${sessionId}/tool_calls`
  );
  return payload.data;
}

export async function getAgentSessionUsage(sessionId: string): Promise<AgentSessionUsage> {
  const payload = await requestJson<{ success: true; data: AgentSessionUsage }>(
    `/agent/sessions/${sessionId}/usage`
  );
  return payload.data;
}

export async function createAgentSessionShare(
  threadId: string,
  expiresDays?: number
): Promise<{ id: string; token: string; expiresAt: string; shareUrl: string }> {
  const payload = await requestJson<{
    success: true;
    data: { id: string; token: string; expiresAt: string; shareUrl: string };
  }>(`/agent/sessions/${encodeURIComponent(threadId)}/shares`, {
    method: 'POST',
    body: JSON.stringify({ expiresDays })
  });
  return payload.data;
}

export async function listAgentSessionShares(threadId: string): Promise<AgentThreadShareRecord[]> {
  const payload = await requestJson<{ success: true; data: AgentThreadShareRecord[] }>(
    `/agent/sessions/${encodeURIComponent(threadId)}/shares`,
    { method: 'GET' }
  );
  return payload.data;
}

export async function revokeAgentSessionShare(threadId: string, shareId: string): Promise<void> {
  await requestJson(
    `/agent/sessions/${encodeURIComponent(threadId)}/shares/${encodeURIComponent(shareId)}`,
    {
      method: 'DELETE'
    }
  );
}

/**
 * Fetch a shared conversation by its opaque token. Throws (with a clear
 * message) when the link is invalid, revoked, expired, or belongs to a
 * different org — the backend intentionally returns 404 in all those cases so
 * the token's existence is never leaked.
 */
export async function getSharedAgentSession(token: string): Promise<SharedAgentSessionData> {
  const payload = await requestJson<{ success: true; data: SharedAgentSessionData }>(
    `/agent/sessions/shared/${encodeURIComponent(token)}`,
    { method: 'GET' }
  );
  return payload.data;
}

export async function getQueryEditorContext(queryId: string): Promise<QueryEditorContext> {
  const payload = await requestJson<{ success: true; data: QueryEditorContext }>(
    `/queries/${queryId}/rerun_in_editor`,
    { method: 'POST', body: JSON.stringify({}) }
  );
  return payload.data;
}

export async function* streamAgentMessage(
  dashboardId: string | undefined,
  threadId: string,
  message: string,
  messages?: Array<{ role: string; content: string }>,
  modelId?: string,
  signal?: AbortSignal,
  keepMessageCount?: number,
  attachments?: Array<{ fileId: string; kind: string; sheet?: string }>,
  reasoningEffort?: string,
  mentions?: Array<{ type: string; id?: string; ref?: unknown }>
): AsyncGenerator<AgentStreamDelta> {
  const response = await gatewayFetch('/api/ai-chat/stream', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Requested-With': 'XMLHttpRequest'
    },
    body: JSON.stringify({
      threadId,
      message,
      messages,
      modelId,
      ...(dashboardId ? { dashboardId } : {}),
      ...(typeof keepMessageCount === 'number' ? { keepMessageCount } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      // UI locale for gateway-generated thinking summaries (same codes as
      // the console i18n: 'en' | 'zh').
      locale: getCurrentLanguageCode(),
      // Turn attachments (plan 008): verified by fileId against the
      // caller's own uploads, then inlined server-side (vision pixels for
      // images on vision-capable models, parsed text for documents).
      ...(attachments?.length ? { attachments } : {}),
      // P3 @ mentions: server validates + auto-pins (never silent on
      // permission failures). Absent on old clients — field is optional.
      ...(mentions?.length ? { mentions } : {})
    }),
    signal
  });

  if (!response.ok) {
    const rawBody = await response.text().catch(() => '');
    const payload = rawBody
      ? (() => {
          try {
            return JSON.parse(rawBody);
          } catch {
            return null;
          }
        })()
      : null;
    const messageText =
      payload &&
      typeof payload === 'object' &&
      'error' in payload &&
      payload.error &&
      typeof payload.error === 'object' &&
      'message' in payload.error
        ? String(
            (payload.error as { message?: unknown }).message ??
              `Chat request failed with status ${response.status}`
          )
        : rawBody.trim() || `Chat request failed with status ${response.status}`;
    throw new Error(messageText);
  }

  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error('No response body');
  }

  const decoder = new TextDecoder();
  let buffer = '';
  let receivedEndSignal = false;
  let lastEventType: string | undefined;
  let stallTimer: ReturnType<typeof setTimeout> | null = null;

  const stallMs = () => (lastEventType === 'tool-call' ? TOOL_STALL_TIMEOUT_MS : STALL_TIMEOUT_MS);

  // Reads the next body chunk, but aborts as interrupted if no data arrives
  // within the stall window. The pending read is cancelled so releasing the
  // lock later does not throw; the cancelled read's rejection is consumed by
  // the race.
  const waitForRead = (): Promise<ReadableStreamReadResult<Uint8Array>> => {
    const readPromise = reader.read();
    const timeoutPromise = new Promise<ReadableStreamReadResult<Uint8Array>>((_, reject) => {
      stallTimer = setTimeout(() => {
        void reader.cancel().catch(() => {});
        reject(new AgentStreamInterruptedError());
      }, stallMs());
    });
    return Promise.race([readPromise, timeoutPromise]).finally(() => {
      if (stallTimer) {
        clearTimeout(stallTimer);
        stallTimer = null;
      }
    });
  };

  try {
    while (true) {
      const { done, value } = await waitForRead();
      if (done) {
        // Stream closed without the backend's explicit done/error event: the
        // response was cut short (e.g. worker terminated). Treat as interrupted
        // instead of a clean completion.
        if (!receivedEndSignal) throw new AgentStreamInterruptedError();
        break;
      }

      buffer += decoder.decode(value, { stream: true });
      const chunks = buffer.split('\n\n');
      buffer = chunks.pop() ?? '';

      for (const chunk of chunks) {
        const dataLines = chunk
          .split('\n')
          .filter((line) => line.startsWith('data: '))
          .map((line) => line.slice(6));

        if (dataLines.length === 0) continue;

        try {
          const parsed = JSON.parse(dataLines.join('')) as AgentStreamDelta;
          lastEventType = parsed.type;
          yield parsed;
          if (parsed.type === 'done' || parsed.type === 'error') {
            receivedEndSignal = true;
            return;
          }
        } catch {
          // Ignore malformed SSE events.
        }
      }
    }
  } catch (error) {
    if (error instanceof AgentStreamInterruptedError) throw error;
    if (isAbortError(error)) throw error;
    // A dropped connection surfaces as a network error from read(): treat it as
    // an interruption rather than a normal error so the UI can offer a retry.
    throw new AgentStreamInterruptedError();
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore release failures when a read was already cancelled.
    }
  }
}

export interface AgentFileUpload {
  id: string;
  name: string;
  mime: string;
  sizeBytes: number;
  kind: string;
  expiresAt: string;
  /** P2: document page count (pdf inline at upload, null when unknown). */
  pages?: number | null;
  sheets?: Array<{
    name: string;
    columns: string[];
    rowCount: number;
    previewRows: unknown[][];
    derivedKey: string | null;
  }>;
  sheetsTruncated?: boolean;
  expired?: boolean;
}

/**
 * Auth headers for the XHR upload path. Replicates `gatewayFetch`
 * (`src/lib/gateway-client.ts`): Bearer token only when a gateway base URL
 * is configured (relative `/api` calls carry no Authorization there
 * either), `X-Org-Id` whenever an org is active. Reads the same live
 * sources the session bridge wires in (oidc user manager + active-org
 * store) so org switches apply without remounting.
 */
/** Shared gateway auth headers (exported for the Knowledge multi-upload XHR). */
export async function gatewayAuthHeaders(): Promise<Headers> {
  const headers = new Headers();
  // Same-origin builds have no gateway base URL, but still need the token.
  try {
    const user = await getUserManager().getUser();
    const token = user && !user.expired ? user.access_token : null;
    if (token) headers.set('Authorization', `Bearer ${token}`);
  } catch {
    // Fall through without auth — the gateway returns 401 either way.
  }
  try {
    const orgId = useActiveOrgStore.getState().activeOrgId;
    if (orgId) headers.set('X-Org-Id', orgId);
  } catch {
    // Store unavailable (e.g. unmounted) — omit the header.
  }
  return headers;
}

function parseAgentFileEnvelope(rawBody: string, status: number): AgentFileUpload {
  const payload = rawBody
    ? (() => {
        try {
          return JSON.parse(rawBody);
        } catch {
          return null;
        }
      })()
    : null;
  const data =
    payload && typeof payload === 'object' && 'data' in payload
      ? (payload as { data?: unknown }).data
      : null;
  if (data && typeof data === 'object' && 'id' in data) return data as AgentFileUpload;
  const message =
    payload &&
    typeof payload === 'object' &&
    'error' in payload &&
    payload.error &&
    typeof payload.error === 'object' &&
    'message' in payload.error
      ? String((payload.error as { message?: unknown }).message ?? `Upload failed (${status})`)
      : rawBody.trim() || `Upload failed (${status})`;
  throw new Error(message);
}

/**
 * Upload one composer file. XHR (not fetch) so the strip can show per-file
 * progress. Posts `FormData{file}` to `/api/ai-chat/files` (plan 006).
 * Composer uploads are ephemeral (this-conversation only, hidden from
 * Knowledge until saved there).
 */
export async function uploadAgentFile(
  file: File,
  onProgress?: (percent: number) => void,
  opts?: { signal?: AbortSignal }
): Promise<AgentFileUpload> {
  const headers = await gatewayAuthHeaders();
  const url = gatewayApiUrl('/api/ai-chat/files');
  const form = new FormData();
  form.append('file', file, file.name);
  form.append('ephemeral', '1');

  return new Promise<AgentFileUpload>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url);
    headers.forEach((value, key) => xhr.setRequestHeader(key, value));
    xhr.setRequestHeader('X-Requested-With', 'XMLHttpRequest');

    const signal = opts?.signal;
    const onAbort = () => xhr.abort();
    if (signal) {
      if (signal.aborted) {
        reject(new DOMException('Upload aborted.', 'AbortError'));
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) {
        onProgress?.(Math.round((event.loaded / event.total) * 100));
      } else {
        onProgress?.(0);
      }
    };
    xhr.onload = () => {
      signal?.removeEventListener('abort', onAbort);
      try {
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(parseAgentFileEnvelope(xhr.responseText, xhr.status));
        } else {
          reject(parseAgentFileEnvelope(xhr.responseText, xhr.status));
        }
      } catch (error) {
        reject(error instanceof Error ? error : new Error('Upload failed.'));
      }
    };
    xhr.onerror = () => {
      signal?.removeEventListener('abort', onAbort);
      reject(new Error('Upload failed.'));
    };
    xhr.onabort = () => {
      signal?.removeEventListener('abort', onAbort);
      reject(new DOMException('Upload aborted.', 'AbortError'));
    };
    xhr.send(form);
  });
}

/** Dictation result: posts `FormData{audio}` to `/api/ai-chat/transcribe`
 * (plan 006) and returns the transcript text. */
export async function transcribeAgentAudio(blob: Blob): Promise<{ text: string }> {
  const form = new FormData();
  form.append('audio', blob, blob instanceof File ? blob.name : 'recording.webm');

  const response = await gatewayFetch('/api/ai-chat/transcribe', {
    method: 'POST',
    body: form
  });
  const rawBody = await response.text().catch(() => '');
  const payload = rawBody
    ? (() => {
        try {
          return JSON.parse(rawBody);
        } catch {
          return null;
        }
      })()
    : null;

  if (!response.ok) {
    const message =
      payload &&
      typeof payload === 'object' &&
      'error' in payload &&
      payload.error &&
      typeof payload.error === 'object' &&
      'message' in payload.error
        ? String(
            (payload.error as { message?: unknown }).message ??
              `Transcription failed (${response.status})`
          )
        : rawBody.trim() || `Transcription failed (${response.status})`;
    throw new Error(message);
  }

  const text =
    payload && typeof payload === 'object' && 'data' in payload
      ? (payload as { data?: { text?: unknown } }).data?.text
      : null;
  if (typeof text !== 'string') throw new Error('Transcription failed.');
  return { text };
}
