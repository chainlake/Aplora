'use client';

// Icon exception: assistant-ui fork, see DESIGN §2.4

// Gateway-backed thread list.
//
// Row styling, time grouping, and the "..." menu mirror the classic agent
// sidebar: h-8 text-sm rows, Today / Yesterday / Past week / Past 30 days /
// Older groups, Rename + Pin + Delete in the hover menu. Archive/Unarchive are
// intentionally NOT rendered.

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import Link from '@/spa/link';
import { useWorkspaceRoutes } from '@/features/workspaces/hooks/use-workspace-routes';
import {
  ThreadListItemPrimitive,
  ThreadListPrimitive,
  type ExternalStoreThreadListAdapter
} from '@assistant-ui/react';
import { ChevronLeftIcon, PlusIcon } from 'lucide-react';
import { toast } from 'sonner';

import { ThreadListSearch } from '@/components/assistant-ui/elements/thread-list-search.aui';
import { TooltipIconButton } from '@/components/assistant-ui/elements/tooltip-icon-button';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Icons } from '@/components/icons';
import {
  deleteAgentThread,
  updateAgentThreadPin,
  updateAgentThreadTitle,
  type AgentThreadRecord
} from '../utils/api';
import { agentKeys, agentThreadPageQueryOptions, agentThreadsQueryOptions } from '../utils/queries';
import { focusAndSelectInput } from '../utils/helpers';
import { sortThreadsForList } from './thread-list-sort';
import { OFFICIAL_RUNTIME_ENABLED } from './use-official-runtime';
import { userFacingError } from '@/lib/user-error';

export interface GatewayThreadListOptions {
  workspaceId: string;
  activeThreadId: string | null;
  onSelectThread: (threadId: string) => void;
  onNewThread: () => void;
  /** Open the share dialog for a thread (row "..." menu). Omitted surfaces
      keep no Share entry — the agent drawer owns Share in its own header. */
  onShare?: (threadId: string) => void;
  /** Collapse the whole Chats panel (rendered as ‹ at the row end). */
  onCollapse?: () => void;
}

export function groupLabelOf(thread: AgentThreadRecord): string {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const date = new Date(thread.updatedAt);
  const dateOnly = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const diffDays = Math.floor((today.getTime() - dateOnly.getTime()) / 86400000);
  if (diffDays <= 0) return 'Today';
  if (diffDays === 1) return 'Yesterday';
  if (diffDays <= 7) return 'PastWeek';
  if (diffDays <= 30) return 'Past30Days';
  return 'Older';
}

export function groupLabel(label: string, t: (key: string) => string): string {
  if (label === 'Pinned') return t('agentV2.pinnedSection');
  if (label === 'Today') return t('sidebar.today');
  if (label === 'Yesterday') return t('sidebar.yesterday');
  if (label === 'PastWeek') return t('sidebar.pastWeek');
  if (label === 'Past30Days') return t('sidebar.past30Days');
  if (label === 'Older') return t('sidebar.older');
  return label;
}

export function useGatewayThreadList(options: GatewayThreadListOptions) {
  const { workspaceId, activeThreadId, onSelectThread, onNewThread, onCollapse, onShare } = options;
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const threadsQuery = useQuery(agentThreadsQueryOptions(workspaceId));

  const invalidate = React.useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: agentKeys.threads(workspaceId) });
  }, [workspaceId, queryClient]);

  const renameThread = React.useCallback(
    (threadId: string, title: string) => {
      void updateAgentThreadTitle(threadId, title)
        .then(invalidate)
        .catch((cause) => toast.error(userFacingError(cause, t('agent.failedToRename'))));
    },
    [invalidate, workspaceId, t]
  );

  const togglePin = React.useCallback(
    (threadId: string, pinned: boolean) => {
      void updateAgentThreadPin(threadId, pinned)
        .then(invalidate)
        .catch((cause) => toast.error(userFacingError(cause, t('agentV2.pinFailed'))));
    },
    [invalidate, workspaceId, t]
  );

  const removeThread = React.useCallback(
    (threadId: string) => {
      void deleteAgentThread(threadId)
        .then(() => {
          invalidate();
          if (threadId === activeThreadId) onNewThread();
        })
        .catch((cause) => toast.error(userFacingError(cause, t('agent.failedToDelete'))));
    },
    [activeThreadId, invalidate, onNewThread, workspaceId, t]
  );

  const adapter = React.useMemo<ExternalStoreThreadListAdapter>(
    () => ({
      threadId: activeThreadId ?? undefined,
      isLoading: threadsQuery.isLoading,
      threads: sortThreadsForList(threadsQuery.data ?? []).map((thread) => ({
        status: 'regular' as const,
        id: thread.id,
        title: thread.title || t('agent.untitledChat'),
        custom: { pinned: thread.pinned === true }
      })),
      archivedThreads: [],
      onSwitchToNewThread: () => {
        onNewThread();
      },
      onSwitchToThread: (threadId) => {
        onSelectThread(threadId);
      },
      onRename: (threadId, newTitle) => {
        renameThread(threadId, newTitle);
      },
      onUpdateCustom: (threadId, custom) => {
        if (!custom || typeof custom.pinned !== 'boolean') return;
        togglePin(threadId, custom.pinned);
      },
      onDelete: (threadId) => {
        removeThread(threadId);
      }
    }),
    [
      activeThreadId,
      onNewThread,
      onSelectThread,
      removeThread,
      renameThread,
      t,
      threadsQuery.data,
      threadsQuery.isLoading,
      togglePin
    ]
  );

  const listNode = (
    <AuiThreadList
      workspaceId={workspaceId}
      activeThreadId={activeThreadId}
      onTogglePin={togglePin}
      onRename={renameThread}
      onDelete={removeThread}
      onShare={onShare}
      onCollapse={onCollapse}
      onSelectThread={onSelectThread}
      onNewThread={onNewThread}
    />
  );

  return { adapter, listNode, threadsQuery };
}

function AuiThreadList({
  workspaceId,
  activeThreadId,
  onTogglePin,
  onRename,
  onDelete,
  onShare,
  onCollapse,
  onSelectThread,
  onNewThread
}: {
  workspaceId: string;
  activeThreadId: string | null;
  onTogglePin: (threadId: string, pinned: boolean) => void;
  onRename: (threadId: string, title: string) => void;
  onDelete: (threadId: string) => void;
  onShare?: (threadId: string) => void;
  onCollapse?: () => void;
  onSelectThread: (threadId: string) => void;
  onNewThread: () => void;
}) {
  const { t } = useTranslation();
  const [search, setSearch] = React.useState('');
  const [renamingId, setRenamingId] = React.useState<string | null>(null);
  const [renameDraft, setRenameDraft] = React.useState('');

  // Debounced server-side title filter: each keystroke must not fire a page
  // request. The query key follows this value, so clearing the search
  // restores the cached unfiltered pages.
  const [searchQuery, setSearchQuery] = React.useState('');
  React.useEffect(() => {
    const timer = window.setTimeout(() => setSearchQuery(search.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [search]);

  // Rendered rows come from keyset pages (Load more appends), NOT from the
  // runtime adapter's full list: opening the page must not render every row
  // up front. Title filtering already happened server-side via `q`.
  const pagesQuery = useInfiniteQuery(agentThreadPageQueryOptions(workspaceId, searchQuery));
  const allThreads = React.useMemo(
    () => pagesQuery.data?.pages.flatMap((page) => page.threads) ?? [],
    [pagesQuery.data]
  );
  // Display order: group rank, pinned first, recency.
  const sorted = React.useMemo(() => sortThreadsForList(allThreads), [allThreads]);
  const visible = sorted;
  const byId = React.useMemo(
    () => new Map(visible.map((thread) => [thread.id, thread])),
    [visible]
  );
  // Group header lookup: threadId -> label when the row starts its group.
  // `Items` iterates in runtime order, so first-visible-in-group wins.
  // Pinned threads form their own leading section.
  const headerFor = React.useMemo(() => {
    const map = new Map<string, string>();
    let lastLabel: string | null = null;
    for (const thread of visible) {
      const label = thread.pinned === true ? 'Pinned' : groupLabelOf(thread);
      if (label !== lastLabel) {
        map.set(thread.id, label);
        lastLabel = label;
      }
    }
    return map;
  }, [visible]);

  const commitRename = React.useCallback(
    (threadId: string) => {
      const title = renameDraft.trim();
      setRenamingId(null);
      // Bug 1 guard: a no-op rename (opened and dismissed unchanged) skips
      // the PATCH entirely, so updated_at stays put and the row never
      // reorders. The backend has the same guard as a second line of defense.
      if (title && title !== (byId.get(threadId)?.title || '')) onRename(threadId, title);
    },
    [onRename, renameDraft, byId]
  );

  return (
    <div className='aui-thread-list-root flex h-full flex-col gap-1'>
      <div className='flex flex-col gap-1.5 px-1.5'>
        <div className='flex items-center gap-1.5'>
          {OFFICIAL_RUNTIME_ENABLED ? (
            <Button
              variant='ghost'
              onClick={onNewThread}
              className='h-8 min-w-0 flex-1 cursor-pointer justify-start gap-1.5 px-2 text-sm font-normal'
            >
              <PlusIcon className='size-3.5 shrink-0' />
              <span className='truncate'>{t('agentV2.newChat')}</span>
            </Button>
          ) : (
            <ThreadListPrimitive.New asChild>
              <Button
                variant='ghost'
                className='h-8 min-w-0 flex-1 cursor-pointer justify-start gap-1.5 px-2 text-sm font-normal'
              >
                <PlusIcon className='size-3.5 shrink-0' />
                <span className='truncate'>{t('agentV2.newChat')}</span>
              </Button>
            </ThreadListPrimitive.New>
          )}
          {onCollapse && (
            <TooltipIconButton
              tooltip={t('agentV2.toggleHistory')}
              onClick={onCollapse}
              className='shrink-0'
            >
              <ChevronLeftIcon className='size-3.5' />
            </TooltipIconButton>
          )}
        </div>
        <ThreadListSearch
          value={search}
          onValueChange={setSearch}
          placeholder={t('agentV2.searchThreads')}
        />
      </div>
      <div className='aui-thread-list-items flex flex-1 flex-col gap-0.5 overflow-y-auto px-1.5 py-1'>
        {/* Official runtime ignores custom thread lists, so rows render
            from the keyset pages directly instead of runtime Items (which
            would otherwise stay empty and swallow every row). */}
        {OFFICIAL_RUNTIME_ENABLED ? (
          visible.map((thread) => (
            <ThreadRowWithHeader
              key={thread.id}
              thread={thread}
              header={headerFor.get(thread.id) ?? null}
              isActive={thread.id === activeThreadId}
              isRenaming={renamingId === thread.id}
              renameDraft={renameDraft}
              onRenameDraftChange={setRenameDraft}
              onRenameStart={() => {
                setRenamingId(thread.id);
                setRenameDraft(thread.title || '');
              }}
              onRenameCancel={() => setRenamingId(null)}
              onRenameCommit={() => commitRename(thread.id)}
              onTogglePin={() => onTogglePin(thread.id, !(thread.pinned === true))}
              onShare={onShare ? () => onShare(thread.id) : undefined}
              onDelete={() => onDelete(thread.id)}
              onSelect={() => onSelectThread(thread.id)}
              groupLabel={groupLabel}
              t={t}
            />
          ))
        ) : (
          <ThreadListPrimitive.Items>
            {({ threadListItem }) => {
              const thread = byId.get(threadListItem.id);
              if (!thread) return null;
              const header = headerFor.get(thread.id);
              return (
                <ThreadRowWithHeader
                  key={thread.id}
                  thread={thread}
                  header={header ?? null}
                  isActive={thread.id === activeThreadId}
                  isRenaming={renamingId === thread.id}
                  renameDraft={renameDraft}
                  onRenameDraftChange={setRenameDraft}
                  onRenameStart={() => {
                    setRenamingId(thread.id);
                    setRenameDraft(thread.title || '');
                  }}
                  onRenameCancel={() => setRenamingId(null)}
                  onRenameCommit={() => commitRename(thread.id)}
                  onTogglePin={() => onTogglePin(thread.id, !(thread.pinned === true))}
                  onShare={onShare ? () => onShare(thread.id) : undefined}
                  onDelete={() => onDelete(thread.id)}
                  groupLabel={groupLabel}
                  t={t}
                />
              );
            }}
          </ThreadListPrimitive.Items>
        )}
        {!pagesQuery.isLoading && visible.length === 0 && (
          <p className='py-6 text-center text-xs text-muted-foreground'>
            {t('agentV2.noThreadsFound')}
          </p>
        )}
        {pagesQuery.hasNextPage && (
          <div className='flex justify-center px-1.5 py-1'>
            <Button
              variant='ghost'
              size='sm'
              onClick={() => void pagesQuery.fetchNextPage()}
              disabled={pagesQuery.isFetchingNextPage}
              className='h-7 cursor-pointer gap-1.5 text-sm font-normal text-muted-foreground'
            >
              {pagesQuery.isFetchingNextPage && <Icons.spinner className='size-3.5 animate-spin' />}
              {t('agentV2.loadMore')}
            </Button>
          </div>
        )}
        <ViewAllChatsLink />
      </div>
    </div>
  );
}

/**
 * Footer entry into the full-page chat history (`/w/:orgId/chats`).
 * Lives in the rail so the list stays compact while remaining one click
 * away — the page itself reuses the same server search + keyset paging.
 */
function ViewAllChatsLink() {
  const { t } = useTranslation();
  const routes = useWorkspaceRoutes();
  if (!routes) return null;
  return (
    <div className='flex justify-center px-1.5 pt-1 pb-2'>
      <Link
        href={routes.chats}
        className='text-muted-foreground hover:text-foreground inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs font-normal transition-colors'
      >
        {t('agentV2.viewAllChats')}
        <Icons.arrowRight className='size-3.5' />
      </Link>
    </div>
  );
}

/**
 * One history row. Rendered inside `ThreadListPrimitive.Items` so the
 * `Trigger` (switch) keeps runtime selection in sync; the "..." menu
 * (Rename / Pin / Delete) mirrors the v1 sidebar. `onSelect` switches the
 * row to a plain button (official runtime: the runtime thread list is
 * unused, rows render from the keyset pages instead).
 */
const ROW_TRIGGER_CLASS =
  'flex h-8 w-full min-w-0 cursor-pointer items-center text-left outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring focus-visible:-outline-offset-2';

const ROW_TITLE_MASK_CLASS =
  'min-w-0 flex-1 overflow-hidden whitespace-nowrap [mask-image:linear-gradient(to_right,black_0%,black_calc(100%_-_16px),transparent_100%)] [-webkit-mask-image:linear-gradient(to_right,black_0%,black_calc(100%_-_16px),transparent_100%)] group-hover/thread:[mask-image:linear-gradient(to_right,black_0%,black_calc(100%_-_36px),transparent_calc(100%_-_20px))] group-hover/thread:[-webkit-mask-image:linear-gradient(to_right,black_0%,black_calc(100%_-_36px),transparent_calc(100%_-_20px))] group-has-[[data-popup-open]]/thread:[mask-image:linear-gradient(to_right,black_0%,black_calc(100%_-_36px),transparent_calc(100%_-_20px))] group-has-[[data-popup-open]]/thread:[-webkit-mask-image:linear-gradient(to_right,black_0%,black_calc(100%_-_36px),transparent_calc(100%_-_20px))]';

type ThreadRowProps = {
  thread: AgentThreadRecord;
  isActive: boolean;
  isRenaming: boolean;
  renameDraft: string;
  onRenameDraftChange: (value: string) => void;
  onRenameStart: () => void;
  onRenameCancel: () => void;
  onRenameCommit: () => void;
  onTogglePin: () => void;
  onDelete: () => void;
  /** Share dialog entry (row "..." menu). Omitted = no Share item. */
  onShare?: () => void;
  /** Plain-button switch (official runtime); omitted = runtime Trigger (legacy). */
  onSelect?: () => void;
};

function ThreadRowWithHeader({
  thread,
  header,
  groupLabel,
  t,
  ...row
}: ThreadRowProps & {
  header: string | null;
  groupLabel: (label: string, t: (key: string) => string) => string;
  t: (key: string) => string;
}) {
  return (
    <React.Fragment>
      {header ? (
        // Group label: medium weight at the small size token in solid
        // muted-foreground — the same tone as the composer placeholder
        // (P1-1 contrast fix: translucent muted text measured ~3.2:1,
        // below AA for real text), so it reads in both light and dark
        // mode. `text-xs` compiles to `var(--text-xs)`; `font-medium`
        // to `var(--font-weight-medium)` (formerly semibold,
        // which read too heavy next to the rows). Generous top padding
        // keeps each section as its own group; first header stays tight
        // under the search field.
        <p className='px-2 pt-4 pb-1 text-xs font-medium text-muted-foreground first:pt-2'>
          {groupLabel(header, t)}
        </p>
      ) : null}
      <ThreadRow thread={thread} {...row} />
    </React.Fragment>
  );
}

function ThreadRow({
  thread,
  isActive,
  isRenaming,
  renameDraft,
  onRenameDraftChange,
  onRenameStart,
  onRenameCancel,
  onRenameCommit,
  onTogglePin,
  onDelete,
  onShare,
  onSelect
}: ThreadRowProps) {
  const { t } = useTranslation();
  const pinned = thread.pinned === true;

  if (isRenaming) {
    return (
      <div>
        <div className='flex h-8 w-full items-center rounded-md border border-primary/40 bg-background/80 px-2.5 shadow-sm focus-within:ring-[2px] focus-within:ring-ring/30'>
          <Input
            ref={focusAndSelectInput}
            value={renameDraft}
            onChange={(event) => onRenameDraftChange(event.target.value)}
            onBlur={onRenameCommit}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                event.preventDefault();
                onRenameCommit();
              }
              if (event.key === 'Escape') {
                event.preventDefault();
                onRenameCancel();
              }
            }}
            className='h-8 min-w-0 flex-1 border-0 bg-transparent px-0 text-sm shadow-none focus-visible:border-transparent focus-visible:shadow-none focus-visible:ring-0 md:text-sm dark:bg-transparent'
            aria-label={t('agent.renameChatAria')}
          />
        </div>
      </div>
    );
  }

  return (
    <div
      // Row contract (same as dashboard-tree-sidebar): `app-sidebar-item`
      // lives on the WRAPPER so hovering the "..." menu button (a sibling
      // overlay, not part of the switch trigger) keeps the row highlighted.
      // `has-data-[popup-open]` holds the hover tint while the menu is open
      // even after the pointer moves onto the portal menu (official
      // `has-data-[state=open]` pattern); active rows keep their accent bg.
      className='app-sidebar-item group/thread relative flex w-full min-w-0 cursor-pointer items-center rounded-md px-2 text-left text-sm outline-none has-data-[popup-open]:not-data-[active=true]:bg-(--sidebar-hover)'
      data-active={isActive ? 'true' : undefined}
    >
      {/* Height lives on the trigger itself (h-8, like before) instead of
          h-full on a fixed-height wrapper — the wrapper sizes from content,
          so the row can never collapse to text height. */}
      {onSelect ? (
        <button
          type='button'
          onClick={onSelect}
          data-thread-id={thread.id}
          title={thread.title || t('sidebar.newAgentChat')}
          aria-current={isActive ? 'page' : undefined}
          className={ROW_TRIGGER_CLASS}
        >
          {pinned && <Icons.pin className='mr-1 size-3.5 shrink-0 text-muted-foreground' />}
          <span className={ROW_TITLE_MASK_CLASS}>{thread.title || t('agent.untitledChat')}</span>
        </button>
      ) : (
        <ThreadListItemPrimitive.Trigger
          data-thread-id={thread.id}
          title={thread.title || t('sidebar.newAgentChat')}
          aria-current={isActive ? 'page' : undefined}
          className={ROW_TRIGGER_CLASS}
        >
          {pinned && <Icons.pin className='mr-1 size-3.5 shrink-0 text-muted-foreground' />}
          <span className={ROW_TITLE_MASK_CLASS}>
            <ThreadListItemPrimitive.Title />
          </span>
        </ThreadListItemPrimitive.Trigger>
      )}
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <button
              type='button'
              aria-label={t('agent.chatActionsAria')}
              className='text-muted-foreground hover:bg-foreground/10 hover:text-accent-foreground absolute top-1 right-1 flex size-6 cursor-pointer items-center justify-center rounded-md opacity-0 transition-[background-color,color,opacity] duration-75 ease-out group-hover/thread:opacity-100 group-has-[[data-popup-open]]/thread:opacity-100 focus-visible:opacity-100 data-[popup-open]:bg-foreground/10 data-[popup-open]:opacity-100 pointer-events-none group-hover/thread:pointer-events-auto group-has-[[data-popup-open]]/thread:pointer-events-auto focus-visible:pointer-events-auto'
            />
          }
        >
          <Icons.ellipsis className='size-3.5' />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align='end'
          sideOffset={6}
          className='min-w-32 overflow-hidden rounded-md border p-1 shadow-md'
        >
          <DropdownMenuItem className='cursor-pointer' onClick={onRenameStart}>
            <Icons.edit className='size-3.5' /> {t('sidebar.rename')}
          </DropdownMenuItem>
          <DropdownMenuItem className='cursor-pointer' onClick={onTogglePin}>
            {pinned ? <Icons.unpin className='size-3.5' /> : <Icons.pin className='size-3.5' />}
            {pinned ? t('agentV2.unpinThread') : t('agentV2.pinThread')}
          </DropdownMenuItem>
          {onShare && (
            <DropdownMenuItem className='cursor-pointer' onClick={onShare}>
              <Icons.share className='size-3.5' /> {t('agent.share')}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem variant='destructive' className='cursor-pointer' onClick={onDelete}>
            <Icons.trash className='size-3.5' /> {t('sidebar.delete')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
