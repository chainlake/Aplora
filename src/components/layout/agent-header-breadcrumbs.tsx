'use client';
import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { useRouter, useSearchParams } from '@/spa/router';
import { agentKeys, agentThreadsQueryOptions } from '@/features/ai-agent/utils/queries';
import { deleteAgentThread, updateAgentThreadTitle } from '@/features/ai-agent/utils/api';
import { Icons } from '@/components/icons';
import { ConfirmDeleteDialog } from '@/components/confirm-delete-dialog';
import { cn } from '@/lib/utils';
import { Input } from '@/components/ui/input';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu';
import type { AgentThreadRecord } from '@/features/ai-agent/utils/api';

/**
 * Popover content for the AI Agent thread switcher.
 * Lists recent conversations, navigates to the selected thread, and
 * exposes per-row rename / delete actions (with a delete confirm) so
 * the user can manage threads directly from the panel header. The unified
 * trigger (page title + chevron) lives in `agent-panel-header.tsx`.
 *
 * The mutations reuse the same `updateAgentThreadTitle` /
 * `deleteAgentThread` API helpers that the full-page thread list in
 * `ai-agent-view.tsx` already calls. We additionally invalidate the
 * threads query key on success so the next popover open reflects the
 * new title / removed row without a manual refresh.
 */
export function AgentThreadList({
  workspaceId,
  onNavigate,
  activeThreadId,
  onSelectThread
}: {
  workspaceId: string;
  onNavigate: () => void;
  /**
   * Overrides which thread id is highlighted as "active". Defaults to the
   * `?thread=` search param, which is only meaningful on the full AI Agent
   * page. The Ask-AI panel (`agent-panel.tsx`) passes its own in-memory
   * threadId here since it never puts the thread id in the URL.
   */
  activeThreadId?: string | null;
  /**
   * Overrides row-click navigation. Defaults to `router.push` to the full
   * AI Agent page (this component's original behavior, used by the header
   * breadcrumbs switcher). The Ask-AI panel passes a handler that loads the
   * thread into the panel in place instead of navigating away from the
   * current page.
   */
  onSelectThread?: (threadId: string) => void;
}) {
  const { t } = useTranslation();
  const router = useRouter();
  const searchParams = useSearchParams();
  const queryClient = useQueryClient();

  const currentThreadId =
    activeThreadId !== undefined ? activeThreadId : searchParams.get('thread');

  const threadsQuery = useQuery({
    ...agentThreadsQueryOptions(workspaceId),
    enabled: Boolean(workspaceId)
  });

  const threads = threadsQuery.data ?? [];

  // Single-row rename state — only one thread is editable at a time, and
  // the draft is tracked locally so the input can be controlled.
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<AgentThreadRecord | null>(null);

  const renameMutation = useMutation({
    mutationFn: (vars: { threadId: string; title: string }) =>
      updateAgentThreadTitle(vars.threadId, vars.title),
    onMutate: async (vars) => {
      await queryClient.cancelQueries({ queryKey: agentKeys.threads(workspaceId) });
      const previous =
        queryClient.getQueryData<AgentThreadRecord[]>(agentKeys.threads(workspaceId)) ?? [];
      queryClient.setQueryData<AgentThreadRecord[]>(agentKeys.threads(workspaceId), (current) =>
        (current ?? []).map((thread) =>
          thread.id === vars.threadId ? { ...thread, title: vars.title } : thread
        )
      );
      return { previous };
    },
    onError: (_error, _vars, context) => {
      if (context?.previous) {
        queryClient.setQueryData(agentKeys.threads(workspaceId), context.previous);
      }
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: agentKeys.threads(workspaceId) });
    }
  });

  const deleteMutation = useMutation({
    mutationFn: (threadId: string) => deleteAgentThread(threadId),
    onMutate: async (threadId) => {
      await queryClient.cancelQueries({ queryKey: agentKeys.threads(workspaceId) });
      const previous =
        queryClient.getQueryData<AgentThreadRecord[]>(agentKeys.threads(workspaceId)) ?? [];
      queryClient.setQueryData<AgentThreadRecord[]>(agentKeys.threads(workspaceId), (current) =>
        (current ?? []).filter((thread) => thread.id !== threadId)
      );
      return { previous };
    },
    onError: (_error, _threadId, context) => {
      if (context?.previous) {
        queryClient.setQueryData(agentKeys.threads(workspaceId), context.previous);
      }
    },
    onSuccess: (_data, threadId) => {
      // If the user just deleted the thread they were currently viewing,
      // bail out of the URL so the page doesn't keep referencing a
      // missing session. Mirrors `ai-agent-view.tsx` behaviour.
      if (currentThreadId === threadId) {
        router.replace(`/w/${encodeURIComponent(workspaceId)}/agent`);
      }
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: agentKeys.threads(workspaceId) });
      void queryClient.invalidateQueries({ queryKey: agentKeys.all });
    }
  });

  function startRename(thread: AgentThreadRecord) {
    setRenamingId(thread.id);
    setRenameDraft(thread.title ?? '');
  }

  function cancelRename() {
    setRenamingId(null);
    setRenameDraft('');
  }

  function commitRename() {
    if (!renamingId) return;
    const next = renameDraft.trim();
    if (next && next !== (threads.find((t) => t.id === renamingId)?.title ?? '')) {
      renameMutation.mutate({ threadId: renamingId, title: next });
    }
    cancelRename();
  }

  function requestDelete(thread: AgentThreadRecord) {
    setDeleteTarget(thread);
  }

  function confirmDeleteTarget() {
    const thread = deleteTarget;
    if (!thread) return;
    setDeleteTarget(null);
    setPendingDeleteId(thread.id);
    deleteMutation.mutate(thread.id, {
      onSettled: () => setPendingDeleteId((current) => (current === thread.id ? null : current))
    });
  }

  return (
    <>
      <div className='max-h-64 overflow-y-auto'>
        <div className='px-2 py-1.5 text-xs font-medium text-muted-foreground'>
          {t('agent.recentConversations')}
        </div>
        {threadsQuery.isLoading ? (
          <div className='flex justify-center py-4'>
            <Icons.spinner className='size-4 animate-spin text-muted-foreground' />
          </div>
        ) : threads.length === 0 ? (
          <div className='px-2 py-4 text-center text-xs text-muted-foreground'>
            {t('agent.noConversationsYet')}
          </div>
        ) : (
          threads.map((thread) => {
            const isActive = thread.id === currentThreadId;
            const isRenaming = renamingId === thread.id;
            const isDeleting = pendingDeleteId === thread.id && deleteMutation.isPending;
            return (
              <ThreadRow
                key={thread.id}
                thread={thread}
                isActive={isActive}
                isRenaming={isRenaming}
                isDeleting={isDeleting}
                renameDraft={isRenaming ? renameDraft : ''}
                onSelect={() => {
                  onNavigate();
                  if (onSelectThread) {
                    onSelectThread(thread.id);
                    return;
                  }
                  router.push(
                    `/w/${encodeURIComponent(workspaceId)}/agent?thread=${encodeURIComponent(thread.id)}`
                  );
                }}
                onStartRename={() => startRename(thread)}
                onRenameDraftChange={setRenameDraft}
                onCommitRename={commitRename}
                onCancelRename={cancelRename}
                onDelete={() => requestDelete(thread)}
              />
            );
          })
        )}
      </div>
      <ConfirmDeleteDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => !open && setDeleteTarget(null)}
        title={t('agent.deleteTitle')}
        description={t('agent.deleteConfirm', {
          title: deleteTarget?.title || t('agent.untitledChat')
        })}
        confirmLabel={t('agent.delete')}
        loadingLabel={t('agent.deleting')}
        loading={deleteMutation.isPending}
        onConfirm={() => confirmDeleteTarget()}
      />
    </>
  );
}

function ThreadRow({
  thread,
  isActive,
  isRenaming,
  isDeleting,
  renameDraft,
  onSelect,
  onStartRename,
  onRenameDraftChange,
  onCommitRename,
  onCancelRename,
  onDelete
}: {
  thread: AgentThreadRecord;
  isActive: boolean;
  isRenaming: boolean;
  isDeleting: boolean;
  renameDraft: string;
  onSelect: () => void;
  onStartRename: () => void;
  onRenameDraftChange: (value: string) => void;
  onCommitRename: () => void;
  onCancelRename: () => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation();
  // Focus the input when we enter rename mode. Mirrors the
  // `focusOnMount` helper in `dashboard-tree-sidebar.tsx` — that
  // helper lives in another file, so we re-implement the request-
  // animation-frame wrapper locally.
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!isRenaming) return;
    const node = inputRef.current;
    if (!node) return;
    const raf = window.requestAnimationFrame(() => {
      node.focus();
      node.select();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [isRenaming]);

  if (isRenaming) {
    return (
      // Matches the fullscreen rail rename editor (thread-list.tsx):
      // h-8, rounded-md, bordered input — one row language everywhere.
      <div className='flex h-8 w-full items-center rounded-md border border-primary/40 bg-background/80 px-2.5 shadow-sm focus-within:ring-[2px] focus-within:ring-ring/30'>
        <Input
          ref={inputRef}
          value={renameDraft}
          onChange={(event) => onRenameDraftChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              event.preventDefault();
              onCommitRename();
            } else if (event.key === 'Escape') {
              event.preventDefault();
              onCancelRename();
            }
          }}
          onBlur={onCommitRename}
          className='h-8 min-w-0 flex-1 border-0 bg-transparent px-0 text-sm shadow-none focus-visible:border-transparent focus-visible:shadow-none focus-visible:ring-0 dark:bg-transparent'
          aria-label={t('agent.renameChatAria')}
        />
      </div>
    );
  }

  return (
    // Matches the fullscreen rail row (thread-list.tsx): h-8 trigger,
    // rounded-md, px-2 — one row language everywhere. Colors stay
    // popover-appropriate; the rail's group headers/pins/search live only
    // in the fullscreen list.
    <div
      className={cn(
        'group flex h-8 w-full min-w-0 cursor-pointer items-center gap-1 rounded-md px-2 text-left text-sm outline-none',
        isActive
          ? 'bg-sidebar-accent text-sidebar-accent-foreground'
          : 'text-foreground hover:bg-sidebar-hover hover:text-sidebar-accent-foreground'
      )}
    >
      <button
        type='button'
        onClick={onSelect}
        className='flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left'
      >
        <span className='truncate'>{thread.title || 'New agent chat'}</span>
        {isActive && <Icons.check className='ml-auto size-3.5 shrink-0' />}
      </button>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <button
              type='button'
              aria-label={t('agent.chatActionsAria')}
              disabled={isDeleting}
              onClick={(event) => event.stopPropagation()}
              className={cn(
                'text-muted-foreground hover:text-foreground inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md opacity-0 transition-opacity group-hover:opacity-100 data-[popup-open]:opacity-100',
                isActive && 'opacity-100'
              )}
            >
              <Icons.ellipsis className='size-3.5' />
            </button>
          }
        />
        <DropdownMenuContent align='end' sideOffset={4} className='min-w-32 overflow-hidden rounded-md border p-1 shadow-md'>
          <DropdownMenuItem
            className='cursor-pointer'
            onClick={(event) => {
              event.stopPropagation();
              onStartRename();
            }}
          >
            <Icons.edit className='size-3.5' />
            Rename
          </DropdownMenuItem>
          <DropdownMenuItem
            variant='destructive'
            className='cursor-pointer hover:bg-destructive/10 hover:text-destructive dark:hover:bg-destructive/20'
            onClick={(event) => {
              event.stopPropagation();
              onDelete();
            }}
          >
            <Icons.trash className='size-3.5' />
            Delete
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
