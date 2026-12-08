import type { DashboardFolder } from '../api/types';

/**
 * Maximum folder nesting depth — mirror of the backend constant in
 * `chainlake-gateway/src/api/dashboard-folders.ts`. Root folders are depth 1;
 * this allows root + two levels of sub-folders. Two separate copies on purpose
 * (neither repo imports the other's constants).
 */
export const MAX_FOLDER_DEPTH = 3;

/**
 * Depth of a folder measured by walking `parentFolderId` up to a root. Root
 * folders (`parentFolderId === null`) are depth 1. Mirrors the backend's
 * notion of a folder's absolute depth.
 */
export function getFolderDepth(
  folderId: string,
  foldersById: Map<string, DashboardFolder>
): number {
  let depth = 1;
  const seen = new Set<string>();
  let current = foldersById.get(folderId);
  while (current && current.parentFolderId !== null && !seen.has(current.id)) {
    seen.add(current.id);
    depth += 1;
    current = foldersById.get(current.parentFolderId);
  }
  return depth;
}

/**
 * Maximum depth of the subtree rooted at `folderId`, measured in folder
 * levels (the folder itself is depth 1, each level of descendants adds 1).
 * Used to predict whether moving the folder would push some descendant past
 * `MAX_FOLDER_DEPTH`. Iterative with a cycle guard so a malformed
 * `parentFolderId` loop cannot spin forever.
 */
export function getSubtreeMaxDepth(
  folderId: string,
  childFolderIndex: Map<string, DashboardFolder[]>
): number {
  const seen = new Set<string>();
  const stack: Array<{ id: string; depth: number }> = [{ id: folderId, depth: 1 }];
  let max = 1;
  while (stack.length > 0) {
    const top = stack.pop();
    if (!top) break;
    const { id, depth } = top;
    if (seen.has(id)) continue;
    seen.add(id);
    max = Math.max(max, depth);
    const children = childFolderIndex.get(id);
    if (children) {
      for (const child of children) stack.push({ id: child.id, depth: depth + 1 });
    }
  }
  return max;
}

/**
 * Whether moving `draggedFolderId` into `targetFolderId` (or root when
 * `targetFolderId` is null) would keep the dragged folder's deepest descendant
 * within `MAX_FOLDER_DEPTH`.
 *
 * This mirrors the backend's rejection rule exactly
 * (`chainlake-gateway/src/api/dashboard-folders.ts`): a move is rejected when
 *     newSelfDepth + (subtreeMaxDepth - 1) > MAX_FOLDER_DEPTH
 * where `newSelfDepth = targetDepth + 1`. That simplifies to
 *     targetDepth + subtreeMaxDepth > MAX_FOLDER_DEPTH
 * so the frontend never lets a move through that the backend would reject,
 * and vice versa.
 *
 * @param targetFolderId The folder the dragged folder would land inside, or
 *   `null` to mean the root level (targetDepth 1).
 */
export function isFolderMoveAllowed(
  draggedFolderId: string,
  targetFolderId: string | null,
  foldersById: Map<string, DashboardFolder>,
  childFolderIndex: Map<string, DashboardFolder[]>
): boolean {
  const targetDepth = targetFolderId === null ? 1 : getFolderDepth(targetFolderId, foldersById);
  const subtreeDepth = getSubtreeMaxDepth(draggedFolderId, childFolderIndex);
  return targetDepth + subtreeDepth <= MAX_FOLDER_DEPTH;
}
