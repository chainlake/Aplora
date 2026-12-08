import type {
  CreateFolderPayload,
  DashboardFolder,
  MoveDashboardPayload,
  RenameDashboardPayload,
  UpdateFolderPayload
} from './types';
import { request } from './service';

const FOLDER_ERROR = 'Dashboard folder request failed.';

/** Org-level folder collection (workspace flattening: no project segment). */
const FOLDERS_PATH = '/api/dashboard-folders';

/** GET /api/dashboard-folders */
export function listFolders(): Promise<DashboardFolder[]> {
  return request<DashboardFolder[]>(FOLDERS_PATH, undefined, FOLDER_ERROR);
}

/** POST /api/dashboard-folders */
export function createFolder(payload: CreateFolderPayload): Promise<DashboardFolder> {
  return request<DashboardFolder>(
    FOLDERS_PATH,
    { method: 'POST', body: JSON.stringify(payload) },
    FOLDER_ERROR
  );
}

/**
 * PATCH /api/dashboard-folders/:id
 *
 * `scope` is immutable server-side (400 if sent). Moving a folder under one
 * of its own descendants is rejected with 400 "Cannot move a folder into its
 * own descendant." — callers surface that message as-is.
 */
export function updateFolder(
  folderId: string,
  payload: UpdateFolderPayload
): Promise<DashboardFolder> {
  return request<DashboardFolder>(
    `${FOLDERS_PATH}/${encodeURIComponent(folderId)}`,
    { method: 'PATCH', body: JSON.stringify(payload) },
    FOLDER_ERROR
  );
}

/**
 * DELETE /api/dashboard-folders/:id
 *
 * Dashboards inside the folder are un-filed rather than deleted.
 */
export function deleteFolder(folderId: string): Promise<{ success: true }> {
  return request<{ success: true }>(
    `${FOLDERS_PATH}/${encodeURIComponent(folderId)}`,
    { method: 'DELETE' },
    FOLDER_ERROR
  );
}

/**
 * DELETE /api/dashboards/:id
 *
 * Removes a single dashboard (Batch 3b). The endpoint is idempotent on a
 * missing row and returns `{ success: true }`. Callers own the confirm dialog
 * + optimistic cache removal (see `useDashboardTreeMutations.deleteDashboard`).
 */
export function deleteDashboard(dashboardId: string): Promise<{ success: true }> {
  return request<{ success: true }>(
    `/api/dashboards/${encodeURIComponent(dashboardId)}`,
    { method: 'DELETE' },
    'Unable to delete dashboard.'
  );
}

/**
 * PATCH /api/dashboards/:id/move — relocate a dashboard into / out of a
 * folder. Backend reuses `canMutateDashboard` for authz; a `shared_with_users`
 * recipient (no mutate right) gets a 403.
 */
export function moveDashboard(
  dashboardId: string,
  payload: MoveDashboardPayload
): Promise<{ id: string; folderId: string | null; updatedAt: string }> {
  return request<{ id: string; folderId: string | null; updatedAt: string }>(
    `/api/dashboards/${encodeURIComponent(dashboardId)}/move`,
    { method: 'PATCH', body: JSON.stringify(payload) },
    'Unable to move dashboard.'
  );
}

/**
 * PATCH /api/dashboards/:id — rename a dashboard (title only). Backend reuses
 * `canMutateDashboard` for authz; empty / over-long titles are rejected 400.
 */
export function renameDashboard(
  dashboardId: string,
  payload: RenameDashboardPayload
): Promise<{ id: string; title: string }> {
  return request<{ id: string; title: string }>(
    `/api/dashboards/${encodeURIComponent(dashboardId)}`,
    { method: 'PATCH', body: JSON.stringify(payload) },
    'Unable to rename dashboard.'
  );
}
