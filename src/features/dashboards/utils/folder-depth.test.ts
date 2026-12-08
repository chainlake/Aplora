import assert from 'node:assert';
import { describe, it } from 'node:test';

import type { DashboardFolder } from '../api/types';
import {
  getFolderDepth,
  getSubtreeMaxDepth,
  isFolderMoveAllowed,
  MAX_FOLDER_DEPTH
} from './folder-depth.ts';

function makeFolder(id: string, overrides: Partial<DashboardFolder> = {}): DashboardFolder {
  return {
    id,
    name: id,
    scope: 'org',
    parentFolderId: null,
    ownerUserId: 'user-1',
    dashboardCount: 0,
    totalDescendantFolders: 0,
    totalAffectedDashboards: 0,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    ...overrides
  };
}

/** Builds the `parentFolderId -> direct children` index the tree derives. */
function buildChildIndex(folders: DashboardFolder[]): Map<string, DashboardFolder[]> {
  const index = new Map<string, DashboardFolder[]>();
  for (const folder of folders) {
    if (!folder.parentFolderId) continue;
    const siblings = index.get(folder.parentFolderId) ?? [];
    siblings.push(folder);
    index.set(folder.parentFolderId, siblings);
  }
  return index;
}

describe('getFolderDepth', () => {
  it('counts root as depth 1 and nested levels from parentFolderId', () => {
    const a = makeFolder('a');
    const b = makeFolder('b', { parentFolderId: 'a' });
    const c = makeFolder('c', { parentFolderId: 'b' });
    const folders = [a, b, c];
    const foldersById = new Map(folders.map((folder) => [folder.id, folder]));

    assert.strictEqual(getFolderDepth('a', foldersById), 1);
    assert.strictEqual(getFolderDepth('b', foldersById), 2);
    assert.strictEqual(getFolderDepth('c', foldersById), 3);
  });

  it('guards against a cyclic parentFolderId chain', () => {
    const a = makeFolder('a', { parentFolderId: 'b' });
    const b = makeFolder('b', { parentFolderId: 'a' });
    const foldersById = new Map([
      [a.id, a],
      [b.id, b]
    ]);
    // Safe to call; must terminate and return some finite depth.
    assert.ok(getFolderDepth('a', foldersById) >= 1);
  });
});

describe('getSubtreeMaxDepth', () => {
  it('measures the tallest branch, not just direct children', () => {
    // A -> B -> C (C is a grandchild of A).
    const a = makeFolder('a');
    const b = makeFolder('b', { parentFolderId: 'a' });
    const c = makeFolder('c', { parentFolderId: 'b' });
    const folders = [a, b, c];

    assert.strictEqual(getSubtreeMaxDepth('a', buildChildIndex(folders)), 3);
  });

  it('returns 1 for a leaf folder', () => {
    const a = makeFolder('a');
    assert.strictEqual(getSubtreeMaxDepth('a', buildChildIndex([a])), 1);
  });
});

describe('isFolderMoveAllowed (mirrors backend MAX_FOLDER_DEPTH = 3)', () => {
  // Layout: root Collection R; level-2 folder L2 (child of R); level-3 folder
  // L3 (child of L2). L3 is already at the depth limit, so it can never take
  // children.
  const R = makeFolder('R');
  const L2 = makeFolder('L2', { parentFolderId: 'R' });
  const L3 = makeFolder('L3', { parentFolderId: 'L2' });
  // A folder at level 2 that itself carries a child (so its subtree depth is 2).
  const P2 = makeFolder('P2', { parentFolderId: 'R' });
  const P2Child = makeFolder('P2Child', { parentFolderId: 'P2' });
  const folders = [R, L2, L3, P2, P2Child];
  const foldersById = new Map(folders.map((folder) => [folder.id, folder]));
  const childIndex = buildChildIndex(folders);

  it('allows moving a leaf folder into a level-2 folder (lands at level 3)', () => {
    // Dragged B (leaf at level 2) into L2 -> B lands at level 3 (allowed).
    const B = makeFolder('B', { parentFolderId: 'R' });
    foldersById.set(B.id, B);
    const index = buildChildIndex([...folders, B]);
    assert.strictEqual(isFolderMoveAllowed(B.id, 'L2', foldersById, index), true);
  });

  it('rejects moving a folder that has children into a level-2 folder', () => {
    // P2 already has a child, so its subtree depth is 2. Moving P2 under L2
    // would push P2's child to level 4 — over the limit. The backend would
    // reject this; the frontend must too (no optimistic request).
    assert.strictEqual(isFolderMoveAllowed(P2.id, 'L2', foldersById, childIndex), false);
  });

  it('allows a leaf folder to move under root even when root already has a level-2 folder', () => {
    const B = makeFolder('B', { parentFolderId: 'R' });
    foldersById.set(B.id, B);
    const index = buildChildIndex([...folders, B]);
    assert.strictEqual(isFolderMoveAllowed(B.id, null, foldersById, index), true);
  });

  it('rejects moving a folder whose subtree would exceed the limit at root', () => {
    // P2 (subtree depth 2) moved to root -> deepest descendant lands at level
    // 1 + 2 = 3, which is allowed. Use a deeper subtree to force rejection:
    const deep = makeFolder('deep', { parentFolderId: 'R' });
    const deepChild = makeFolder('deepChild', { parentFolderId: 'deep' });
    const deepGrand = makeFolder('deepGrand', { parentFolderId: 'deepChild' });
    const deepFolders = [...folders, deep, deepChild, deepGrand];
    const deepById = new Map(deepFolders.map((f) => [f.id, f]));
    const deepIndex = buildChildIndex(deepFolders);
    // deep's subtree depth is 3; at root the deepest level would be 1 + 3 = 4.
    assert.strictEqual(isFolderMoveAllowed(deep.id, null, deepById, deepIndex), false);
  });

  it('never allows adding children to a folder already at the depth limit', () => {
    const leaf = makeFolder('leaf', { parentFolderId: 'R' });
    const byId = new Map([...folders, leaf].map((f) => [f.id, f]));
    const index = buildChildIndex([...folders, leaf]);
    // Moving `leaf` (a leaf) under L3 would land it at level 4 -> rejected.
    assert.strictEqual(isFolderMoveAllowed(leaf.id, 'L3', byId, index), false);
  });

  it('exposes the same limit the sidebar uses', () => {
    assert.strictEqual(MAX_FOLDER_DEPTH, 3);
  });
});
