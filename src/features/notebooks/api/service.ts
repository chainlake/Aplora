import { gatewayFetch } from '@/lib/gateway-client';

import type { CreateNotebookInput, Notebook, UpdateNotebookInput } from './types';

export type { Notebook, NotebookCell, NotebookCellKind } from './types';

type ApiResponse<T> = { success: true; data: T } | { success: false; error?: { message?: string } };

/**
 * Shared Gateway request helper for the notebook endpoints. Same envelope
 * handling as the data-prep/models services so error surfacing stays in one
 * shape across the console.
 */
async function request<T>(
  path: string,
  init?: RequestInit,
  fallbackMessage = 'Notebook request failed.'
): Promise<T> {
  const response = await gatewayFetch(path, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...init?.headers }
  });
  const payload = (await response.json()) as ApiResponse<T>;
  if (!response.ok || !payload.success) {
    throw new Error(!payload.success ? payload.error?.message || fallbackMessage : fallbackMessage);
  }
  return payload.data;
}

/** `GET /api/notebooks` — notebooks in the workspace, newest first. */
export function listNotebooks(q?: string): Promise<Notebook[]> {
  const params = new URLSearchParams();
  if (q && q.trim()) params.set('q', q.trim());
  const suffix = params.toString() ? `?${params.toString()}` : '';
  return request<{ notebooks: Notebook[] }>(`/api/notebooks${suffix}`).then(
    (data) => data.notebooks
  );
}

/** `POST /api/notebooks` — create an (optionally seeded) notebook document. */
export function createNotebook(input: CreateNotebookInput = {}): Promise<Notebook> {
  return request<{ notebook: Notebook | null }>('/api/notebooks', {
    method: 'POST',
    body: JSON.stringify(input)
  }).then((data) => data.notebook as Notebook);
}

/** `GET /api/notebooks/:id` — one notebook document. */
export function getNotebook(notebookId: string): Promise<Notebook> {
  return request<{ notebook: Notebook }>(`/api/notebooks/${encodeURIComponent(notebookId)}`).then(
    (data) => data.notebook as Notebook
  );
}

/** `PATCH /api/notebooks/:id` — partial update (title / cells / sources / dataset link). */
export function updateNotebook(notebookId: string, input: UpdateNotebookInput): Promise<Notebook> {
  return request<{ notebook: Notebook }>(`/api/notebooks/${encodeURIComponent(notebookId)}`, {
    method: 'PATCH',
    body: JSON.stringify(input)
  }).then((data) => data.notebook as Notebook);
}

/** `DELETE /api/notebooks/:id` — remove the notebook document. */
export function deleteNotebook(notebookId: string): Promise<void> {
  return request<{ deleted: boolean }>(`/api/notebooks/${encodeURIComponent(notebookId)}`, {
    method: 'DELETE'
  }).then(() => undefined);
}
