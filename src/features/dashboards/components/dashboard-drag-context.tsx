'use client';

// The dnd-kit-backed half of dashboard drag-and-drop, split out of
// dashboard-drag-provider.tsx so it can be lazy-loaded (see that file's
// own comment for the full rationale). This file is the ~40KB
// (13KB gzipped) of @dnd-kit/core the original single-file version paid
// on every single page load, project or not -- now it's only requested
// once dashboard-drag-provider.tsx actually needs it (an active project
// exists), which is exactly the same condition that file's own
// pre-existing "no active project -> plain fragment" escape hatch
// already used to skip rendering a DndContext. Splitting the file
// didn't change that logic, just moved the import boundary to line up
// with it.

import {
  DndContext,
  DragOverlay,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent
} from '@dnd-kit/core';
import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';

import { Icons } from '@/components/icons';

import type { DashboardFolder, DashboardSummary } from '../api/types';
import {
  DRAG_ACTIVATION_DISTANCE,
  parseDragId,
  useDashboardTreeData,
  useDashboardTreeMutations,
  type DragId
} from './dashboard-tree-sidebar';
import { isFolderMoveAllowed, MAX_FOLDER_DEPTH } from '../utils/folder-depth';

/** Payload every dashboard/folder draggable attaches via `data`. */
interface DragPayload {
  folder?: DashboardFolder;
  dashboard?: DashboardSummary;
  /** True when the dragged folder already contains at least one sub-folder. */
  hasSubfolders?: boolean;
}

interface ActiveDrag {
  id: DragId;
  label: string;
}

export function DashboardDragContext({
  workspaceId,
  children
}: {
  workspaceId: string;
  children: React.ReactNode;
}) {
  const { t } = useTranslation();
  // Indexes of the folder tree, used to compute real depths for the depth
  // guard below. Shares the same React Query cache as the sidebar, so this
  // does not issue a second request. May be undefined while loading — the
  // guard then falls back to letting the backend decide.
  const { data: treeData } = useDashboardTreeData(workspaceId);

  const mutations = useDashboardTreeMutations({
    workspaceId,
    onDashboardMoved: () => {
      // The optimistic update in `useDashboardTreeMutations` already patched
      // the listing caches; nothing else to do.
    },
    onFolderMoved: () => {
      // Same — cache was already patched.
    }
  });

  const sensors = useSensors(
    useSensor(PointerSensor, {
      // Small threshold so a click that happens to start on a draggable
      // row still fires the row's onClick (the Explorer and Dashboard
      // trees both rely on row click to navigate).
      activationConstraint: { distance: DRAG_ACTIVATION_DISTANCE }
    })
  );

  // DragOverlay content. The shape is purely visual — dnd-kit only cares
  // about the id and the data payload, which live in the draggable hooks.
  const [activeDrag, setActiveDrag] = useState<ActiveDrag | null>(null);

  const handleDragStart = useCallback(
    (event: DragStartEvent) => {
      const id = parseDragId(event.active.id);
      if (!id) return;
      const payload = event.active.data.current as DragPayload | undefined;
      setActiveDrag({
        id,
        label:
          payload?.folder?.name ??
          payload?.dashboard?.title ??
          (id.kind === 'folder' ? t('dashboard.folder') : t('dashboard.untitledDashboard'))
      });
    },
    [t]
  );

  const handleDragEnd = useCallback(
    async (event: DragEndEvent) => {
      setActiveDrag(null);
      const active = parseDragId(event.active.id);
      const over = parseDragId(event.over?.id);
      if (!active || !over) return;

      const payload = event.active.data.current as DragPayload | undefined;

      // "Shared with me" and "My drafts" are fixed, virtual slots — never
      // drop targets. A dashboard dropped on either would be a no-op, so we
      // refuse before any request leaves the client. (My drafts mirrors the
      // shared_with_me guard, Batch 3a §1.3.)
      if (over.kind === 'bucket' && (over.id === 'shared_with_me' || over.id === 'my_drafts')) {
        return;
      }

      // No-op drops: onto itself, or back where the item already lives.
      // Filtering here keeps a stray click from firing a pointless PATCH.
      if (active.kind === 'folder' && over.kind === 'folder') {
        if (active.id === over.id) return;
        if (payload?.folder?.parentFolderId === over.id) return;
      }
      if (active.kind === 'dashboard') {
        const currentFolderId = payload?.dashboard?.folderId ?? null;
        if (over.kind === 'folder' && currentFolderId === over.id) return;
        if (over.kind === 'bucket' && over.id === 'unfiled' && currentFolderId === null) return;
      }

      // Depth guard — mirror the backend's rule exactly so the frontend never
      // lets a move through that the backend would reject (and vice versa).
      // Backend (chainlake-gateway/src/api/dashboard-folders.ts) rejects a
      // folder move when:
      //     newSelfDepth + (subtreeMaxDepth - 1) > MAX_FOLDER_DEPTH
      // where newSelfDepth = targetDepth + 1 and subtreeMaxDepth is the moving
      // folder's own subtree height. That simplifies to:
      //     targetDepth + subtreeMaxDepth > MAX_FOLDER_DEPTH
      // A root target counts as targetDepth 1. When the tree indexes are not
      // yet loaded we can't compute this client-side, so we let the request
      // through and rely on the backend's 400 + rollback.
      if (active.kind === 'folder' && over.kind === 'folder' && treeData) {
        const { foldersById, childFolderIndex } = treeData;
        if (!isFolderMoveAllowed(active.id, over.id, foldersById, childFolderIndex)) {
          toast.error(
            over.id === null
              ? t('dashboard.dragDepthLimit', { depth: MAX_FOLDER_DEPTH })
              : t('dashboard.dragDepthLimitInto', {
                  name: payload?.folder?.name ?? 'that folder',
                  depth: MAX_FOLDER_DEPTH
                })
          );
          return;
        }
      }

      if (active.kind === 'folder' && over.kind === 'folder') {
        // Re-parent the folder. Backend's cycle guard returns 400 on a
        // bad re-parent; the mutation hook toasts + rolls back the cache.
        await mutations.moveFolder(active.id, over.id);
        return;
      }

      if (active.kind === 'dashboard' && over.kind === 'folder') {
        await mutations.moveDashboard(active.id, over.id);
        return;
      }

      if (active.kind === 'dashboard' && over.kind === 'bucket' && over.id === 'unfiled') {
        await mutations.moveDashboard(active.id, null);
        return;
      }

      // Folder → unfiled bucket: not a supported move (folders don't
      // have a "no parent" semantic the way dashboards do; parentFolderId
      // = null is a valid state but dropping a folder here is more
      // likely an accident than a deliberate request, so we ignore it.
    },
    [mutations, treeData, t]
  );

  // A cancelled drag never touched the cache, so there is nothing to undo
  // or refetch — just drop the overlay.
  const handleDragCancel = useCallback(() => {
    setActiveDrag(null);
  }, []);

  return (
    <DndContext
      sensors={sensors}
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
      onDragCancel={handleDragCancel}
    >
      {children}
      <DragOverlay dropAnimation={null}>
        {activeDrag ? <DragPreview drag={activeDrag} /> : null}
      </DragOverlay>
    </DndContext>
  );
}

function DragPreview({ drag }: { drag: ActiveDrag }) {
  if (drag.id.kind === 'bucket') return null;
  const Icon = drag.id.kind === 'folder' ? Icons.folder : Icons.dashboard;
  return (
    <div className='bg-background flex max-w-56 items-center gap-1.5 rounded-md border px-2 py-1.5 text-xs shadow-md'>
      <Icon className='text-muted-foreground size-3.5 shrink-0' />
      <span className='truncate'>{drag.label}</span>
    </div>
  );
}
