/**
 * Volume organization API. Folders are logical grouping only — the Gateway
 * keeps MinIO keys flat and groups `agent_uploads` rows by `folder_id`
 * (NULL = Volume root). No storage paths are ever moved or renamed.
 */

import { queryOptions } from '@tanstack/react-query';

import { gatewayFetch } from '@/lib/gateway-client';

export interface VolumeFolder {
  id: string;
  parentId: string | null;
  name: string;
  path: string;
  createdAt: string;
  updatedAt: string;
  fileCount: number;
}

type ApiResponse<T> = { success: true; data: T } | { success: false; error?: { message?: string } };

async function volumesRequest<T>(
  path: string,
  init?: RequestInit,
  fallback = 'Volume request failed.'
): Promise<T> {
  const response = await gatewayFetch(path, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...init?.headers }
  });
  const payload = (await response.json()) as ApiResponse<T>;
  if (!response.ok || !payload.success) {
    throw new Error(!payload.success ? payload.error?.message || fallback : fallback);
  }
  return payload.data;
}

export const volumeKeys = {
  all: ['volumes'] as const,
  folders: () => [...volumeKeys.all, 'folders'] as const
};

export function volumeFoldersQueryOptions() {
  return queryOptions({
    queryKey: volumeKeys.folders(),
    queryFn: (): Promise<VolumeFolder[]> =>
      volumesRequest<{ folders: VolumeFolder[] }>('/api/volumes/folders').then(
        (data) => data.folders
      ),
    staleTime: 30_000
  });
}

/** POST /api/volumes/folders {name, parentId?} */
export function createVolumeFolder(input: {
  name: string;
  parentId?: string | null;
}): Promise<VolumeFolder> {
  return volumesRequest<{ folder: VolumeFolder }>('/api/volumes/folders', {
    method: 'POST',
    body: JSON.stringify({
      name: input.name,
      ...(input.parentId ? { parentId: input.parentId } : {})
    })
  }).then((data) => data.folder);
}

/** PATCH /api/volumes/folders/:id {name} — rename (cascades child paths). */
export function renameVolumeFolder(folderId: string, name: string): Promise<VolumeFolder> {
  return volumesRequest<{ folder: VolumeFolder }>(
    `/api/volumes/folders/${encodeURIComponent(folderId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify({ name })
    }
  ).then((data) => data.folder);
}

/** DELETE /api/volumes/folders/:id — only when empty (409 otherwise). */
export function deleteVolumeFolder(folderId: string): Promise<void> {
  return volumesRequest<{ deleted: boolean }>(
    `/api/volumes/folders/${encodeURIComponent(folderId)}`,
    {
      method: 'DELETE'
    }
  ).then(() => undefined);
}

/** POST /api/volumes/files/move {ids[], folderId|null} */
export function moveVolumeFiles(
  ids: string[],
  folderId: string | null
): Promise<{ moved: number }> {
  return volumesRequest<{ moved: number; requested: number; folderId: string | null }>(
    '/api/volumes/files/move',
    {
      method: 'POST',
      body: JSON.stringify({ ids, folderId })
    }
  );
}
