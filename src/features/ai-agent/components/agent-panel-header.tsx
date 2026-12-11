'use client';

import * as React from 'react';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { Icons } from '@/components/icons';

import { AgentThreadList } from '@/components/layout/agent-header-breadcrumbs';
import { downloadThreadAsMarkdown } from '../utils/export-markdown';
import type { AgentMessage } from '../utils/types';

interface AgentPanelHeaderProps {
  workspaceId: string;
  threadId: string | null;
  title: string;
  onRenameTitle: (nextTitle: string) => void;
  onNewChat: () => void;
  onExpand: () => void;
  onClose: () => void;
  onSelectThread: (threadId: string) => void;
  onDeleteRequest: () => void;
  onShareRequest: () => void;
  messages: AgentMessage[];
}

function HeaderIconButton({
  label,
  onClick,
  disabled,
  children
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type='button'
            variant='ghost'
            size='icon'
            aria-label={label}
            disabled={disabled}
            onClick={onClick}
            className='size-7 shrink-0 text-muted-foreground hover:text-foreground'
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipContent side='bottom'>{label}</TooltipContent>
    </Tooltip>
  );
}

/**
 * Databricks-style panel header (h-9 = 36px): fullscreen expand, a single
 * chat tab (title click renames, x starts a new chat), then new-chat,
 * history, more, and close. No display-mode switcher — side/float/full
 * are unreachable from here; the expand icon opens the full agent page.
 * The model picker lives in the composer action row (same as fullscreen),
 * not in this header.
 */
export function AgentPanelHeader({
  workspaceId,
  threadId,
  title,
  onRenameTitle,
  onNewChat,
  onExpand,
  onClose,
  onSelectThread,
  onDeleteRequest,
  onShareRequest,
  messages
}: AgentPanelHeaderProps) {
  const { t } = useTranslation();
  const [isEditingTitle, setIsEditingTitle] = React.useState(false);
  const [titleDraft, setTitleDraft] = React.useState(title);
  const [isHistoryOpen, setIsHistoryOpen] = React.useState(false);
  const titleInputRef = React.useRef<HTMLInputElement>(null);

  React.useEffect(() => {
    if (!isEditingTitle) setTitleDraft(title);
  }, [title, isEditingTitle]);

  function startEditingTitle() {
    // Editable even before a thread exists (still on "New chat") -- the
    // caller (agent-panel.tsx) holds onto the draft title locally and uses
    // it as the title when the thread actually gets created on first send,
    // instead of always auto-titling from the first prompt.
    setTitleDraft(title === t('agent.newChat') ? '' : title);
    setIsEditingTitle(true);
    window.requestAnimationFrame(() => {
      titleInputRef.current?.focus();
      titleInputRef.current?.select();
    });
  }

  function commitTitle() {
    const next = titleDraft.trim();
    setIsEditingTitle(false);
    if (next && next !== title) onRenameTitle(next);
  }

  async function copyChatId() {
    if (!threadId) return;
    try {
      await navigator.clipboard.writeText(threadId);
      toast.success(t('agent.chatIdCopied'));
    } catch {
      toast.error(t('agent.couldNotCopyChatId'));
    }
  }

  function exportMarkdown() {
    if (!messages.length) {
      toast.error(t('agent.nothingToExport'));
      return;
    }
    downloadThreadAsMarkdown(title, messages);
  }

  return (
    <div
      data-slot='ask-ai-panel-header'
      className='flex h-9 shrink-0 items-center gap-1 border-b px-2'
    >
      <HeaderIconButton label={t('agent.openFullScreen')} onClick={onExpand}>
        <Icons.maximize className='size-4' />
      </HeaderIconButton>

      {/* Chat tab: current thread title (click renames), x starts a new chat. */}
      <div className='bg-muted flex h-7 min-w-0 flex-1 items-center gap-0.5 rounded-md pr-0.5 pl-1.5'>
        {isEditingTitle ? (
          <Input
            ref={titleInputRef}
            value={titleDraft}
            onChange={(event) => setTitleDraft(event.target.value)}
            onBlur={commitTitle}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                event.preventDefault();
                commitTitle();
              } else if (event.key === 'Escape') {
                event.preventDefault();
                setIsEditingTitle(false);
                setTitleDraft(title);
              }
            }}
            placeholder={t('agent.newChat')}
            className='h-6 min-w-0 flex-1 border-0 bg-transparent px-0 text-sm font-medium focus-visible:ring-0'
            aria-label={t('agent.chatTitle')}
          />
        ) : (
          <button
            type='button'
            onClick={startEditingTitle}
            className='min-w-0 flex-1 cursor-text truncate text-left text-sm font-[530] tracking-[-0.04px]'
            aria-label={t('agent.renameChat')}
            title={title || t('agent.newChat')}
          >
            {title || t('agent.newChat')}
          </button>
        )}
        <button
          type='button'
          onClick={onNewChat}
          aria-label={t('agent.startNewChat')}
          title={t('agent.startNewChat')}
          className='text-muted-foreground hover:text-foreground hover:bg-accent flex size-6 shrink-0 items-center justify-center rounded'
        >
          <Icons.close className='size-3.5' />
        </button>
      </div>

      <HeaderIconButton label={t('agent.newChat')} onClick={onNewChat}>
        <Icons.add className='size-4' />
      </HeaderIconButton>

      <Popover open={isHistoryOpen} onOpenChange={setIsHistoryOpen}>
        <PopoverTrigger
          render={
            <Button
              type='button'
              variant='ghost'
              size='icon'
              aria-label={t('agent.chatHistory')}
              className='size-7 shrink-0 text-muted-foreground hover:text-foreground'
            />
          }
        >
          <Icons.clock className='size-4' />
        </PopoverTrigger>
        <PopoverContent side='bottom' align='end' className='w-72 p-1'>
          <AgentThreadList
            workspaceId={workspaceId}
            onNavigate={() => setIsHistoryOpen(false)}
            activeThreadId={threadId}
            onSelectThread={onSelectThread}
          />
        </PopoverContent>
      </Popover>

      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              type='button'
              variant='ghost'
              size='icon'
              aria-label={t('agent.moreOptions')}
              disabled={!threadId}
              className='size-7 shrink-0 text-muted-foreground hover:text-foreground'
            />
          }
        >
          <Icons.ellipsis className='size-4' />
        </DropdownMenuTrigger>
        <DropdownMenuContent align='end' sideOffset={4} className='w-44'>
          <DropdownMenuItem className='cursor-pointer' onClick={() => void copyChatId()}>
            <Icons.copy className='size-3.5' />
            {t('agent.copyChatId')}
          </DropdownMenuItem>
          <DropdownMenuItem className='cursor-pointer' onClick={exportMarkdown}>
            <Icons.download className='size-3.5' />
            {t('agent.exportMarkdown')}
          </DropdownMenuItem>
          <DropdownMenuItem className='cursor-pointer' onClick={onShareRequest}>
            <Icons.share className='size-3.5' />
            {t('agent.share')}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            variant='destructive'
            className='cursor-pointer hover:bg-destructive/10 hover:text-destructive dark:hover:bg-destructive/20'
            onClick={onDeleteRequest}
          >
            <Icons.trash className='size-3.5' />
            {t('agent.delete')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <HeaderIconButton label={t('agent.closeAssistant')} onClick={onClose}>
        <Icons.close className='size-4' />
      </HeaderIconButton>
    </div>
  );
}
