'use client';

// Dashboard listing — Batch 1 (folders) + Batch 2 (UI).
//
// Foldered `/w/:workspaceId/dashboards` listing with a breadcrumb +
// folder sub-cards + dashboard grid. Three URL shapes are supported:
//   - `?folderId=<id>`   — dashboards filed under a specific folder
//   - `?folderId=unfiled` — `folder_id IS NULL` bucket
//   - `?view=shared_with_me` — virtual flat list
// The default (`/w/:workspaceId/dashboards` with no params) shows everything in
// the workspace that the caller can see — preserves the original behaviour
// that `overview.tsx`'s "Your dashboards" preview relied on.

import { useDraggable, useDroppable } from '@dnd-kit/core';
import { useQuery } from '@tanstack/react-query';
import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Link from '@/spa/link';
import { useRouter, useSearchParams } from '@/spa/router';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { buttonVariants } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu';
import { Icons } from '@/components/icons';
import { ConfirmDeleteDialog } from '@/components/confirm-delete-dialog';
import { cn } from '@/lib/utils';
import { useWorkspaceRoutes } from '@/features/workspaces/hooks/use-workspace-routes';
import { toast } from 'sonner';

import { useDashboardTreeStore } from '../store/dashboard-tree-store';

import { dashboardListingQueryOptions, type ListingViewKey } from '../api/queries';
import type { DashboardFolder, DashboardSummary } from '../api/types';
import { deleteDashboard, deleteFolder } from '../api/folders-service';
import {
  DRAG_ACTIVATION_DISTANCE,
  formatDragId,
  useDashboardTreeData,
  useDashboardTreeMutations
} from './dashboard-tree-sidebar';
import { userFacingError } from '@/lib/user-error';
import { ErrorState } from '@/components/ui/error-state';

function parseView(searchParams: URLSearchParams): ListingViewKey {
  const view = searchParams.get('view');
  if (view === 'shared_with_me') return { kind: 'shared_with_me' };
  if (view === 'my_drafts') return { kind: 'my_drafts' };
  const folderId = searchParams.get('folderId');
  // `?folderId=unfiled` is a legacy URL (kept for bookmarked links). It maps
  // to the same `root` view as no params — never a separate view.
  if (folderId === 'unfiled') return { kind: 'root' };
  if (folderId) return { kind: 'folder', folderId };
  return { kind: 'root' };
}

/**
 * Ref callback that focuses (and selects) the input on mount. Mirrors
 * the pattern in `dashboard-tree-sidebar.tsx`; the jsx-a11y linter
 * rejects `autoFocus` so this is the project-wide alternative.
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

function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString();
}

interface BreadcrumbSegment {
  label: string;
  /** Where clicking this segment goes. `null` renders it as plain text. */
  target: ListingViewKey | null;
}

/**
 * Builds the full `Dashboards / My folders / Marketing` trail.
 *
 * The parent chain is resolved against the folder list the sidebar tree
 * already loaded, so no extra request is needed. The scope segment
 * ("My folders" / "Project folders") mirrors the sidebar grouping; it is
 * a UI label rather than a real folder, so it is not clickable.
 */
type TFn = (key: string, options?: Record<string, unknown>) => string;

function buildBreadcrumbs(
  view: ListingViewKey,
  foldersById: Map<string, DashboardFolder>,
  t: TFn
): BreadcrumbSegment[] {
  const root: BreadcrumbSegment = {
    label: t('dashboard.title'),
    target: view.kind === 'root' ? null : { kind: 'root' }
  };
  if (view.kind === 'root') return [root];
  if (view.kind === 'shared_with_me') {
    return [root, { label: t('dashboard.sharedWithMe'), target: null }];
  }
  if (view.kind === 'my_drafts') {
    return [root, { label: t('dashboard.myDrafts'), target: null }];
  }

  const chain: DashboardFolder[] = [];
  const seen = new Set<string>();
  let cursor = foldersById.get(view.folderId);
  while (cursor && !seen.has(cursor.id)) {
    // `seen` guards against a cyclic cache. The backend rejects cycles,
    // but an infinite loop here would hard-lock the render.
    seen.add(cursor.id);
    chain.unshift(cursor);
    cursor = cursor.parentFolderId ? foldersById.get(cursor.parentFolderId) : undefined;
  }
  if (chain.length === 0) {
    // Folder id from the URL that we cannot resolve (deleted, or not
    // visible to this user).
    return [root, { label: t('dashboard.unknownFolder'), target: null }];
  }

  // After Batch 5 the root node is a "Collections" grouping, so the breadcrumb
  // root is a neutral "Collections" label rather than the old "My folders" /
  // "Project folders" partition. It is a UI label, not a real folder, so it is
  // not clickable.
  const segments: BreadcrumbSegment[] = [root, { label: t('dashboard.collections'), target: null }];
  chain.forEach((folder, index) => {
    segments.push({
      label: folder.name,
      target: index === chain.length - 1 ? null : { kind: 'folder', folderId: folder.id }
    });
  });
  return segments;
}

export function DashboardListing() {
  const { t } = useTranslation();
  const projectRoutes = useWorkspaceRoutes();
  const workspaceId = projectRoutes?.workspaceId ?? '';
  const router = useRouter();
  const dashboardsHref = projectRoutes?.dashboards ?? '/dashboards';
  const searchParams = useSearchParams();
  const view = parseView(searchParams);

  const { data: treeData } = useDashboardTreeData(workspaceId);
  const mutations = useDashboardTreeMutations({ workspaceId });

  // Pick the right query for the current view. We use a single unified
  // `dashboardListingQueryOptions` so `useQuery` is called
  // unconditionally (rules-of-hooks); the view is encoded in the query
  // key and the queryFn branches internally.
  const listingQuery = useQuery({
    ...dashboardListingQueryOptions(workspaceId, view),
    enabled: Boolean(workspaceId)
  });

  // Sub-folders shown as cards above the grid: the children of the
  // current folder, or every root folder when browsing "All dashboards".
  // The flat views (unfiled / shared with me / my_drafts) have no folder children.
  const subFolders = useMemo(() => {
    if (view.kind === 'folder') return treeData.childFolderIndex.get(view.folderId) ?? [];
    if (view.kind === 'root') return treeData.rootFolders;
    return [];
  }, [view, treeData.childFolderIndex, treeData.rootFolders]);

  const currentFolder =
    view.kind === 'folder' ? treeData.foldersById.get(view.folderId) : undefined;

  const breadcrumbs = buildBreadcrumbs(view, treeData.foldersById, t);

  const navigate = (next: ListingViewKey) => {
    const params = new URLSearchParams();
    if (next.kind === 'root') {
      // no params
    } else if (next.kind === 'shared_with_me') {
      params.set('view', 'shared_with_me');
    } else if (next.kind === 'my_drafts') {
      // Batch 3a §1.3: flat, cross-folder view of the caller's own
      // personal-scope dashboards. Mirrors shared_with_me.
      params.set('view', 'my_drafts');
    } else {
      params.set('folderId', next.folderId);
    }
    const query = params.toString();
    router.push(query ? `${dashboardsHref}?${query}` : dashboardsHref);
  };

  if (!workspaceId) {
    return <div className='text-muted-foreground text-sm'>{t('dashboard.noActiveWorkspace')}</div>;
  }

  const isLoading = listingQuery.isLoading;
  const error = listingQuery.error instanceof Error ? listingQuery.error : null;
  const dashboards = listingQuery.data ?? [];
  const showSubFolders = subFolders.length > 0;
  const isEmpty = !isLoading && !error && dashboards.length === 0 && !showSubFolders;

  return (
    <div className='flex flex-col gap-4'>
      <Breadcrumbs segments={breadcrumbs} onNavigate={navigate} />

      <div className='flex items-center justify-between'>
        <h1 className='text-lg font-semibold'>
          {view.kind === 'shared_with_me'
            ? t('dashboard.sharedWithMe')
            : view.kind === 'my_drafts'
              ? t('dashboard.myDrafts')
              : (currentFolder?.name ?? t('dashboard.title'))}
        </h1>
        <NewFolderButton
          onCreate={async (name) => {
            const created = await mutations.createFolder({
              name,
              // Creating from inside a folder nests the new folder there. No
              // scope field — the backend defaults to project after Batch 3a.
              parentFolderId: view.kind === 'folder' ? view.folderId : undefined
            });
            if (!created) return;
            // Drop the user into the folder they just made, and flag it so
            // the sidebar tree renders it in inline-rename mode — same
            // behaviour as creating from the sidebar itself.
            useDashboardTreeStore.getState().expand(created.id);
            useDashboardTreeStore.getState().setEditingFolderId(created.id);
            navigate({ kind: 'folder', folderId: created.id });
          }}
        />
      </div>

      {isLoading && (
        <div className='grid grid-cols-[repeat(auto-fit,minmax(16rem,1fr))] gap-4'>
          {[0, 1, 2].map((item) => (
            <div key={item} className='bg-muted h-44 animate-pulse rounded-xl' />
          ))}
        </div>
      )}

      {error && <ErrorState error={error} onRetry={() => void listingQuery.refetch()} />}

      {showSubFolders && (
        <div className='grid grid-cols-[repeat(auto-fit,minmax(14rem,1fr))] gap-3'>
          {subFolders.map((folder) => (
            <FolderCard key={folder.id} folder={folder} />
          ))}
        </div>
      )}

      {isEmpty && (
        <div className='border-border/70 bg-card flex min-h-72 flex-col items-center justify-center rounded-2xl border border-dashed p-8 text-center'>
          <div className='bg-muted text-muted-foreground mb-4 flex size-11 items-center justify-center rounded-xl'>
            <Icons.dashboard className='size-5' />
          </div>
          <h2 className='text-base font-semibold'>
            {view.kind === 'shared_with_me'
              ? t('dashboard.nothingSharedWithYou')
              : currentFolder
                ? t('dashboard.noDashboardsInFolder', { name: currentFolder.name })
                : t('dashboard.noDashboardsYet')}
          </h2>
          <p className='text-muted-foreground mt-1 max-w-sm text-sm'>
            {view.kind === 'shared_with_me'
              ? t('dashboard.sharedEmptyDesc')
              : t('dashboard.dashboardsEmptyDesc')}
          </p>
          <Link href={projectRoutes?.agent ?? '/agent'} className={cn(buttonVariants(), 'mt-5')}>
            <Icons.sparkles /> {t('dashboard.openAiAgent')}
          </Link>
        </div>
      )}

      {!isLoading && !error && dashboards.length > 0 && (
        <div className='grid grid-cols-[repeat(auto-fit,minmax(16rem,1fr))] gap-4'>
          {dashboards.map((dashboard) => (
            <DashboardCard key={dashboard.id} dashboard={dashboard} mutations={mutations} />
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------

function Breadcrumbs({
  segments,
  onNavigate
}: {
  segments: BreadcrumbSegment[];
  onNavigate: (target: ListingViewKey) => void;
}) {
  const { t } = useTranslation();
  return (
    <nav
      aria-label={t('dashboard.breadcrumb')}
      className='text-muted-foreground flex items-center gap-1 text-xs'
    >
      {segments.map((segment, index) => {
        const isLast = index === segments.length - 1;
        const target = segment.target;
        return (
          <span key={`${segment.label}-${index}`} className='flex items-center gap-1'>
            {index > 0 && <Icons.chevronRight className='text-muted-foreground/60 size-3' />}
            {target ? (
              <button
                type='button'
                onClick={() => onNavigate(target)}
                className='hover:text-foreground cursor-pointer transition-colors'
              >
                {segment.label}
              </button>
            ) : (
              <span className={cn(isLast && 'text-foreground font-medium')}>{segment.label}</span>
            )}
          </span>
        );
      })}
    </nav>
  );
}

function DashboardCard({
  dashboard,
  mutations
}: {
  dashboard: DashboardSummary;
  mutations: ReturnType<typeof useDashboardTreeMutations>;
}) {
  const { t } = useTranslation();
  const projectRoutes = useWorkspaceRoutes();
  const draggable = useDraggable({
    id: formatDragId({ kind: 'dashboard', id: dashboard.id }),
    data: { kind: 'dashboard' as const, dashboard }
  });
  const listeners = draggable.listeners ?? {};
  // The card is both a link and a drag handle. A pointer-up after a drag
  // still produces a click on the anchor, which would navigate away right
  // as the drop lands — so measure the travel and cancel the navigation
  // when the gesture was a drag.
  const pressOrigin = useRef<{ x: number; y: number } | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);

  // Inline rename (same ai-agent pattern as the sidebar leaf / folder rows):
  // while renaming, the card title is replaced by a single input.
  const [isRenaming, setIsRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState(dashboard.title);
  const handleStartRename = () => {
    setRenameDraft(dashboard.title);
    setMenuOpen(false);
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

  const handleDelete = async () => {
    try {
      await deleteDashboard(dashboard.id);
      toast.success(t('dashboard.dashboardDeleted'));
    } catch (error) {
      const message = userFacingError(error, t('dashboard.unableToDeleteDashboard'));
      toast.error(message);
    }
  };

  return (
    <>
      <Link
        ref={draggable.setNodeRef}
        href={projectRoutes ? projectRoutes.dashboard(dashboard.id) : `/dashboards/${dashboard.id}`}
        className={cn('group relative', draggable.isDragging && 'opacity-60')}
        aria-label={t('dashboard.openDashboard', { title: dashboard.title })}
        {...draggable.attributes}
        {...listeners}
        onPointerDown={(event) => {
          pressOrigin.current = { x: event.clientX, y: event.clientY };
          listeners.onPointerDown?.(event);
        }}
        onClick={(event) => {
          const origin = pressOrigin.current;
          pressOrigin.current = null;
          if (!origin) return;
          const travelled = Math.hypot(event.clientX - origin.x, event.clientY - origin.y);
          if (travelled > DRAG_ACTIVATION_DISTANCE) event.preventDefault();
        }}
      >
        <Card className='h-full transition-colors group-hover:border-border'>
          <CardHeader className='pb-3'>
            <div className='flex items-start justify-between gap-3'>
              <div className='bg-muted text-muted-foreground flex size-9 items-center justify-center rounded-lg'>
                <Icons.dashboard className='size-5' />
              </div>
              <div className='flex items-center gap-1'>
                {dashboard.isPublic ? (
                  <Badge variant='secondary'>
                    <Icons.share className='size-3' /> {t('dashboard.shared')}
                  </Badge>
                ) : (
                  <Badge variant='outline'>{t('dashboard.private')}</Badge>
                )}
                <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
                  <DropdownMenuTrigger
                    render={
                      <Button
                        variant='ghost'
                        size='icon'
                        className='text-muted-foreground hover:bg-accent hover:text-foreground size-6 shrink-0 cursor-pointer'
                        aria-label={t('dashboard.dashboardActions')}
                        // Prevent the card link navigation when opening the menu.
                        onClick={(event) => event.preventDefault()}
                      >
                        <Icons.ellipsis className='size-3.5' />
                      </Button>
                    }
                  ></DropdownMenuTrigger>
                  <DropdownMenuContent align='end' className='w-44'>
                    <DropdownMenuItem
                      className='cursor-pointer'
                      onClick={(event) => {
                        event.preventDefault();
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
                          event.preventDefault();
                          event.stopPropagation();
                          void mutations.moveDashboard(dashboard.id, null);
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
                        event.preventDefault();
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
            </div>
            {isRenaming ? (
              <Input
                ref={focusOnMount}
                value={renameDraft}
                onChange={(event) => setRenameDraft(event.target.value)}
                onBlur={handleCommitRename}
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229)
                    handleCommitRename();
                  if (event.key === 'Escape') handleCancelRename();
                }}
                className='border-primary/40 bg-background mt-3 h-8 text-base shadow-sm dark:bg-transparent'
                aria-label={t('dashboard.renameDashboard')}
              />
            ) : (
              <CardTitle size='resource' className='mt-3'>
                {dashboard.title}
              </CardTitle>
            )}
            <CardDescription>
              {t('dashboard.updated', { date: formatDate(dashboard.updatedAt) })}
            </CardDescription>
          </CardHeader>
          <CardContent className='text-muted-foreground flex items-center gap-2 text-sm'>
            <Icons.chartBar className='size-3.5' />{' '}
            {t('dashboard.chartCount', { count: dashboard.chartCount })}
          </CardContent>
        </Card>
      </Link>
      <ConfirmDeleteDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title={t('dashboard.deleteDashboardConfirm', {
          title: dashboard.title || t('dashboard.untitledDashboard')
        })}
        description={t('dashboard.deleteCannotBeUndone')}
        confirmLabel={t('dashboard.delete')}
        onConfirm={() => {
          setDeleteOpen(false);
          void handleDelete();
        }}
      />
    </>
  );
}

function FolderCard({ folder }: { folder: DashboardFolder }) {
  const { t } = useTranslation();
  const projectRoutes = useWorkspaceRoutes();
  const droppable = useDroppable({
    id: formatDragId({ kind: 'folder', id: folder.id }),
    data: { kind: 'folder' as const, folderId: folder.id }
  });
  const href = projectRoutes
    ? `${projectRoutes.dashboards}?folderId=${encodeURIComponent(folder.id)}`
    : '#';
  const [menuOpen, setMenuOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);

  const deleteLines = [t('dashboard.deleteFolderConfirm', { name: folder.name })];
  if (folder.totalAffectedDashboards > 0) {
    deleteLines.push(
      t('dashboard.folderDashboardsMoved', { count: folder.totalAffectedDashboards })
    );
  }
  if (folder.totalDescendantFolders > 0) {
    deleteLines.push(
      t('dashboard.folderSubfoldersDeleted', { count: folder.totalDescendantFolders })
    );
  }

  const handleDelete = async () => {
    try {
      await deleteFolder(folder.id);
      toast.success(t('dashboard.folderDeleted'));
    } catch (error) {
      const message = userFacingError(error, t('dashboard.unableToDeleteFolder'));
      toast.error(message);
    }
  };

  return (
    <>
      <Link
        ref={droppable.setNodeRef}
        href={href}
        className={cn(
          'group relative block rounded-lg border p-3 transition-colors hover:border-border',
          droppable.isOver && 'border-primary-strong bg-accent/60'
        )}
        data-folder-id={folder.id}
      >
        <div className='flex items-center gap-2'>
          <Icons.folder className='text-muted-foreground size-3.5' />
          <span className='truncate text-sm font-medium'>{folder.name}</span>
          {folder.dashboardCount > 0 && (
            <span className='text-muted-foreground ml-auto text-xs'>{folder.dashboardCount}</span>
          )}
          <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
            <DropdownMenuTrigger
              render={
                <Button
                  variant='ghost'
                  size='icon'
                  className='text-muted-foreground hover:bg-accent hover:text-foreground -mr-1 size-6 shrink-0 cursor-pointer'
                  aria-label={t('dashboard.folderActions')}
                  onClick={(event) => event.preventDefault()}
                >
                  <Icons.ellipsis className='size-3.5' />
                </Button>
              }
            ></DropdownMenuTrigger>
            <DropdownMenuContent align='end' className='w-32'>
              <DropdownMenuItem
                variant='destructive'
                className='cursor-pointer'
                onClick={(event) => {
                  event.preventDefault();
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
        {/* Root-level containers are "Collections"; everything nested under
          them is a plain "Folder". `parentFolderId === null` is the only
          signal we need — no extra field, matching the sidebar's naming. */}
        <p className='text-muted-foreground mt-1 text-xs'>
          {folder.parentFolderId === null ? t('dashboard.collection') : t('dashboard.folder')}
        </p>
      </Link>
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
          void handleDelete();
        }}
      />
    </>
  );
}

/**
 * Inline "New folder" affordance (a button that expands in place — no
 * dialog). On success the folder list is invalidated by the mutation hook
 * and the caller navigates into the new folder to rename it.
 *
 * No scope picker: folders live inside the active project context, so no
 * resource-visibility scope is set when creating one (the retired `project`
 * scope no longer applies).
 */
function NewFolderButton({ onCreate }: { onCreate: (name: string) => Promise<void> }) {
  const { t } = useTranslation();
  const [isCreating, setIsCreating] = useState(false);
  const [name, setName] = useState('');

  const submit = async () => {
    const trimmed = name.trim();
    if (!trimmed) return;
    await onCreate(trimmed);
    setIsCreating(false);
    setName('');
  };

  const cancel = () => {
    setIsCreating(false);
    setName('');
  };

  if (!isCreating) {
    return (
      <button
        type='button'
        className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'cursor-pointer')}
        onClick={() => setIsCreating(true)}
      >
        <Icons.folderPlus className='size-3.5' />
        {t('dashboard.newFolder')}
      </button>
    );
  }
  return (
    <div className='flex items-center gap-2'>
      <Input
        ref={focusOnMount}
        value={name}
        onChange={(event) => setName(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229) void submit();
          if (event.key === 'Escape') cancel();
        }}
        placeholder={t('dashboard.folderNamePlaceholder')}
        className='h-8 w-48 px-2 text-xs'
        aria-label={t('dashboard.newFolderName')}
      />
      <button
        type='button'
        className={cn(buttonVariants({ size: 'sm' }), 'cursor-pointer')}
        disabled={!name.trim()}
        onClick={() => void submit()}
      >
        {t('dashboard.create')}
      </button>
      <button
        type='button'
        className={cn(buttonVariants({ variant: 'ghost', size: 'sm' }), 'cursor-pointer')}
        onClick={cancel}
      >
        {t('common.cancel')}
      </button>
    </div>
  );
}
