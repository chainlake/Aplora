'use client';

// Dashboard tree sidebar — Batch 1 (folders) + Batch 2 (UI).
//
// Replaces the flat dashboards list that used to live in `app-sidebar.tsx`'s
// `dashboardsGroups` mapping. Renders the same visual contract the rest of
// the app expects for tree sidebars: chevron toggle on the row, hover-only
// action menu on the right, `app-sidebar-item` / `group/node` class hooks
// so the existing CSS keeps working. See `src/features/sql-editor/
// components/sql-editor-sidebar.tsx` (DatabaseTreeNode / TableTreeNode) for
// the pattern this file mirrors.
//
// Three top-level UI labels (Shared with me, My folders, Project folders)
// are *not* real folders — they are fixed slot headers from the Batch 1
// spec, with no parent/child relationship to anything in
// `dashboard_folders`. They are rendered inline rather than as
// `DashboardFolder` rows so the API never sees them.

import { useDraggable, useDroppable } from '@dnd-kit/core';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';

import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { ConfirmDeleteDialog } from '@/components/confirm-delete-dialog';
import { cn } from '@/lib/utils';
import { useRouter } from '@/spa/router';

import { useWorkspaceRoutes } from '@/features/workspaces/hooks/use-workspace-routes';

import {
  createFolder as createFolderApi,
  deleteDashboard as deleteDashboardApi,
  deleteFolder as deleteFolderApi,
  moveDashboard as moveDashboardApi,
  renameDashboard as renameDashboardApi,
  updateFolder as updateFolderApi
} from '../api/folders-service';
import {
  dashboardFoldersQueryOptions,
  dashboardKeys,
  dashboardsQueryOptions,
  folderKeys,
  matchesListingView,
  type ListingViewKey
} from '../api/queries';
import type { CreateFolderPayload, DashboardFolder, DashboardSummary } from '../api/types';
import { useDashboardTreeStore } from '../store/dashboard-tree-store';
import type { FolderSubtreeStats } from '../utils/folder-subtree-stats';
import { getFolderDepth, MAX_FOLDER_DEPTH } from '../utils/folder-depth';
import { userFacingError } from '@/lib/user-error';
import { ErrorState } from '@/components/ui/error-state';

// ---------------------------------------------------------------------------
// Drag-and-drop identifier helpers.
//
// dnd-kit treats the `id` on `useDraggable` / `useDroppable` as a string.
// We namespace it so a folder id can never collide with a dashboard id
// or with a virtual bucket like "unfiled" / "shared_with_me".
// ---------------------------------------------------------------------------

export const DRAG_KIND = {
  folder: 'folder',
  dashboard: 'dashboard',
  bucket: 'bucket'
} as const;

/**
 * Ref callback that focuses (and selects) an input on mount. We use this
 * instead of the `autoFocus` attribute to keep the jsx-a11y linter happy
 * (the project standard — see `app-sidebar.tsx` thread rename).
 */
function focusOnMount(input: HTMLInputElement | null): void {
  if (!input) return;
  if (typeof window !== 'undefined') {
    window.requestAnimationFrame(() => {
      input.focus();
      input.select();
    });
  } else {
    input.focus();
  }
}

export const DROP_BUCKET = {
  unfiled: 'unfiled',
  sharedWithMe: 'shared_with_me'
} as const;

type DragKind = (typeof DRAG_KIND)[keyof typeof DRAG_KIND];

export type DragId =
  | { kind: 'folder'; id: string }
  | { kind: 'dashboard'; id: string }
  | { kind: 'bucket'; id: 'unfiled' | 'shared_with_me' | 'my_drafts' };

/**
 * Pointer travel (px) before a press turns into a drag. Shared with the
 * cards/rows that double as links so they can tell "the user clicked me"
 * from "the user dragged me" and suppress the stray navigation.
 */
export const DRAG_ACTIVATION_DISTANCE = 4;

export function parseDragId(raw: string | number | null | undefined): DragId | null {
  if (typeof raw !== 'string') return null;
  if (raw.startsWith('folder:')) return { kind: 'folder', id: raw.slice('folder:'.length) };
  if (raw.startsWith('dashboard:'))
    return { kind: 'dashboard', id: raw.slice('dashboard:'.length) };
  if (raw.startsWith('bucket:unfiled')) return { kind: 'bucket', id: 'unfiled' };
  if (raw.startsWith('bucket:shared_with_me')) return { kind: 'bucket', id: 'shared_with_me' };
  if (raw.startsWith('bucket:my_drafts')) return { kind: 'bucket', id: 'my_drafts' };
  return null;
}

export function formatDragId(id: DragId): string {
  if (id.kind === 'folder') return `folder:${id.id}`;
  if (id.kind === 'dashboard') return `dashboard:${id.id}`;
  return `bucket:${id.id}`;
}

// ---------------------------------------------------------------------------
// Mutations hook — shared by the sidebar tree and the listing page so the
// optimistic-update / rollback / toast logic lives in one place.
// ---------------------------------------------------------------------------

interface UseDashboardTreeMutationsOptions {
  workspaceId: string;
  onFolderMoved?: (folder: DashboardFolder) => void;
  onDashboardMoved?: (dashboard: { id: string; folderId: string | null }) => void;
  onFolderCreated?: (folder: DashboardFolder) => void;
  onFolderDeleted?: (folderId: string) => void;
  onFolderUpdated?: (folder: DashboardFolder) => void;
}

/**
 * `useDashboardTreeMutations` is the single home for tree mutations. The
 * sidebar tree and the listing page both call into it so a drag from
 * either surface updates the same cache and toasts the same way.
 *
 * Optimistic update + rollback strategy for the move operations:
 *   - onMutate: snapshot the cache, mutate the affected entries locally
 *   - onError: restore the snapshot and toast the backend's message
 *   - onSettled: invalidate the affected query keys so the server
 *     becomes the source of truth again
 *
 * The 400 "Cannot move a folder into its own descendant" response from
 * the backend rolls back via onError, leaving the tree untouched.
 */
export function useDashboardTreeMutations(options: UseDashboardTreeMutationsOptions): {
  moveFolder: (folderId: string, parentFolderId: string | null) => Promise<void>;
  moveDashboard: (dashboardId: string, folderId: string | null) => Promise<void>;
  createFolder: (payload: CreateFolderPayload) => Promise<DashboardFolder | null>;
  renameFolder: (folderId: string, name: string) => Promise<void>;
  deleteFolder: (folderId: string) => Promise<void>;
  deleteDashboard: (dashboardId: string) => Promise<void>;
  renameDashboard: (dashboardId: string, title: string) => Promise<void>;
  isMoving: boolean;
} {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const foldersKey = folderKeys.list(options.workspaceId);
  const allDashboardsKey = dashboardKeys.list(options.workspaceId);

  const folderMoveMutation = useMutation({
    mutationFn: (vars: { folderId: string; parentFolderId: string | null }) =>
      updateFolderApi(vars.folderId, { parentFolderId: vars.parentFolderId }),
    onMutate: async (vars) => {
      await queryClient.cancelQueries({ queryKey: foldersKey });
      const previous = queryClient.getQueryData<DashboardFolder[]>(foldersKey);
      queryClient.setQueryData<DashboardFolder[]>(foldersKey, (current) =>
        current?.map((folder) =>
          folder.id === vars.folderId ? { ...folder, parentFolderId: vars.parentFolderId } : folder
        )
      );
      return { previous };
    },
    onError: (error, _vars, context) => {
      if (context?.previous) {
        queryClient.setQueryData(foldersKey, context.previous);
      }
      const message = userFacingError(error, t('dashboard.unableToMoveFolder'));
      toast.error(message);
    },
    onSuccess: (folder) => {
      options.onFolderMoved?.(folder);
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: foldersKey });
    }
  });

  const dashboardMoveMutation = useMutation({
    mutationFn: (vars: { dashboardId: string; folderId: string | null }) =>
      moveDashboardApi(vars.dashboardId, { folderId: vars.folderId }),
    // Patch every cached dashboard list so the sidebar tree AND whichever
    // listing view is currently open both reflect the move immediately.
    //
    // The listing caches are keyed `['dashboards','listing',workspaceId,view]`,
    // so we read them back with a prefix filter and use the view encoded in
    // the key to decide whether the moved dashboard still belongs there.
    onMutate: async (vars) => {
      await queryClient.cancelQueries({ queryKey: dashboardKeys.all });

      // Snapshot every entry we touch, keyed verbatim, so onError can
      // restore the exact pre-drag cache (true rollback, no "half applied"
      // state left behind when the backend rejects the move).
      const snapshot: Array<[readonly unknown[], DashboardSummary[] | undefined]> = [];
      const remember = (key: readonly unknown[]) => {
        snapshot.push([key, queryClient.getQueryData<DashboardSummary[]>(key)]);
      };

      // 1. Canonical flat list — the sidebar tree is derived from this one.
      remember(allDashboardsKey);
      const moved = queryClient
        .getQueryData<DashboardSummary[]>(allDashboardsKey)
        ?.find((dashboard) => dashboard.id === vars.dashboardId);
      queryClient.setQueryData<DashboardSummary[]>(allDashboardsKey, (current) =>
        current?.map((dashboard) =>
          dashboard.id === vars.dashboardId ? { ...dashboard, folderId: vars.folderId } : dashboard
        )
      );

      // 2. Listing-page caches (one per visited view).
      const listingEntries = queryClient.getQueriesData<DashboardSummary[]>({
        queryKey: dashboardKeys.listingRoot(options.workspaceId)
      });
      for (const [key, data] of listingEntries) {
        if (!data) continue;
        const view = key[3] as ListingViewKey | undefined;
        // "Shared with me" membership comes from share grants, not from
        // folder placement — a move never adds or removes anything there.
        if (!view || view.kind === 'shared_with_me') continue;
        remember(key);
        const source = data.find((dashboard) => dashboard.id === vars.dashboardId) ?? moved;
        const without = data.filter((dashboard) => dashboard.id !== vars.dashboardId);
        const belongs = matchesListingView(view, vars.folderId);
        queryClient.setQueryData<DashboardSummary[]>(
          key,
          belongs && source
            ? // Lists come back newest-updated first and a move bumps
              // updatedAt, so the head is the right optimistic slot.
              [{ ...source, folderId: vars.folderId }, ...without]
            : without
        );
      }

      return { snapshot };
    },
    onError: (error, _vars, context) => {
      for (const [key, data] of context?.snapshot ?? []) {
        queryClient.setQueryData(key, data);
      }
      const message = userFacingError(error, t('dashboard.unableToMoveDashboard'));
      toast.error(message);
    },
    onSuccess: (result) => {
      options.onDashboardMoved?.({ id: result.id, folderId: result.folderId });
    },
    onSettled: () => {
      // Re-sync against the server: every dashboard list (so ordering and
      // membership are authoritative again) plus the folder list (whose
      // `dashboardCount` badges just changed on both sides of the move).
      void queryClient.invalidateQueries({ queryKey: dashboardKeys.all });
      void queryClient.invalidateQueries({ queryKey: foldersKey });
    }
  });

  const createFolderMutation = useMutation({
    mutationFn: (payload: CreateFolderPayload) => createFolderApi(payload),
    onSuccess: (folder) => {
      options.onFolderCreated?.(folder);
    },
    onError: (error) => {
      const message = userFacingError(error, t('dashboard.unableToCreateFolder'));
      toast.error(message);
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: foldersKey });
    }
  });

  const renameFolderMutation = useMutation({
    mutationFn: (vars: { folderId: string; name: string }) =>
      updateFolderApi(vars.folderId, { name: vars.name }),
    onSuccess: (folder) => {
      options.onFolderUpdated?.(folder);
    },
    onError: (error) => {
      const message = userFacingError(error, t('dashboard.unableToRenameFolder'));
      toast.error(message);
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: foldersKey });
    }
  });

  const deleteFolderMutation = useMutation({
    mutationFn: (folderId: string) => deleteFolderApi(folderId),
    onSuccess: (_result, folderId) => {
      options.onFolderDeleted?.(folderId);
      toast.success(t('dashboard.folderDeleted'));
    },
    onError: (error) => {
      const message = userFacingError(error, t('dashboard.unableToDeleteFolder'));
      toast.error(message);
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: foldersKey });
      // The dashboards inside the folder have been un-filed — the listing
      // caches need a refresh too.
      void queryClient.invalidateQueries({ queryKey: dashboardKeys.all });
    }
  });

  // Delete a single dashboard (Batch 3b). Optimistic removal from every cached
  // listing view is handled here; `onSettled` refreshes against the server.
  const deleteDashboardMutation = useMutation({
    mutationFn: (dashboardId: string) => deleteDashboardApi(dashboardId),
    onMutate: async (dashboardId) => {
      await queryClient.cancelQueries({ queryKey: dashboardKeys.all });
      const snapshot = queryClient.getQueriesData<DashboardSummary[]>({
        queryKey: dashboardKeys.listingRoot(options.workspaceId)
      });
      for (const [key, data] of snapshot) {
        if (!data) continue;
        queryClient.setQueryData<DashboardSummary[]>(
          key,
          data.filter((dashboard) => dashboard.id !== dashboardId)
        );
      }
      return { snapshot };
    },
    onError: (error, _dashboardId, context) => {
      for (const [key, data] of context?.snapshot ?? []) {
        queryClient.setQueryData(key, data);
      }
      const message = userFacingError(error, t('dashboard.unableToDeleteDashboard'));
      toast.error(message);
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: dashboardKeys.all });
    }
  });

  // Rename a dashboard (title only). Optimistic update of `title` across the
  // canonical flat list and every cached listing view, mirroring the move
  // mutation's rollback-on-error + invalidate-on-settled pattern.
  const renameDashboardMutation = useMutation({
    mutationFn: (vars: { dashboardId: string; title: string }) =>
      renameDashboardApi(vars.dashboardId, { title: vars.title }),
    onMutate: async (vars) => {
      await queryClient.cancelQueries({ queryKey: dashboardKeys.all });
      const snapshot: Array<[readonly unknown[], DashboardSummary[] | undefined]> = [];
      const remember = (key: readonly unknown[]) => {
        snapshot.push([key, queryClient.getQueryData<DashboardSummary[]>(key)]);
      };

      remember(allDashboardsKey);
      queryClient.setQueryData<DashboardSummary[]>(allDashboardsKey, (current) =>
        current?.map((dashboard) =>
          dashboard.id === vars.dashboardId ? { ...dashboard, title: vars.title } : dashboard
        )
      );

      const listingEntries = queryClient.getQueriesData<DashboardSummary[]>({
        queryKey: dashboardKeys.listingRoot(options.workspaceId)
      });
      for (const [key, data] of listingEntries) {
        if (!data) continue;
        remember(key);
        queryClient.setQueryData<DashboardSummary[]>(key, (current) =>
          current?.map((dashboard) =>
            dashboard.id === vars.dashboardId ? { ...dashboard, title: vars.title } : dashboard
          )
        );
      }

      return { snapshot };
    },
    onError: (error, _vars, context) => {
      for (const [key, data] of context?.snapshot ?? []) {
        queryClient.setQueryData(key, data);
      }
      const message = userFacingError(error, t('dashboard.unableToRenameDashboard'));
      toast.error(message);
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: dashboardKeys.all });
    }
  });

  return {
    moveFolder: async (folderId, parentFolderId) => {
      await folderMoveMutation.mutateAsync({ folderId, parentFolderId });
    },
    moveDashboard: async (dashboardId, folderId) => {
      await dashboardMoveMutation.mutateAsync({ dashboardId, folderId });
    },
    createFolder: async (payload) => {
      try {
        return await createFolderMutation.mutateAsync(payload);
      } catch {
        return null;
      }
    },
    renameFolder: async (folderId, name) => {
      await renameFolderMutation.mutateAsync({ folderId, name });
    },
    deleteFolder: async (folderId) => {
      await deleteFolderMutation.mutateAsync(folderId);
    },
    deleteDashboard: async (dashboardId) => {
      await deleteDashboardMutation.mutateAsync(dashboardId);
    },
    renameDashboard: async (dashboardId, title) => {
      await renameDashboardMutation.mutateAsync({ dashboardId, title });
    },
    isMoving: folderMoveMutation.isPending || dashboardMoveMutation.isPending
  };
}

// ---------------------------------------------------------------------------
// Tree data shape — folders grouped by scope, plus an unfiled dashboard
// list. We compute this in one place because the sidebar and the listing
// page both need the same grouping.
// ---------------------------------------------------------------------------

export interface DashboardTreeData {
  /** Top-level folders (no parent), in a single non-partitioned tree. Every
   * folder is project-scoped after Batch 3a — the old personal/project split is
   * gone, so the sidebar renders one flat set of roots. */
  rootFolders: DashboardFolder[];
  childFolderIndex: Map<string, DashboardFolder[]>; // folderId -> direct children
  foldersById: Map<string, DashboardFolder>;
  unfiledDashboards: DashboardSummary[];
  allDashboards: DashboardSummary[];
}

export function useDashboardTreeData(workspaceId: string): {
  data: DashboardTreeData;
  isLoading: boolean;
  error: Error | null;
  refetch: () => void;
} {
  const foldersQuery = useQuery({
    ...dashboardFoldersQueryOptions(workspaceId),
    enabled: Boolean(workspaceId)
  });
  const dashboardsQuery = useQuery({
    ...dashboardsQueryOptions(workspaceId),
    enabled: Boolean(workspaceId)
  });

  const data = useMemo<DashboardTreeData>(() => {
    const folders = foldersQuery.data ?? [];
    const dashboards = dashboardsQuery.data ?? [];
    // Roots are folders without a parent. After Batch 3a there is a single
    // folder type, so the tree is one unpartitioned set. Treated as falsy
    // rather than `=== null` so a missing field never hides a whole subtree.
    const rootFolders = folders.filter((folder) => !folder.parentFolderId);
    const childFolderIndex = new Map<string, DashboardFolder[]>();
    for (const folder of folders) {
      if (folder.parentFolderId) {
        const list = childFolderIndex.get(folder.parentFolderId) ?? [];
        list.push(folder);
        childFolderIndex.set(folder.parentFolderId, list);
      }
    }
    const foldersById = new Map<string, DashboardFolder>();
    for (const folder of folders) foldersById.set(folder.id, folder);
    // `folderId` is nullable on the wire and absent on payloads produced
    // before Batch 1, so treat "no folder" as falsy rather than `=== null`.
    const unfiledDashboards = dashboards.filter((dashboard) => !dashboard.folderId);
    return {
      rootFolders,
      childFolderIndex,
      foldersById,
      unfiledDashboards,
      allDashboards: dashboards
    };
  }, [foldersQuery.data, dashboardsQuery.data]);

  return {
    data,
    isLoading: foldersQuery.isLoading || dashboardsQuery.isLoading,
    error:
      (foldersQuery.error instanceof Error ? foldersQuery.error : null) ??
      (dashboardsQuery.error instanceof Error ? dashboardsQuery.error : null),
    refetch: () => {
      void foldersQuery.refetch();
      void dashboardsQuery.refetch();
    }
  };
}

// ---------------------------------------------------------------------------
// The sidebar tree component itself.
// ---------------------------------------------------------------------------

export interface DashboardTreeSidebarProps {
  workspaceId: string;
}

export function DashboardTreeSidebar({ workspaceId }: DashboardTreeSidebarProps) {
  const { t } = useTranslation();
  const { data, isLoading, error, refetch } = useDashboardTreeData(workspaceId);
  const mutations = useDashboardTreeMutations({ workspaceId });

  if (!workspaceId) return null;

  return (
    <div className='flex h-full min-h-0 flex-col overflow-hidden'>
      <ScrollArea fitViewport className='min-h-0 flex-1 overscroll-contain'>
        <div className='px-2 py-2 pr-3'>
          {isLoading && (
            <p className='text-muted-foreground px-2 py-3 text-xs'>
              {t('dashboard.loadingDashboards')}
            </p>
          )}
          {error && (
            <div className='px-2 py-3'>
              <ErrorState
                error={error}
                title={t('dashboard.unableToLoadDashboards')}
                onRetry={refetch}
                compact
              />
            </div>
          )}
          {!isLoading && !error && (
            <>
              <SharedWithMeRow />
              <MyDraftsRow />
              <div className='bg-sidebar-border/60 my-2 h-px' />
              {/* One unpartitioned folder tree — every folder is project-scoped
                  after Batch 3a, so there is no personal/project split. */}
              <FolderGroup
                label={t('dashboard.collections')}
                emptyHint={t('dashboard.noCollectionsYet')}
              >
                {data.rootFolders.map((folder) => (
                  <FolderTreeNode
                    key={folder.id}
                    folder={folder}
                    childFolderIndex={data.childFolderIndex}
                    foldersById={data.foldersById}
                    allDashboards={data.allDashboards}
                    mutations={mutations}
                  />
                ))}
              </FolderGroup>
              {/* Unfiled dashboards live flat alongside Collections — the tree
                  no longer carves them into a separate "Unfiled" partition,
                  because `folder_id IS NULL` IS the root level. The whole area
                  below Collections is a drop target ("drop on empty space =
                  unfile"), matching the old "drag into Unfiled" gesture. */}
              <RootDashboardsArea dashboards={data.unfiledDashboards} mutations={mutations} />
            </>
          )}
        </div>
      </ScrollArea>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------

/**
 * Fixed "Shared with me" entry. Always pinned at the top of the sidebar
 * group, not a drop target, not draggable. The count is intentionally
 * omitted: `DashboardSummary` does not include the owner user id (Batch 1
 * intentionally kept that out of the listing payload), so the sidebar
 * cannot compute "shared with me" accurately without an extra API call.
 * The listing page query (`?view=shared_with_me`) is the authoritative
 * source for the count.
 */
function SharedWithMeRow() {
  const { t } = useTranslation();
  const router = useRouter();
  const projectRoutes = useWorkspaceRoutes();
  const handleClick = () => {
    if (projectRoutes) router.push(`${projectRoutes.dashboards}?view=shared_with_me`);
  };
  return (
    <button
      type='button'
      onClick={handleClick}
      className='app-sidebar-item group/node flex h-8 w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-3 text-left text-body'
    >
      <Icons.share className='text-muted-foreground size-3.5 shrink-0' />
      <span className='truncate'>{t('dashboard.sharedWithMe')}</span>
    </button>
  );
}

/**
 * Fixed "My drafts" entry (Batch 3a §1.3). Mirrors `SharedWithMeRow`: a
 * virtual, non-draggable, non-drop-target bucket. Clicking it navigates to the
 * listing page with `?view=my_drafts`, which surfaces the caller's own
 * personal-scope dashboards as a flat, cross-folder view. It is not a real
 * folder, so it has no action menu (no rename/delete).
 */
function MyDraftsRow() {
  const { t } = useTranslation();
  const router = useRouter();
  const projectRoutes = useWorkspaceRoutes();
  const handleClick = () => {
    if (projectRoutes) router.push(`${projectRoutes.dashboards}?view=my_drafts`);
  };
  return (
    <button
      type='button'
      onClick={handleClick}
      className='app-sidebar-item group/node flex h-8 w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-3 text-left text-body'
    >
      <Icons.edit className='text-muted-foreground size-3.5 shrink-0' />
      <span className='truncate'>{t('dashboard.myDrafts')}</span>
    </button>
  );
}

interface FolderGroupProps {
  label: string;
  emptyHint: string;
  children: React.ReactNode;
}

function FolderGroup({ label, emptyHint, children }: FolderGroupProps) {
  const hasChildren = Array.isArray(children) ? children.length > 0 : Boolean(children);
  return (
    <div className='mt-2'>
      <p className='text-muted-foreground px-2 py-1 text-xs font-medium'>{label}</p>
      {hasChildren ? (
        <div className='space-y-0.5'>{children}</div>
      ) : (
        <p className='text-muted-foreground px-2 py-1 text-xs'>{emptyHint}</p>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Folder node + its nested children (dashboards + 1 more level of folders).
// ---------------------------------------------------------------------------

interface FolderTreeNodeProps {
  folder: DashboardFolder;
  childFolderIndex: Map<string, DashboardFolder[]>;
  /**
   * Used to seed the subtree stats for the delete confirmation with the
   * target folder's own `dashboardCount`.
   */
  foldersById: Map<string, DashboardFolder>;
  /**
   * The *whole* project dashboard list, not just this folder's slice —
   * every nested level filters it for itself. Passing a pre-filtered slice
   * down would leave every sub-folder permanently empty.
   */
  allDashboards: DashboardSummary[];
  mutations: ReturnType<typeof useDashboardTreeMutations>;
}

function FolderTreeNode({
  folder,
  childFolderIndex,
  foldersById,
  allDashboards,
  mutations
}: FolderTreeNodeProps) {
  const { t } = useTranslation();
  const tree = useDashboardTreeStore();
  const router = useRouter();
  const projectRoutes = useWorkspaceRoutes();
  const isExpanded = tree.isExpanded(folder.id);
  // All folders are project-scoped after Batch 3a, so every folder is always
  // manageable by anyone with project access. Kept as a named flag so the
  // draggable/droppable `disabled` checks and the actions guard stay
  // explicit and easy to revisit if per-folder ownership ever returns.
  const canManage = true;

  const childFolders = childFolderIndex.get(folder.id) ?? [];
  const dashboards = useMemo(
    () => allDashboards.filter((dashboard) => dashboard.folderId === folder.id),
    [allDashboards, folder.id]
  );
  // Whole-subtree stats (not just direct children) for the delete
  // confirmation — the backend cascades the delete through every level, so the
  // count must too. These come straight from the backend's recursive fields
  // (Batch 3a: `totalAffectedDashboards` / `totalDescendantFolders`), so we do
  // not recompute them client-side.
  const subtreeStats: FolderSubtreeStats = useMemo(
    () => ({
      totalDescendantFolders: folder.totalDescendantFolders ?? 0,
      totalAffectedDashboards: folder.totalAffectedDashboards ?? 0
    }),
    [folder.totalDescendantFolders, folder.totalAffectedDashboards]
  );

  // Depth guard (Batch 3a §3): a child would sit one level below this folder.
  // Compute this folder's depth (root = 1) via the shared helper; if
  // `depth + 1 > MAX_FOLDER_DEPTH`, adding a sub-folder is disallowed.
  const canAddSubfolder = useMemo(
    () => getFolderDepth(folder.id, foldersById) + 1 <= MAX_FOLDER_DEPTH,
    [folder.id, foldersById]
  );

  const draggable = useDraggable({
    id: formatDragId({ kind: 'folder', id: folder.id }),
    disabled: !canManage,
    // `hasSubfolders` lets the drag provider refuse to re-parent a folder that
    // already contains children (Batch 3a §3 depth guard) without a round-trip.
    data: {
      kind: 'folder' as DragKind,
      folder,
      hasSubfolders: (childFolderIndex.get(folder.id)?.length ?? 0) > 0
    }
  });
  const droppable = useDroppable({
    id: formatDragId({ kind: 'folder', id: folder.id }),
    // Never offer someone else's personal folder as a drop target. The
    // backend would answer 403 anyway; refusing to arm the target keeps
    // the drag from ever looking like it would succeed.
    disabled: !canManage,
    data: { kind: 'folder' as DragKind, folderId: folder.id }
  });

  const handleToggle = () => {
    tree.toggleExpanded(folder.id);
  };

  const handleNavigate = () => {
    if (projectRoutes) {
      router.push(`${projectRoutes.dashboards}?folderId=${encodeURIComponent(folder.id)}`);
    }
  };

  // Inline rename (ai-agent style): when active, the whole row — chevron, icon
  // and name — is replaced by a single input that spans the row width.
  const [isRenaming, setIsRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState(folder.name);
  const editingFolderId = useDashboardTreeStore((state) => state.editingFolderId);
  const setEditingFolderId = useDashboardTreeStore((state) => state.setEditingFolderId);

  useEffect(() => {
    // A folder that was just created opens straight into rename mode, so the
    // placeholder name can be corrected without hunting for the menu.
    if (editingFolderId !== folder.id) return;
    setIsRenaming(true);
    setRenameDraft(folder.name);
  }, [editingFolderId, folder.id, folder.name]);

  const closeRename = () => {
    setIsRenaming(false);
    if (editingFolderId === folder.id) setEditingFolderId(null);
  };

  const commitRename = () => {
    const next = renameDraft.trim();
    if (next && next !== folder.name) {
      void mutations.renameFolder(folder.id, next);
    }
    closeRename();
  };

  return (
    <div ref={droppable.setNodeRef}>
      <div
        className={cn(
          'app-sidebar-item group/node relative flex w-full min-w-0 items-center rounded-md',
          droppable.isOver && 'bg-accent/60 ring-1 ring-primary/40',
          draggable.isDragging && 'opacity-60'
        )}
      >
        {isRenaming ? (
          <div className='border-primary/40 bg-background flex h-8 w-full min-w-0 items-center gap-1.5 rounded-md border px-2.5 shadow-sm focus-within:ring-[2px] focus-within:ring-ring/30'>
            <Input
              ref={focusOnMount}
              value={renameDraft}
              onChange={(event) => setRenameDraft(event.target.value)}
              onBlur={commitRename}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  commitRename();
                }
                if (event.key === 'Escape') {
                  setRenameDraft(folder.name);
                  closeRename();
                }
              }}
              className='h-8 border-0 bg-transparent px-0 text-body shadow-none text-foreground focus-visible:border-transparent focus-visible:shadow-none focus-visible:ring-0 dark:bg-transparent'
              aria-label={t('dashboard.renameFolder')}
            />
          </div>
        ) : (
          <>
            {/* Chevron is its own hit target: clicking the row navigates into
                the folder, only the chevron expands it — the same split the
                Explorer tree uses. */}
            <button
              type='button'
              onClick={handleToggle}
              aria-expanded={isExpanded}
              aria-label={
                isExpanded
                  ? `${t('dashboard.collapse')} ${folder.name}`
                  : `${t('dashboard.expand')} ${folder.name}`
              }
              className='hover:bg-accent/60 ml-1 flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-sm'
            >
              <Icons.chevronRight
                className={cn(
                  'text-muted-foreground size-3.5 shrink-0 transition-transform',
                  isExpanded && 'rotate-90'
                )}
              />
            </button>
            <button
              ref={draggable.setNodeRef}
              type='button'
              className='relative flex w-full min-w-0 cursor-pointer items-center gap-1.5 px-1.5 py-1.5 text-left text-body transition-[padding] duration-150 ease-out group-hover/node:pr-14'
              onClick={handleNavigate}
              // Drag listeners live on the label button only — putting them on
              // the row wrapper would swallow pointer drags inside the inline
              // rename input that renders as a sibling.
              {...draggable.attributes}
              {...draggable.listeners}
            >
              {isExpanded ? (
                <Icons.folderOpen className='text-muted-foreground size-3.5 shrink-0' />
              ) : (
                <Icons.folder className='text-muted-foreground size-3.5 shrink-0' />
              )}
              <span className='truncate'>{folder.name}</span>
              {folder.dashboardCount > 0 && (
                <span className='text-muted-foreground ml-auto text-xs'>
                  {folder.dashboardCount}
                </span>
              )}
            </button>
          </>
        )}
        <FolderActions
          folder={folder}
          canManage={canManage}
          onDelete={async () => {
            await mutations.deleteFolder(folder.id);
          }}
          onCreateSubfolder={async (name) =>
            // No scope to inherit after Batch 3a — the backend defaults to
            // project. Just pass the name and parent.
            mutations.createFolder({ name, parentFolderId: folder.id })
          }
          subtreeStats={subtreeStats}
          canAddSubfolder={canAddSubfolder}
          isRenaming={isRenaming}
          onStartRename={() => {
            setRenameDraft(folder.name);
            setIsRenaming(true);
          }}
        />
      </div>

      {isExpanded && (
        <div className='border-sidebar-border/50 ml-4 border-l py-0.5 pl-1'>
          {childFolders.map((child) => (
            <FolderTreeNode
              key={child.id}
              folder={child}
              childFolderIndex={childFolderIndex}
              foldersById={foldersById}
              allDashboards={allDashboards}
              mutations={mutations}
            />
          ))}
          {dashboards.map((dashboard) => (
            <DashboardLeafNode key={dashboard.id} dashboard={dashboard} mutations={mutations} />
          ))}
          {childFolders.length === 0 && dashboards.length === 0 && (
            <p className='text-muted-foreground px-2 py-1 text-xs'>{t('dashboard.emptyFolder')}</p>
          )}
        </div>
      )}
    </div>
  );
}

function DashboardLeafNode({
  dashboard,
  mutations
}: {
  dashboard: DashboardSummary;
  mutations: ReturnType<typeof useDashboardTreeMutations>;
}) {
  const { t } = useTranslation();
  const router = useRouter();
  const projectRoutes = useWorkspaceRoutes();
  const draggable = useDraggable({
    id: formatDragId({ kind: 'dashboard', id: dashboard.id }),
    data: { kind: 'dashboard' as DragKind, dashboard }
  });
  const handleClick = () => {
    if (projectRoutes) router.push(projectRoutes.dashboard(dashboard.id));
  };
  const [deleteOpen, setDeleteOpen] = useState(false);
  const handleDelete = async () => {
    await mutations.deleteDashboard(dashboard.id);
  };
  const handleMoveToRoot = async () => {
    // Drag-equivalent for touch / imprecise-pointer users: pull the dashboard
    // out of its folder without dragging. No-op if already at root.
    if (dashboard.folderId === null) return;
    await mutations.moveDashboard(dashboard.id, null);
  };

  // Inline rename (same ai-agent pattern as folder rename): while renaming the
  // leaf row is replaced by a single input spanning the row width.
  const [isRenaming, setIsRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState(dashboard.title);
  const handleStartRename = () => {
    setRenameDraft(dashboard.title);
    setIsRenaming(true);
  };
  const handleCancelRename = () => {
    setIsRenaming(false);
    setRenameDraft(dashboard.title);
  };
  const handleCommitRename = () => {
    const next = renameDraft.trim();
    if (next && next !== dashboard.title) {
      void mutations.renameDashboard(dashboard.id, next);
    }
    setIsRenaming(false);
  };
  return (
    <>
      <div className='group/node relative flex items-center'>
        {isRenaming ? (
          <div className='border-primary/40 bg-background flex h-8 w-full min-w-0 items-center gap-1.5 rounded-md border px-2.5 shadow-sm focus-within:ring-[2px] focus-within:ring-ring/30'>
            <Input
              ref={focusOnMount}
              value={renameDraft}
              onChange={(event) => setRenameDraft(event.target.value)}
              onBlur={handleCommitRename}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229)
                  handleCommitRename();
                if (event.key === 'Escape') handleCancelRename();
              }}
              className='h-8 border-0 bg-transparent px-0 text-body shadow-none text-foreground focus-visible:border-transparent focus-visible:shadow-none focus-visible:ring-0 dark:bg-transparent'
              aria-label={t('dashboard.renameDashboard')}
            />
          </div>
        ) : (
          <button
            ref={draggable.setNodeRef}
            type='button'
            onClick={handleClick}
            className={cn(
              'app-sidebar-item group/node relative flex h-8 w-full min-w-0 cursor-pointer items-center rounded-md px-3 text-left text-xs',
              draggable.isDragging && 'opacity-60'
            )}
            {...draggable.attributes}
            {...draggable.listeners}
          >
            <Icons.dashboard className='text-muted-foreground size-3.5 shrink-0' />
            <span className='ml-2 truncate'>
              {dashboard.title || t('dashboard.untitledDashboard')}
            </span>
          </button>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                variant='ghost'
                size='icon'
                className='text-muted-foreground hover:bg-background/95 hover:text-sidebar-accent-foreground absolute right-1 size-6 shrink-0 cursor-pointer opacity-0 transition-[background-color,color,opacity] duration-75 ease-out group-hover/node:opacity-100 focus-visible:opacity-100 pointer-events-none group-hover/node:pointer-events-auto'
                aria-label={t('dashboard.dashboardActions')}
              >
                <Icons.ellipsis className='size-3.5' />
              </Button>
            }
          ></DropdownMenuTrigger>
          <DropdownMenuContent align='end' className='w-44'>
            <DropdownMenuItem
              className='cursor-pointer'
              onClick={(event) => {
                event.stopPropagation();
                handleStartRename();
              }}
            >
              <Icons.edit className='size-3.5' />
              {t('dashboard.rename')}
            </DropdownMenuItem>
            {/* Only meaningful when the dashboard currently lives inside a
          folder — already-root dashboards have nothing to un-file. */}
            {dashboard.folderId !== null && (
              <DropdownMenuItem
                className='cursor-pointer'
                onClick={(event) => {
                  event.stopPropagation();
                  void handleMoveToRoot();
                }}
              >
                <Icons.folderRoot className='size-3.5' />
                {t('dashboard.moveToRoot')}
              </DropdownMenuItem>
            )}
            <DropdownMenuItem
              variant='destructive'
              className='cursor-pointer'
              onClick={(event) => {
                event.stopPropagation();
                setDeleteOpen(true);
              }}
            >
              <Icons.trash className='size-3.5' />
              {t('dashboard.delete')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <ConfirmDeleteDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title={t('dashboard.deleteDashboardConfirm', {
          title: dashboard.title || t('dashboard.untitledDashboard')
        })}
        description={t('dashboard.deleteCannotBeUndone')}
        confirmLabel={t('dashboard.delete')}
        onConfirm={() => void handleDelete()}
      />
    </>
  );
}

// ---------------------------------------------------------------------------
// Root-level loose dashboards (no folder). Rendered flat alongside
// Collections — there is no separate "Unfiled" partition anymore, since
// `folder_id IS NULL` already *is* the root level. The whole area is a drop
// target: dragging a dashboard here un-files it (the new "drop on empty
// space" gesture, replacing the old "drag into Unfiled bucket").
// ---------------------------------------------------------------------------

function RootDashboardsArea({
  dashboards,
  mutations
}: {
  dashboards: DashboardSummary[];
  mutations: ReturnType<typeof useDashboardTreeMutations>;
}) {
  const droppable = useDroppable({
    id: formatDragId({ kind: 'bucket', id: 'unfiled' }),
    // The root area only accepts dashboards. A folder literally cannot be
    // "un-filed" (it has no `folderId=null` semantic), and the API would
    // reject it anyway, so we let the drag provider ignore folder drops.
    data: { kind: 'bucket' as DragKind, bucket: 'unfiled' as const }
  });
  if (dashboards.length === 0) {
    // Still a drop target even when empty, so the "drop on empty space =
    // unfile" gesture keeps working for the last dashboard in a folder.
    return (
      <div
        ref={droppable.setNodeRef}
        className={cn('mt-1 min-h-6', droppable.isOver && 'bg-accent/60 ring-primary/40 ring-1')}
      />
    );
  }
  return (
    // The whole area is the drop zone — not just a header — so un-filing has
    // a comfortably large target below the Collections list.
    <div
      ref={droppable.setNodeRef}
      className={cn('mt-1', droppable.isOver && 'bg-accent/60 ring-primary/40 ring-1')}
    >
      {dashboards.map((dashboard) => (
        <DashboardLeafNode key={dashboard.id} dashboard={dashboard} mutations={mutations} />
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Folder actions (rename / delete / new sub-folder).
// ---------------------------------------------------------------------------

interface FolderActionsProps {
  folder: DashboardFolder;
  canManage: boolean;
  onDelete: () => Promise<void>;
  /** Sub-folders always inherit the parent's scope — see the create form. */
  onCreateSubfolder: (name: string) => Promise<DashboardFolder | null>;
  /**
   * Whole-subtree stats, used to word the delete confirmation. Recursive,
   * because the backend cascades the delete through every level.
   */
  subtreeStats: FolderSubtreeStats;
  /**
   * False when adding a sub-folder would exceed MAX_FOLDER_DEPTH. Computed by
   * the parent (which owns the folder map) and passed down so the "New
   * sub-folder" item can be hidden. Computed generically from the actual depth,
   * so it stays correct if MAX_FOLDER_DEPTH is later raised.
   */
  canAddSubfolder: boolean;
  /** When true the parent row is rendered as an inline rename input (ai-agent style), hiding this menu. */
  isRenaming: boolean;
  /** Open the inline rename field (mirrors clicking the row's Rename menu item). */
  onStartRename: () => void;
}

function FolderActions({
  folder,
  canManage,
  onDelete,
  onCreateSubfolder,
  subtreeStats,
  canAddSubfolder,
  isRenaming,
  onStartRename
}: FolderActionsProps) {
  const { t } = useTranslation();
  const [isCreatingSubfolder, setIsCreatingSubfolder] = useState(false);
  const [newSubfolderName, setNewSubfolderName] = useState('');
  const [deleteOpen, setDeleteOpen] = useState(false);
  const setEditingFolderId = useDashboardTreeStore((state) => state.setEditingFolderId);

  const deleteLines = [t('dashboard.deleteFolderConfirm', { name: folder.name })];
  if (subtreeStats.totalAffectedDashboards > 0) {
    deleteLines.push(
      t('dashboard.folderDashboardsMoved', { count: subtreeStats.totalAffectedDashboards })
    );
  }
  if (subtreeStats.totalDescendantFolders > 0) {
    deleteLines.push(t('dashboard.itAlsoContains', { count: subtreeStats.totalDescendantFolders }));
  }

  // When the parent row is in inline-rename mode, the overflow menu is hidden —
  // the rename field occupies the whole row (ai-agent style).
  if (!canManage || isRenaming) return null;

  if (isCreatingSubfolder) {
    return (
      <div className='border-primary/40 bg-background/95 pointer-events-auto absolute right-1 top-9 z-30 flex w-56 flex-col gap-2 rounded-md border p-2 shadow-md'>
        <Input
          ref={focusOnMount}
          value={newSubfolderName}
          placeholder={t('dashboard.folderNamePlaceholder')}
          onChange={(event) => setNewSubfolderName(event.target.value)}
          className='h-7 text-xs'
          aria-label={t('dashboard.newSubfolderName')}
        />
        {/* No scope picker: after Batch 3a there is a single (project) folder
            type, so a sub-folder is always project-scoped — there is no scope
            to "inherit". */}
        <p className='text-muted-foreground text-xs'>
          {t('dashboard.newFolderUnder', { name: folder.name })}
        </p>
        <div className='flex items-center justify-end gap-1'>
          <Button
            type='button'
            variant='ghost'
            size='sm'
            className='h-6 px-2 text-xs'
            onClick={() => {
              setIsCreatingSubfolder(false);
              setNewSubfolderName('');
            }}
          >
            {t('common.cancel')}
          </Button>
          <Button
            type='button'
            size='sm'
            className='h-6 px-2 text-xs'
            disabled={!newSubfolderName.trim()}
            onClick={async () => {
              const name = newSubfolderName.trim();
              if (!name) return;
              const created = await onCreateSubfolder(name);
              if (created) {
                // Reveal the new child, then hand it straight to the
                // inline rename box.
                useDashboardTreeStore.getState().expand(folder.id);
                useDashboardTreeStore.getState().expand(created.id);
                setEditingFolderId(created.id);
              }
              setIsCreatingSubfolder(false);
              setNewSubfolderName('');
            }}
          >
            {t('dashboard.create')}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <>
      <div className='pointer-events-none absolute inset-y-0 right-0 flex items-center opacity-0 transition-opacity duration-75 ease-out group-hover/node:opacity-100 focus-within:opacity-100'>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                variant='ghost'
                size='icon'
                className='text-muted-foreground hover:bg-background/95 hover:text-sidebar-accent-foreground mr-1 size-6 shrink-0 cursor-pointer opacity-0 transition-[background-color,color,opacity] duration-75 ease-out group-hover/node:opacity-100 focus-visible:opacity-100 aria-expanded:opacity-100 pointer-events-none group-hover/node:pointer-events-auto'
                aria-label={t('dashboard.folderActions')}
              >
                <Icons.ellipsis className='size-3.5' />
              </Button>
            }
          ></DropdownMenuTrigger>
          <DropdownMenuContent align='end' className='w-44'>
            {/* Depth guard (Batch 3a §3): hide "New sub-folder" when adding one
              would exceed MAX_FOLDER_DEPTH. `canAddSubfolder` is computed by the
              parent (which owns the folder map) so this stays a pure presentational
              check. */}
            {canAddSubfolder ? (
              <DropdownMenuItem
                className='cursor-pointer'
                onClick={(event) => {
                  event.stopPropagation();
                  setIsCreatingSubfolder(true);
                  setNewSubfolderName('');
                }}
              >
                <Icons.folderPlus className='size-3.5' />
                {t('dashboard.addFolder')}
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuItem
              className='cursor-pointer'
              onClick={(event) => {
                event.stopPropagation();
                onStartRename();
              }}
            >
              <Icons.edit className='size-3.5' />
              {t('dashboard.rename')}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              variant='destructive'
              className='cursor-pointer'
              onClick={(event) => {
                event.stopPropagation();
                setDeleteOpen(true);
              }}
            >
              <Icons.trash className='size-3.5' />
              {t('dashboard.delete')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <ConfirmDeleteDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title={t('dashboard.deleteFolderConfirm', { name: folder.name })}
        description={
          <>
            {deleteLines.slice(1).map((line, index) => (
              <span key={index} className='block'>
                {line}
              </span>
            ))}
            <span className='block'>{t('dashboard.deleteCannotBeUndone')}</span>
          </>
        }
        confirmLabel={t('dashboard.delete')}
        onConfirm={() => {
          setDeleteOpen(false);
          void onDelete();
        }}
      />
    </>
  );
}

// ---------------------------------------------------------------------------
// New folder affordance at the bottom of the sidebar group.
// Inline input — no Dialog (per Batch 2 spec).
// ---------------------------------------------------------------------------

export function NewFolderAffordance({
  mutations
}: {
  mutations: ReturnType<typeof useDashboardTreeMutations>;
}) {
  const { t } = useTranslation();
  const [isCreating, setIsCreating] = useState(false);
  const [name, setName] = useState('');
  const containerRef = useRef<HTMLDivElement>(null);

  // Click-outside closes the form (equivalent to Cancel) — discarding whatever
  // was typed. Field blur does NOT close it, so tabbing between fields or the
  // Create button's own blur aren't mistaken for a cancel.
  useEffect(() => {
    if (!isCreating) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setIsCreating(false);
        setName('');
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    return () => document.removeEventListener('mousedown', handlePointerDown);
  }, [isCreating]);

  // Rendered inside `SidebarPanel`'s fixed h-12 footer row, side-by-side with
  // "New Dashboard" (via `footerExtra`), so this can't grow the row's own
  // height when creating — the input+Create/Cancel form floats above the
  // row instead, in a small `absolute` popover anchored to this trigger,
  // rather than expanding inline like it used to when this had its own
  // separate pinned row.
  return (
    <div ref={containerRef} className='relative flex-1'>
      <button
        type='button'
        className='hover:bg-sidebar-hover hover:text-sidebar-hover-foreground focus-visible:border-ring focus-visible:ring-[2px] focus-visible:ring-ring/30 flex h-8 w-full cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors outline-none'
        onClick={() => setIsCreating((v) => !v)}
      >
        <Icons.folderPlus className='size-3.5 shrink-0' />
        <span>{t('dashboard.addCollection')}</span>
      </button>

      {isCreating && (
        <div className='bg-popover absolute bottom-full left-0 z-10 mb-1.5 flex w-56 flex-col gap-2 rounded-md border p-2 shadow-lg'>
          <Input
            ref={focusOnMount}
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder={t('dashboard.collectionNamePlaceholder')}
            className='h-7 text-xs'
            aria-label={t('dashboard.newCollectionName')}
          />
          <div className='flex items-center justify-end gap-1'>
            <Button
              type='button'
              variant='ghost'
              size='sm'
              className='h-6 px-2 text-xs'
              onClick={() => {
                setIsCreating(false);
                setName('');
              }}
            >
              {t('common.cancel')}
            </Button>
            <Button
              type='button'
              size='sm'
              className='h-6 px-2 text-xs'
              disabled={!name.trim()}
              onClick={async () => {
                const trimmed = name.trim();
                if (!trimmed) return;
                // Folders are created within the active project context; no
                // resource-visibility scope is sent (the retired `project`
                // scope no longer applies).
                const created = await mutations.createFolder({
                  name: trimmed
                });
                if (created) {
                  // Expand it and drop straight into rename mode so the name
                  // can be fixed without a second interaction.
                  useDashboardTreeStore.getState().expand(created.id);
                  useDashboardTreeStore.getState().setEditingFolderId(created.id);
                }
                setIsCreating(false);
                setName('');
              }}
            >
              {t('dashboard.create')}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
