'use client';

// Session workspace client: live thread items (uploaded files, agent
// dashboards/charts) backed by GET /api/agent/threads/:id/workspace.
// Uploaded files keep flowing through the chat composer; this module only
// reads and curates them per thread.

import { queryOptions } from '@tanstack/react-query';

import { gatewayFetch } from '@/lib/gateway-client';

export type WorkspaceItemKind =
  | 'upload'
  | 'knowledge_doc'
  | 'db_table'
  | 'dashboard'
  | 'chart'
  | 'export'
  | 'app';

interface WorkspaceItemBase {
  id: string;
  itemType: WorkspaceItemKind;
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
  digestJson: string | null;
  digestStatus: string | null;
  /** P3 OCR lifecycle (none|queued|running|ready|failed). */
  ocrStatus: string;
}

export interface WorkspaceKnowledgeDocItem extends WorkspaceItemBase {
  itemType: 'knowledge_doc';
  name: string;
  mime: string;
  pages: number | null;
  summary: string | null;
  available: boolean;
}

export interface WorkspaceDbTableItem extends WorkspaceItemBase {
  itemType: 'db_table';
  connectionId: string;
  connectionName: string | null;
  database: string;
  schema: string | null;
  table: string;
  columns: Array<{ name: string; type: string }>;
  available: boolean;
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

export interface WorkspaceAppItem extends WorkspaceItemBase {
  itemType: 'app';
  title: string;
  kind: 'chart' | 'dashboard' | 'custom';
  appId: string;
  versionNo: number;
}

export type WorkspaceItem =
  | WorkspaceUploadItem
  | WorkspaceKnowledgeDocItem
  | WorkspaceDbTableItem
  | WorkspaceDashboardItem
  | WorkspaceChartItem
  | WorkspaceAppItem;

export type PinTarget =
  | { itemType: 'upload'; fileId: string }
  | { itemType: 'knowledge_doc'; fileId: string }
  | {
      itemType: 'db_table';
      ref: { dataConnectionId: string; database: string; schema?: string; table: string };
    };

export type OutgoingMention =
  | { type: 'upload'; id: string }
  | { type: 'knowledge_doc'; id: string }
  | {
      type: 'db_table';
      ref: { dataConnectionId: string; database: string; schema?: string; table: string };
    };

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body !== undefined) headers.set('Content-Type', 'application/json');
  const response = await gatewayFetch(path, { cache: 'no-store', ...init, headers });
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
      payload && typeof payload === 'object' && payload !== null && 'error' in payload
        ? String(
            (payload.error as { message?: unknown } | undefined)?.message ??
              `Request failed with status ${response.status}`
          )
        : rawBody.trim() || `Request failed with status ${response.status}`;
    throw new Error(message);
  }
  return (payload as { success: true; data: T }).data;
}

function workspacePath(workspaceId: string, threadId: string, suffix = ''): string {
  const base = `/api/agent/threads/${encodeURIComponent(threadId)}/workspace${suffix}`;
  return `${base}${suffix.includes('?') ? '&' : '?'}workspaceId=${encodeURIComponent(workspaceId)}`;
}

export async function getThreadWorkspace(
  workspaceId: string,
  threadId: string
): Promise<WorkspaceItem[]> {
  const { items } = await requestJson<{ items: WorkspaceItem[] }>(
    workspacePath(workspaceId, threadId)
  );
  return items;
}

export async function setWorkspaceItemInContext(
  workspaceId: string,
  threadId: string,
  itemId: string,
  inContext: boolean
): Promise<WorkspaceItem[]> {
  const { items } = await requestJson<{ items: WorkspaceItem[] }>(
    workspacePath(workspaceId, threadId, `/items/${encodeURIComponent(itemId)}`),
    {
      method: 'PATCH',
      body: JSON.stringify({ inContext })
    }
  );
  return items;
}

export async function removeWorkspaceItem(
  workspaceId: string,
  threadId: string,
  itemId: string
): Promise<void> {
  await requestJson<unknown>(
    workspacePath(workspaceId, threadId, `/items/${encodeURIComponent(itemId)}`),
    {
      method: 'DELETE'
    }
  );
}

export async function attachWorkspaceFile(
  workspaceId: string,
  threadId: string,
  fileId: string
): Promise<{ itemId: string; items: WorkspaceItem[] }> {
  return requestJson<{ itemId: string; items: WorkspaceItem[] }>(
    workspacePath(workspaceId, threadId, '/items'),
    {
      method: 'POST',
      body: JSON.stringify({ fileId })
    }
  );
}

/** P3: pin a knowledge doc, db table, or recent upload to the thread. */
export async function pinWorkspaceItem(
  workspaceId: string,
  threadId: string,
  target: PinTarget
): Promise<{ itemId: string; items: WorkspaceItem[] }> {
  const body =
    target.itemType === 'db_table'
      ? { itemType: 'db_table', ref: target.ref }
      : { itemType: target.itemType, ref: target.fileId };
  return requestJson<{ itemId: string; items: WorkspaceItem[] }>(
    workspacePath(workspaceId, threadId, '/items'),
    { method: 'POST', body: JSON.stringify(body) }
  );
}

export interface RecentUploadFile {
  fileId: string;
  name: string;
  mime: string;
  kind: string;
  sizeBytes: number;
  expiresAt: string;
}

/** P3: the caller's live ephemeral uploads not yet in this thread. */
export async function getRecentUploads(threadId: string, limit = 20): Promise<RecentUploadFile[]> {
  const { files } = await requestJson<{ files: RecentUploadFile[] }>(
    `/api/ai-chat/files/recent?threadId=${encodeURIComponent(threadId)}&limit=${limit}`
  );
  return files;
}

/** P3: manual expiry slide; atCap means the 90-day bound is reached. */
export async function extendWorkspaceItem(
  workspaceId: string,
  threadId: string,
  itemId: string
): Promise<{ extended: boolean; expiresAt: string; atCap: boolean; items: WorkspaceItem[] }> {
  return requestJson<{
    extended: boolean;
    expiresAt: string;
    atCap: boolean;
    items: WorkspaceItem[];
  }>(workspacePath(workspaceId, threadId, `/items/${encodeURIComponent(itemId)}/extend`), {
    method: 'POST'
  });
}

/** F4: manual digest retry — resets the backoff streak and rebuilds now. */
export async function retryWorkspaceDigest(
  workspaceId: string,
  threadId: string,
  itemId: string
): Promise<{ itemId: string; refId: string; items: WorkspaceItem[] }> {
  return requestJson<{ itemId: string; refId: string; items: WorkspaceItem[] }>(
    workspacePath(workspaceId, threadId, `/items/${encodeURIComponent(itemId)}/retry-digest`),
    { method: 'POST' }
  );
}

/** P3: trigger session OCR for a scanned file. */
export async function triggerFileOcr(
  fileId: string
): Promise<{ mode: string; ocrStatus: string; alreadyRunning?: boolean }> {
  return requestJson<{ mode: string; ocrStatus: string; alreadyRunning?: boolean }>(
    `/api/ai-chat/files/${encodeURIComponent(fileId)}/ocr`,
    { method: 'POST' }
  );
}

export interface WorkspaceFilePreview {
  fileId: string;
  name: string;
  mime: string;
  kind: string;
  sizeBytes: number;
  url?: string;
  sheet?: string | null;
  columns?: string[];
  rows?: unknown[][];
  totalRows?: number;
  truncated?: boolean;
  limit?: number;
  offset?: number;
  note?: string;
  text?: string | null;
  totalChars?: number;
  previewUrl?: string | null;
  status?: string;
}

export async function getWorkspaceFilePreview(
  fileId: string,
  opts?: { sheet?: string; limit?: number; offset?: number }
): Promise<WorkspaceFilePreview> {
  const params = new URLSearchParams();
  if (opts?.sheet) params.set('sheet', opts.sheet);
  if (opts?.limit !== undefined) params.set('limit', String(opts.limit));
  if (opts?.offset !== undefined) params.set('offset', String(opts.offset));
  const query = params.toString();
  return requestJson<WorkspaceFilePreview>(
    `/api/ai-chat/files/${encodeURIComponent(fileId)}/preview${query ? `?${query}` : ''}`
  );
}

export const workspaceKeys = {
  all: ['ai-agent', 'workspace'] as const,
  thread: (workspaceId: string, threadId: string) =>
    [...workspaceKeys.all, workspaceId, threadId] as const
};

export const threadWorkspaceQueryOptions = (workspaceId: string, threadId: string | null) => {
  const key = threadId
    ? workspaceKeys.thread(workspaceId, threadId)
    : [...workspaceKeys.all, workspaceId, 'none'];
  return queryOptions({
    queryKey: key,
    queryFn: () =>
      threadId ? getThreadWorkspace(workspaceId, threadId) : Promise.resolve([] as WorkspaceItem[]),
    staleTime: 15 * 1000
  });
};
