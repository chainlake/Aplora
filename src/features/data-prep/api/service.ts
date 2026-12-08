import { gatewayFetch } from '@/lib/gateway-client';

import {
  datasetPath,
  datasetVersionPath,
  datasetsPath,
  newIdempotencyKey,
  previewBody,
  previewPath,
  profileBody,
  profilePath,
  publishBody,
  publishPath,
  purgeConfirmBody,
  purgeRequestBody,
  purgeRequestPath
} from './paths';
import type {
  DataPrepSourceRef,
  DatasetDetail,
  DatasetSummary,
  DatasetVersionSummary,
  PreviewResult,
  ProfileResult,
  PublishInput,
  PublishResult,
  PurgeRequestResult
} from './types';

type ApiResponse<T> = { success: true; data: T } | { success: false; error?: { message?: string } };

/**
 * Shared Gateway request helper for the data-prep endpoints. Mirrors the
 * `request` helpers in the models/dashboards services so the envelope/error
 * handling stays in one shape across the console. Never sends or caches
 * storage keys — sources are structured references only.
 */
export async function request<T>(
  input: RequestInfo | URL,
  init?: RequestInit,
  fallbackMessage = 'Data preparation request failed.'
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

/** `GET /api/datasets` — every ready dataset visible in the workspace. */
export function listDatasets(): Promise<DatasetSummary[]> {
  return request<DatasetSummary[]>(datasetsPath());
}

/** `GET /api/datasets/:id` — dataset metadata with ready versions (newest first). */
export function getDataset(id: string): Promise<DatasetDetail> {
  return request<DatasetDetail>(datasetPath(id));
}

/** `GET /api/datasets/:id/versions/:versionId` — one ready version. */
export function getDatasetVersion(datasetId: string, versionId: string): Promise<DatasetVersionSummary> {
  return request<DatasetVersionSummary>(datasetVersionPath(datasetId, versionId));
}

/** `POST /api/datasets/profile` — inspect sources; saves nothing. */
export function profileSources(sources: DataPrepSourceRef[]): Promise<ProfileResult> {
  return request<ProfileResult>(profilePath(), { method: 'POST', body: profileBody(sources) });
}

/** `POST /api/datasets/preview` — dry-run transform; creates no dataset/version. */
export function previewTransform(sources: DataPrepSourceRef[], sql: string): Promise<PreviewResult> {
  return request<PreviewResult>(previewPath(), { method: 'POST', body: previewBody(sources, sql) });
}

/**
 * `POST /api/datasets` (or `/api/datasets/:id/versions` for a new version).
 * Each publish carries a fresh `Idempotency-Key` so a retried click replays
 * the existing run instead of minting a second version.
 */
export function publishDataset(input: PublishInput): Promise<PublishResult> {
  return request<PublishResult>(publishPath(input.datasetId), {
    method: 'POST',
    headers: { 'Idempotency-Key': newIdempotencyKey() },
    body: publishBody(input)
  });
}

/**
 * `POST /api/datasets/:id/purge-request` — stages a one-time, expiring
 * confirmation. Deletes nothing; the final DELETE consumes it once.
 */
export function requestPurge(datasetId: string, versionId?: string): Promise<PurgeRequestResult> {
  return request<PurgeRequestResult>(purgeRequestPath(datasetId), {
    method: 'POST',
    body: purgeRequestBody(versionId)
  });
}

/** `DELETE /api/datasets/:id` — final confirmed whole-dataset purge. */
export function purgeDataset(datasetId: string, confirmationId: string): Promise<{ datasetId: string }> {
  return request<{ datasetId: string }>(datasetPath(datasetId), {
    method: 'DELETE',
    body: purgeConfirmBody(confirmationId)
  });
}

/** `DELETE /api/datasets/:id/versions/:versionId` — final confirmed version purge. */
export function purgeDatasetVersion(
  datasetId: string,
  versionId: string,
  confirmationId: string
): Promise<{ datasetId: string; versionId: string }> {
  return request<{ datasetId: string; versionId: string }>(datasetVersionPath(datasetId, versionId), {
    method: 'DELETE',
    body: purgeConfirmBody(confirmationId)
  });
}
