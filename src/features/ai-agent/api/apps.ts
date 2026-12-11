import type { AppKind, AppSpec } from '../app/spec';
import { gatewayFetch } from '@/lib/gateway-client';

type ApiResponse<T> = { success: true; data: T } | { success: false; error?: { message?: string } };

async function request<T>(
  input: RequestInfo | URL,
  init?: RequestInit,
  fallbackMessage = 'App request failed.'
): Promise<T> {
  const response = await gatewayFetch(String(input), {
    ...init,
    headers: { 'Content-Type': 'application/json', ...init?.headers }
  });
  const payload = (await response.json()) as ApiResponse<T>;
  if (!response.ok || !payload.success) {
    throw new Error(!payload.success ? payload.error?.message || fallbackMessage : fallbackMessage);
  }
  return payload.data;
}

export type AppScope = 'personal' | 'org' | 'platform';

export interface AppSummary {
  id: string;
  title: string;
  kind: AppKind;
  status: string;
  threadId: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  publishedVersionId: string | null;
  scope: AppScope | null;
}

export interface AppDetail extends AppSummary {
  versionNo: number;
  spec: AppSpec;
}

export interface AppVersion {
  id: string;
  versionNo: number;
  state: string;
  createdBy: string;
  createdAt: string;
  note: string | null;
  isCurrent: boolean;
  spec: AppSpec;
}

export function listApps(options?: { limit?: number }): Promise<AppSummary[]> {
  const params = new URLSearchParams();
  if (options?.limit !== undefined) params.set('limit', String(options.limit));
  const qs = params.toString();
  return request<AppSummary[]>(`/api/apps${qs ? `?${qs}` : ''}`);
}

export function getApp(id: string): Promise<AppDetail> {
  return request<AppDetail>(`/api/apps/${encodeURIComponent(id)}`);
}

export function createApp(input: {
  title: string;
  kind: AppKind;
  spec: unknown;
  threadId?: string;
  scope?: AppScope;
}): Promise<{ id: string; versionNo: number; spec: AppSpec }> {
  return request(`/api/apps`, {
    method: 'POST',
    body: JSON.stringify(input)
  });
}

/** Save a new draft revision (optimistic concurrency via baseVersionNo). */
export function saveAppDraft(
  id: string,
  input: { spec: unknown; baseVersionNo: number; note?: string }
): Promise<{ versionNo: number; spec: AppSpec }> {
  return request(`/api/apps/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(input)
  });
}

export function deleteApp(id: string): Promise<{ id: string }> {
  return request(`/api/apps/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export function listAppVersions(id: string): Promise<AppVersion[]> {
  return request<AppVersion[]>(`/api/apps/${encodeURIComponent(id)}/versions`);
}

export function publishApp(
  id: string,
  note?: string
): Promise<{ versionNo: number; updatedAt: string }> {
  return request(`/api/apps/${encodeURIComponent(id)}/publish`, {
    method: 'POST',
    body: JSON.stringify(note ? { note } : {})
  });
}

export function rollbackApp(
  id: string,
  versionNo: number,
  note?: string
): Promise<{ versionNo: number; spec: AppSpec; updatedAt: string }> {
  return request(`/api/apps/${encodeURIComponent(id)}/rollback`, {
    method: 'POST',
    body: JSON.stringify({ versionNo, ...(note ? { note } : {}) })
  });
}
