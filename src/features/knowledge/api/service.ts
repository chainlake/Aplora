import { gatewayFetch, gatewayApiUrl } from '@/lib/gateway-client';
import { request } from '@/features/dashboards/api/service';
import { gatewayAuthHeaders } from '@/features/ai-agent/utils/api';

import type {
  BatchResultItem,
  DedupCheck,
  KnowledgeBindingInfo,
  KnowledgeContent,
  KnowledgeDetail,
  KnowledgeFile,
  KnowledgeListParams,
  KnowledgeListSummary,
  KnowledgeUploadResult,
  KnowledgeUsage,
  PatchKnowledgeInput,
  WebSourceList
} from './types';

export interface KnowledgeList {
  files: KnowledgeFile[];
  summary: KnowledgeListSummary;
  total: number;
}

function toQuery(params: KnowledgeListParams): string {
  const search = new URLSearchParams();
  if (params.kind) search.set('kind', params.kind);
  if (params.status) search.set('status', params.status);
  if (params.q) search.set('q', params.q);
  if (params.sort) search.set('sort', params.sort);
  if (params.order) search.set('order', params.order);
  if (params.limit !== undefined) search.set('limit', String(params.limit));
  if (params.offset !== undefined) search.set('offset', String(params.offset));
  if (params.folderId !== undefined) search.set('folderId', params.folderId);
  if (params.bound !== undefined) search.set('bound', params.bound ? 'true' : 'false');
  const query = search.toString();
  return query ? `?${query}` : '';
}

export function listKnowledgeFiles(params: KnowledgeListParams = {}): Promise<KnowledgeList> {
  return request<KnowledgeList>(`/api/knowledge/files${toQuery(params)}`);
}

/**
 * Web-ingested sources for attribution badges (`GET /api/web/sources`).
 * Joined client-side by `fileId` — the Knowledge list/detail payloads do
 * not carry `origin_url`, and this plan intentionally adds no Gateway shape.
 */
export function listWebSources(): Promise<WebSourceList> {
  return request<WebSourceList>('/api/web/sources?limit=100');
}

export function getKnowledgeFile(fileId: string): Promise<KnowledgeDetail> {
  return request<KnowledgeDetail>(`/api/knowledge/files/${encodeURIComponent(fileId)}`);
}

export function getKnowledgeFileByTable(table: string): Promise<{ fileId: string }> {
  return request<{ fileId: string }>(`/api/knowledge/files/by-table/${encodeURIComponent(table)}`);
}

export function getKnowledgeFileContent(fileId: string): Promise<KnowledgeContent> {
  return request<KnowledgeContent>(`/api/knowledge/files/${encodeURIComponent(fileId)}/content`);
}

export function getKnowledgeFileUsages(fileId: string): Promise<{ usages: KnowledgeUsage[] }> {
  return request<{ usages: KnowledgeUsage[] }>(
    `/api/knowledge/files/${encodeURIComponent(fileId)}/usages`
  );
}

export function reindexKnowledgeFile(fileId: string): Promise<unknown> {
  return request<unknown>(`/api/knowledge/files/${encodeURIComponent(fileId)}/reindex`, {
    method: 'POST'
  });
}

export function deleteKnowledgeFile(fileId: string): Promise<void> {
  return request<void>(`/api/knowledge/files/${encodeURIComponent(fileId)}`, {
    method: 'DELETE'
  });
}

export function batchKnowledgeFiles(
  action: 'delete' | 'reindex',
  ids: string[]
): Promise<{ action: string; results: BatchResultItem[] }> {
  return request<{ action: string; results: BatchResultItem[] }>('/api/knowledge/files/batch', {
    method: 'POST',
    body: JSON.stringify({ action, ids })
  });
}

export function saveKnowledgeFile(
  fileId: string
): Promise<{ fileId: string; isEphemeral: boolean; indexStatus: 'ready' | 'indexing' | 'none' }> {
  return request<{
    fileId: string;
    isEphemeral: boolean;
    indexStatus: 'ready' | 'indexing' | 'none';
  }>(`/api/knowledge/files/${encodeURIComponent(fileId)}/save`, { method: 'POST' });
}

export function checkKnowledgeUpload(
  name: string,
  sizeBytes: number,
  sha256: string
): Promise<DedupCheck> {
  return request<DedupCheck>('/api/knowledge/files/check', {
    method: 'POST',
    body: JSON.stringify({ name, sizeBytes, sha256 })
  });
}

export function patchKnowledgeFile(
  fileId: string,
  input: PatchKnowledgeInput
): Promise<KnowledgeFile> {
  return request<KnowledgeFile>(`/api/knowledge/files/${encodeURIComponent(fileId)}`, {
    method: 'PATCH',
    body: JSON.stringify(input)
  });
}

/** GET /api/knowledge/files/:id/binding — binding + live processing status. */
export function getKnowledgeBinding(fileId: string): Promise<KnowledgeBindingInfo> {
  return request<{
    fileId: string;
    bound: boolean;
    binding: KnowledgeBindingInfo['binding'];
    indexable: boolean;
    processing: KnowledgeBindingInfo['processing'];
  }>(`/api/knowledge/files/${encodeURIComponent(fileId)}/binding`);
}

/** POST /api/knowledge/files/:id/bind — knowledge-enable a document/image. */
export function bindKnowledgeFile(
  fileId: string
): Promise<{ fileId: string; bound: boolean; indexStatus: string }> {
  return request<{ fileId: string; bound: boolean; indexStatus: string }>(
    `/api/knowledge/files/${encodeURIComponent(fileId)}/bind`,
    { method: 'POST' }
  );
}

/** POST /api/knowledge/files/:id/unbind — detach from Knowledge, keep file. */
export function unbindKnowledgeFile(fileId: string): Promise<{ fileId: string; bound: boolean }> {
  return request<{ fileId: string; bound: boolean }>(
    `/api/knowledge/files/${encodeURIComponent(fileId)}/unbind`,
    { method: 'POST' }
  );
}

export async function getKnowledgePreviewBlob(fileId: string): Promise<Blob> {
  const response = await gatewayFetch(`/api/knowledge/files/${encodeURIComponent(fileId)}/preview`);
  if (!response.ok) {
    throw new Error(`Preview unavailable (HTTP ${response.status}).`);
  }
  return response.blob();
}

/** Download URL for the original file bytes (drawer Download action). */
export function knowledgeDownloadUrl(fileId: string): string {
  return gatewayApiUrl(`/api/ai-chat/files/${encodeURIComponent(fileId)}/content`);
}

function parseUploadEnvelope(rawBody: string, status: number): { files: KnowledgeUploadResult[] } {
  const payload = rawBody
    ? (() => {
        try {
          return JSON.parse(rawBody) as {
            data?: { files?: KnowledgeUploadResult[] };
            error?: { message?: unknown };
          };
        } catch {
          return null;
        }
      })()
    : null;
  const files = payload?.data?.files;
  if (Array.isArray(files)) return { files };
  const message =
    typeof payload?.error?.message === 'string' && payload.error.message
      ? payload.error.message
      : rawBody.trim() || `Upload failed (${status})`;
  throw new Error(message);
}

/**
 * Upload files to Knowledge (multipart `files[]`, non-ephemeral, auto-index).
 * One XHR per file so the queue panel can track per-file progress.
 *
 * Idle watchdog: XHR has no built-in timeout that respects slow-but-moving
 * uploads, so a manual one watches for *stalls* — if neither progress
 * events nor the final response arrive for IDLE_TIMEOUT, the request is
 * presumed wedged server-side (e.g. a hung parse blocking the response)
 * and fails visibly instead of sitting at 100% forever. Slow uploads are
 * unaffected: every progress event resets the clock.
 */
const UPLOAD_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

export function uploadKnowledgeFile(
  file: File,
  onProgress?: (percent: number) => void,
  opts?: { signal?: AbortSignal; replaceFileId?: string; forceNew?: boolean; autoIndex?: boolean }
): Promise<KnowledgeUploadResult[]> {
  return (async () => {
    const headers = await gatewayAuthHeaders();
    const url = gatewayApiUrl('/api/knowledge/files');
    const form = new FormData();
    form.append('files', file, file.name);
    if (opts?.replaceFileId) form.append('replaceFileId', opts.replaceFileId);
    if (opts?.forceNew) form.append('forceNew', '1');
    // Volume uploads pass autoIndex: false — stored unbound, no indexing
    // until the user binds explicitly. Default preserves auto-indexing.
    if (opts?.autoIndex === false) form.append('autoIndex', '0');
    return new Promise<KnowledgeUploadResult[]>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', url);
      headers.forEach((value, key) => xhr.setRequestHeader(key, value));
      xhr.setRequestHeader('X-Requested-With', 'XMLHttpRequest');

      // Idle watchdog (see above): any progress or terminal event resets
      // the clock; only a true stall trips it.
      let lastActivity = Date.now();
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      const clearIdleTimer = () => {
        if (idleTimer !== undefined) {
          clearTimeout(idleTimer);
          idleTimer = undefined;
        }
      };
      const armIdleTimer = () => {
        clearIdleTimer();
        idleTimer = setTimeout(() => {
          if (Date.now() - lastActivity >= UPLOAD_IDLE_TIMEOUT_MS) {
            timedOut = true;
            xhr.abort();
          } else {
            armIdleTimer();
          }
        }, UPLOAD_IDLE_TIMEOUT_MS);
      };

      const signal = opts?.signal;
      const onAbort = () => xhr.abort();
      if (signal) {
        if (signal.aborted) {
          reject(new DOMException('Upload aborted.', 'AbortError'));
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      armIdleTimer();

      xhr.upload.onprogress = (event) => {
        lastActivity = Date.now();
        if (event.lengthComputable) {
          onProgress?.(Math.round((event.loaded / event.total) * 100));
        } else {
          onProgress?.(0);
        }
      };
      xhr.onload = () => {
        clearIdleTimer();
        signal?.removeEventListener('abort', onAbort);
        try {
          if (xhr.status >= 200 && xhr.status < 300) {
            resolve(parseUploadEnvelope(xhr.responseText, xhr.status).files);
          } else {
            reject(new Error(parseUploadFailure(xhr.responseText, xhr.status)));
          }
        } catch (error) {
          reject(error instanceof Error ? error : new Error('Upload failed.'));
        }
      };
      xhr.onerror = () => {
        clearIdleTimer();
        signal?.removeEventListener('abort', onAbort);
        reject(new Error('Upload failed.'));
      };
      xhr.onabort = () => {
        clearIdleTimer();
        signal?.removeEventListener('abort', onAbort);
        reject(
          timedOut
            ? new Error('Upload timed out waiting for the server response.')
            : new DOMException('Upload aborted.', 'AbortError')
        );
      };
      xhr.send(form);
    });
  })();
}

function parseUploadFailure(rawBody: string, status: number): string {
  try {
    const payload = JSON.parse(rawBody) as { error?: { message?: unknown } };
    if (typeof payload?.error?.message === 'string' && payload.error.message)
      return payload.error.message;
  } catch {
    // Fall through.
  }
  return rawBody.trim() || `Upload failed (${status})`;
}
