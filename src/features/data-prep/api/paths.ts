import type { DataPrepSourceRef, PublishInput } from './types';

export interface ApiRequestShape {
  path: string;
  method: string;
  body: string;
  idempotencyKey?: string;
}

/**
 * Pure request shapes for the data-prep Gateway endpoints (no fetch, no
 * auth). Unit-tested directly; `service.ts` only attaches them to the
 * shared Gateway request helper. Structured source references only — storage
 * keys, buckets, and credentials never appear in any shape.
 */
export function datasetsPath(): string {
  return '/api/datasets';
}

export function datasetPath(id: string): string {
  return `/api/datasets/${encodeURIComponent(id)}`;
}

export function datasetVersionPath(datasetId: string, versionId: string): string {
  return `/api/datasets/${encodeURIComponent(datasetId)}/versions/${encodeURIComponent(versionId)}`;
}

export function profilePath(): string {
  return '/api/datasets/profile';
}

export function previewPath(): string {
  return '/api/datasets/preview';
}

export function publishPath(datasetId?: string): string {
  return datasetId ? `${datasetPath(datasetId)}/versions` : '/api/datasets';
}

export function purgeRequestPath(datasetId: string): string {
  return `${datasetPath(datasetId)}/purge-request`;
}

export function profileBody(sources: DataPrepSourceRef[]): string {
  return JSON.stringify({ sources });
}

export function previewBody(sources: DataPrepSourceRef[], sql: string): string {
  return JSON.stringify({ sources, sql });
}

export function publishBody(input: PublishInput): string {
  return JSON.stringify({
    ...(input.datasetId ? {} : { name: input.name }),
    ...(input.description ? { description: input.description } : {}),
    sources: input.sources,
    sql: input.sql,
    ...(input.notebookId ? { notebookId: input.notebookId } : {}),
    ...(input.cellHashes ? { cellHashes: input.cellHashes } : {}),
    ...(input.metricId ? { metricId: input.metricId } : {})
  });
}

export function purgeRequestBody(versionId?: string): string {
  return JSON.stringify(versionId ? { versionId } : {});
}

export function purgeConfirmBody(confirmationId: string): string {
  return JSON.stringify({ confirmationId });
}

export function newIdempotencyKey(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function buildPublishRequest(input: PublishInput, idempotencyKey: string): ApiRequestShape {
  return {
    path: publishPath(input.datasetId),
    method: 'POST',
    body: publishBody(input),
    idempotencyKey
  };
}
