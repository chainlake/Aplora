'use client';

/**
 * Full-page chat history (opencode sessions-view parity): searchable,
 * grouped, paginated thread list reusing the rail's data layer
 * (server-side `q` filter + keyset pages). Each row shows the preview
 * snippet and message count the gateway list endpoint now returns, plus
 * a running indicator for the active streaming thread.
 *
 * Reached from the history rail's "View all" link and by direct URL
 * (`/w/:orgId/chats`). No primary-rail entry — it stays part of the
 * AI Agent surface.
 */

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';

import { useRouter } from '@/spa/router';
import { useWorkspaceRoutes } from '@/features/workspaces/hooks/use-workspace-routes';
import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu';
import { ConfirmDeleteDialog } from '@/components/confirm-delete-dialog';
import { ThreadListSearch } from '@/components/assistant-ui/elements/thread-list-search.aui';
import { groupLabel, groupLabelOf } from '@/features/ai-agent/aui/thread-list';
import { sortThreadsForList } from '@/features/ai-agent/aui/thread-list-sort';
import { agentKeys, agentThreadPageQueryOptions } from '@/features/ai-agent/utils/queries';
import {
  deleteAgentThread,
  updateAgentThreadPin,
  updateAgentThreadTitle,
  type AgentThreadRecord
} from '@/features/ai-agent/utils/api';
import { useAgentRuntimeStore } from '@/features/ai-agent/utils/agent-runtime-store';
import { useAgentSessionStore } from '@/features/ai-agent/utils/agent-session-store';
import { userFacingError } from '@/lib/user-error';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';

function relativeTime(value: string, locale: string): string {
  const then = new Date(value).getTime();
  if (!Number.isFinite(then)) return value;
  const seconds = Math.round((then - Date.now()) / 1000);
  const abs = Math.abs(seconds);
  const format = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
  if (abs < 60) return format.format(seconds, 'second');
  const minutes = Math.round(seconds / 60);
  if (Math.abs(minutes) < 60) return format.format(minutes, 'minute');
  const hours = Math.round(minutes / 60);
  if (Math.abs(hours) < 24) return format.format(hours, 'hour');
  const days = Math.round(hours / 24);
  if (Math.abs(days) < 7) return format.format(days, 'day');
  const weeks = Math.round(days / 7);
  if (Math.abs(weeks) < 5) return format.format(weeks, 'week');
  const months = Math.round(days / 30);
  if (Math.abs(months) < 12) return format.format(months, 'month');
  return format.format(Math.round(days / 365), 'year');
}

function SessionRow({
  thread,
  isActive,
  isRunning,
  locale,
  onSelect,
  onTogglePin,
  onRename,
  onDelete
}: {
  thread: AgentThreadRecord;
  isActive: boolean;
  isRunning: boolean;
  locale: string;
  onSelect: () => void;
  onTogglePin: () => void;
  onRename: (title: string) => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation();
  const [isEditing, setIsEditing] = React.useState(false);
  const [draft, setDraft] = React.useState(thread.title ?? '');
  const inputRef = React.useRef<HTMLInputElement>(null);

  React.useEffect(() => {
    if (!isEditing) setDraft(thread.title ?? '');
  }, [thread.title, isEditing]);

  React.useEffect(() => {
    // Focus + select on rename entry (requestAnimationFrame mirror of the
    // rail's focusAndSelectInput helper — no autoFocus attribute).
    if (!isEditing) return;
    const frame = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [isEditing]);

  function commit() {
    setIsEditing(false);
    const next = draft.trim();
    if (next && next !== (thread.title ?? '')) onRename(next);
  }

  if (isEditing) {
    return (
      <div className='flex h-10 w-full items-center rounded-lg border border-primary/40 bg-card px-2.5 shadow-sm focus-within:ring-[2px] focus-within:ring-ring/30'>
        <Input
          ref={inputRef}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              event.preventDefault();
              commit();
            } else if (event.key === 'Escape') {
              event.preventDefault();
              setIsEditing(false);
              setDraft(thread.title ?? '');
            }
          }}
          className='h-9 min-w-0 flex-1 border-0 bg-transparent px-0 text-sm shadow-none focus-visible:border-transparent focus-visible:shadow-none focus-visible:ring-0 dark:bg-transparent'
          aria-label={t('agent.renameChatAria')}
        />
      </div>
    );
  }

  return (
    <div
      className={cn(
        'group/row relative flex min-h-16 w-full cursor-pointer items-center gap-3 rounded-lg border px-3 py-2 text-left outline-none transition-colors',
        isActive
          ? 'border-primary/30 bg-sidebar-accent text-sidebar-accent-foreground'
          : 'border-border/60 bg-card text-foreground hover:border-border hover:bg-muted/40'
      )}
      onClick={onSelect}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        onSelect();
      }}
      tabIndex={0}
      role='button'
      aria-label={thread.title || t('agent.untitledChat')}
      aria-current={isActive ? 'true' : undefined}
    >
      <span className='flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground'>
        <Icons.sparkles className='size-4' />
      </span>
      <span className='flex min-w-0 flex-1 flex-col gap-0.5'>
        <span className='flex min-w-0 items-center gap-2'>
          <span className='min-w-0 flex-1 truncate text-sm font-medium'>
            {thread.title || t('agent.untitledChat')}
          </span>
          {isRunning ? (
            <span className='flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground'>
              <span className='size-1.5 animate-pulse rounded-full bg-green-500' aria-hidden />
              {t('agent.running')}
            </span>
          ) : null}
        </span>
        {thread.preview ? (
          <span className='text-muted-foreground block truncate text-xs'>{thread.preview}</span>
        ) : null}
        <span className='text-muted-foreground/80 flex items-center gap-1.5 text-xs tabular-nums'>
          <span title={new Date(thread.updatedAt).toLocaleString(locale)}>
            {relativeTime(thread.updatedAt, locale)}
          </span>
          {typeof thread.messageCount === 'number' ? (
            <>
              <span aria-hidden>·</span>
              <span>{t('agentV2.messageCount', { count: thread.messageCount })}</span>
            </>
          ) : null}
        </span>
      </span>
      <button
        type='button'
        aria-label={thread.pinned ? t('agentV2.unpinThread') : t('agentV2.pinThread')}
        aria-pressed={!!thread.pinned}
        onClick={(event) => {
          event.stopPropagation();
          onTogglePin();
        }}
        className={cn(
          'text-muted-foreground hover:text-foreground flex size-7 shrink-0 items-center justify-center rounded-md transition-opacity',
          thread.pinned
            ? 'opacity-100'
            : 'opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100'
        )}
      >
        <Icons.pin className={cn('size-3.5', thread.pinned && 'fill-current')} />
      </button>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <button
              type='button'
              aria-label={t('agent.chatActionsAria')}
              onClick={(event) => event.stopPropagation()}
              className='text-muted-foreground hover:text-foreground inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md opacity-0 transition-opacity group-hover/row:opacity-100 data-[popup-open]:opacity-100 focus-visible:opacity-100'
            />
          }
        >
          <Icons.ellipsis className='size-4' />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align='end'
          sideOffset={4}
          className='min-w-32 overflow-hidden rounded-md border p-1 shadow-md'
        >
          <DropdownMenuItem
            className='cursor-pointer'
            onClick={() => {
              setDraft(thread.title ?? '');
              setIsEditing(true);
            }}
          >
            <Icons.edit className='size-3.5' />
            {t('agent.renameChat')}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            variant='destructive'
            className='cursor-pointer hover:bg-destructive/10 hover:text-destructive dark:hover:bg-destructive/20'
            onClick={onDelete}
          >
            <Icons.trash className='size-3.5' />
            {t('agent.delete')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

export default function AgentSessionsPage() {
  const { t, i18n } = useTranslation();
  const router = useRouter();
  const routes = useWorkspaceRoutes();
  const workspaceId = routes?.workspaceId ?? '';
  const agentUrl = routes?.agent ?? '/agent';
  const queryClient = useQueryClient();

  const activeThreadId = useAgentSessionStore((s) => s.activeThreadId);
  const selectThreadStore = useAgentSessionStore((s) => s.selectThread);
  const newThreadStore = useAgentSessionStore((s) => s.newThread);
  const isRunning = useAgentRuntimeStore((s) => s.isRunning);

  const [search, setSearch] = React.useState('');
  const [searchQuery, setSearchQuery] = React.useState('');
  React.useEffect(() => {
    const timer = window.setTimeout(() => setSearchQuery(search.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [search]);

  const pagesQuery = useInfiniteQuery(agentThreadPageQueryOptions(workspaceId, searchQuery));
  const allThreads = React.useMemo(
    () => pagesQuery.data?.pages.flatMap((page) => page.threads) ?? [],
    [pagesQuery.data]
  );
  const sorted = React.useMemo(() => sortThreadsForList(allThreads), [allThreads]);
  const groups = React.useMemo(() => {
    const ordered: Array<{ key: string; threads: AgentThreadRecord[] }> = [];
    const byKey = new Map<string, AgentThreadRecord[]>();
    for (const thread of sorted) {
      const key = thread.pinned === true ? 'Pinned' : groupLabelOf(thread);
      let bucket = byKey.get(key);
      if (!bucket) {
        bucket = [];
        byKey.set(key, bucket);
        ordered.push({ key, threads: bucket });
      }
      bucket.push(thread);
    }
    return ordered;
  }, [sorted]);

  const invalidate = React.useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: agentKeys.threads(workspaceId) });
  }, [workspaceId, queryClient]);

  const handleSelect = React.useCallback(
    (id: string) => {
      selectThreadStore(id);
      router.push(`${agentUrl}?thread=${encodeURIComponent(id)}`);
    },
    [selectThreadStore, router, agentUrl]
  );
  const handleNew = React.useCallback(() => {
    newThreadStore();
    router.push(agentUrl);
  }, [newThreadStore, router, agentUrl]);

  const [deleteTarget, setDeleteTarget] = React.useState<AgentThreadRecord | null>(null);
  const [isDeleting, setIsDeleting] = React.useState(false);
  const [deleteError, setDeleteError] = React.useState<string | null>(null);

  async function confirmDelete() {
    if (!deleteTarget || isDeleting) return;
    setIsDeleting(true);
    setDeleteError(null);
    try {
      await deleteAgentThread(deleteTarget.id);
      if (deleteTarget.id === activeThreadId) newThreadStore();
      invalidate();
      setDeleteTarget(null);
    } catch (cause) {
      setDeleteError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setIsDeleting(false);
    }
  }

  return (
    <div className='mx-auto flex h-full w-full max-w-3xl flex-col gap-4 overflow-y-auto px-4 py-6 md:px-6'>
      <div className='flex items-center gap-3'>
        <div className='min-w-0 flex-1'>
          <h1 className='truncate text-xl font-semibold tracking-tight'>{t('sidebar.chats')}</h1>
          <p className='text-muted-foreground mt-0.5 text-sm'>{t('agentV2.chatsSubtitle')}</p>
        </div>
        <Button onClick={handleNew} className='shrink-0 gap-1.5'>
          <Icons.add className='size-4' />
          {t('agent.newChat')}
        </Button>
      </div>
      <ThreadListSearch
        value={search}
        onValueChange={setSearch}
        placeholder={t('agentV2.searchThreads')}
      />
      {pagesQuery.isPending ? (
        <div className='flex flex-col gap-2' aria-label={t('common.loading')}>
          {[0, 1, 2].map((skeleton) => (
            <div key={skeleton} className='bg-muted h-[76px] animate-pulse rounded-lg' />
          ))}
        </div>
      ) : sorted.length === 0 ? (
        <p className='py-16 text-center text-sm text-muted-foreground'>
          {t('agentV2.noThreadsFound')}
        </p>
      ) : (
        groups.map((group) => (
          <section key={group.key} aria-label={groupLabel(group.key, t)}>
            <h2 className='text-muted-foreground px-1 pt-2 pb-1 text-xs font-medium tracking-wide uppercase first:pt-0'>
              {groupLabel(group.key, t)}
            </h2>
            <div className='flex flex-col gap-2'>
              {group.threads.map((thread) => (
                <SessionRow
                  key={thread.id}
                  thread={thread}
                  isActive={thread.id === activeThreadId}
                  isRunning={thread.id === activeThreadId && isRunning}
                  locale={i18n.language}
                  onSelect={() => handleSelect(thread.id)}
                  onTogglePin={() => {
                    void updateAgentThreadPin(thread.id, !(thread.pinned === true))
                      .then(invalidate)
                      .catch((cause) =>
                        toast.error(userFacingError(cause, t('agentV2.pinFailed')))
                      );
                  }}
                  onRename={(title) => {
                    void updateAgentThreadTitle(thread.id, title)
                      .then(invalidate)
                      .catch((cause) =>
                        toast.error(userFacingError(cause, t('agent.failedToRename')))
                      );
                  }}
                  onDelete={() => setDeleteTarget(thread)}
                />
              ))}
            </div>
          </section>
        ))
      )}
      {pagesQuery.hasNextPage ? (
        <div className='flex justify-center pb-4'>
          <Button
            variant='ghost'
            size='sm'
            onClick={() => void pagesQuery.fetchNextPage()}
            disabled={pagesQuery.isFetchingNextPage}
          >
            {t('agentV2.loadMore')}
          </Button>
        </div>
      ) : null}
      <ConfirmDeleteDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && !isDeleting) {
            setDeleteTarget(null);
            setDeleteError(null);
          }
        }}
        onClosed={() => setDeleteError(null)}
        onConfirm={() => void confirmDelete()}
        title={t('agentV2.deleteThreadTitle')}
        description={
          deleteTarget?.title
            ? t('agentV2.deleteThreadDescription', { title: deleteTarget.title })
            : undefined
        }
        confirmLabel={t('agent.delete')}
        loading={isDeleting}
        error={deleteError ?? undefined}
      />
    </div>
  );
}
