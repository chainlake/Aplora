'use client';

import { ComposerPrimitive, useAuiState } from '@assistant-ui/react';
import * as React from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Icons } from '@/components/icons';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@/components/ui/hover-card';
import { FileKindIcon } from './file-kind-icon';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList
} from '@/components/ui/command';
import { TableDrill, useMentionPick, useMentionSources, type PickTarget } from './mention-sources';

/**
 * Unified composer "+" menu (P2): fixed rows — upload new photos/files,
 * then Files / Knowledge / Tables with live counts. Hovering a reference
 * row pops a preview card with the pickable list (same staged-chip flow as
 * the old @ popover); typing `@` keeps working as a send-time resolution.
 * Single entry point, same one-add-context language the Ask AI panel uses
 * (`agent.addContext`).
 */
export function ComposerContextMenu({
  workspaceId,
  threadId
}: {
  workspaceId: string;
  threadId: string | null;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = React.useState(false);
  const sources = useMentionSources({ workspaceId, threadId, enabled: open });
  const pickMention = useMentionPick();
  // Uploading via the menu parks focus in the native file dialog; close
  // the menu as soon as the attachment lands so the composer's
  // focus-return takes over instead of stranding the user behind it.
  const attachmentCount = useAuiState((s) => s.composer.attachments.length);
  const prevCountRef = React.useRef(attachmentCount);
  React.useEffect(() => {
    const prev = prevCountRef.current;
    prevCountRef.current = attachmentCount;
    if (attachmentCount > prev) setOpen(false);
  }, [attachmentCount]);

  const closeAndPick = React.useCallback(
    (label: string, target: PickTarget['target']) =>
      pickMention(label, target, () => setOpen(false)),
    [pickMention]
  );

  // Tooltip wraps the Popover (not the reverse): Base UI 1.6 suppresses a
  // TooltipTrigger nested INSIDE a PopoverTrigger on the same element
  // (hover never opens; real browsers flap open/closed), while a plain
  // Button trigger + an outer Tooltip on a wrapper span works. Disabled
  // while the menu is open so the bubble doesn't cover the menu.
  return (
    <Tooltip>
      <TooltipTrigger render={<span className='inline-flex size-7' />} disabled={open}>
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger
            render={
              <Button
                type='button'
                variant='ghost'
                size='icon'
                className='aui-button-icon aui-composer-add-context composer-ctl-fade text-muted-foreground hover:text-foreground hover:bg-muted size-7 rounded-lg p-1 active:scale-90 pointer-coarse:size-11'
                aria-label={t('agent.addContext')}
              >
                <Icons.add className='size-4' />
              </Button>
            }
          />
          <PopoverContent align='start' side='top' className='w-72 p-1'>
            <ComposerPrimitive.AddAttachment
              render={
                <button
                  type='button'
                  className='hover:bg-muted flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left'
                >
                  <Icons.upload className='size-3.5 shrink-0 text-muted-foreground' />
                  <span className='min-w-0 flex-1 truncate text-sm'>
                    {t('agentV2.menuAddPhotosFiles')}
                  </span>
                </button>
              }
            />
            <div aria-hidden className='mx-1 my-1 h-px bg-border' />
            <MenuHoverRow
              icon={<Icons.page className='size-3.5 shrink-0 text-muted-foreground' />}
              label={t('agentV2.menuFiles')}
              count={sources.filesPending ? null : sources.filesCount}
            >
              <SourceListCard
                items={[...sources.threadFiles, ...sources.recentFiles]}
                onPick={closeAndPick}
              />
            </MenuHoverRow>
            <MenuHoverRow
              icon={<Icons.bookOpen className='size-3.5 shrink-0 text-muted-foreground' />}
              label={t('agentV2.menuKnowledge')}
              count={sources.knowledgePending ? null : sources.knowledgeCount}
            >
              <SourceListCard items={sources.knowledgeDocs} onPick={closeAndPick} />
            </MenuHoverRow>
            <MenuHoverRow
              icon={<Icons.database className='size-3.5 shrink-0 text-muted-foreground' />}
              label={t('agentV2.menuTables')}
              count={sources.tablesPending ? null : sources.tablesCount}
            >
              <div className='p-1'>
                <TableDrill
                  workspaceId={workspaceId}
                  connections={sources.connections}
                  onPick={closeAndPick}
                />
              </div>
            </MenuHoverRow>
          </PopoverContent>
        </Popover>
      </TooltipTrigger>
      <TooltipContent side='bottom'>{t('agent.addContext')}</TooltipContent>
    </Tooltip>
  );
}

function MenuHoverRow({
  icon,
  label,
  count,
  children
}: {
  icon: React.ReactNode;
  label: string;
  count: number | null;
  children: React.ReactNode;
}) {
  return (
    <HoverCard>
      <HoverCardTrigger
        render={
          <button
            type='button'
            className='hover:bg-muted flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left'
          >
            {icon}
            <span className='min-w-0 flex-1 truncate text-sm'>{label}</span>
            <span className='shrink-0 text-dense tabular-nums text-muted-foreground'>
              {count ?? '…'}
            </span>
            <Icons.chevronRight className='size-3.5 shrink-0 text-muted-foreground/60' />
          </button>
        }
      />
      <HoverCardContent side='right' align='start' sideOffset={8} className='w-80 p-0'>
        {children}
      </HoverCardContent>
    </HoverCard>
  );
}

function SourceListCard({
  items,
  onPick
}: {
  items: PickTarget[];
  onPick: (label: string, target: PickTarget['target']) => void;
}) {
  const { t } = useTranslation();
  return (
    <Command label={t('workspace.mention')} className='p-1'>
      <CommandInput placeholder={t('workspace.mentionSearch')} />
      <CommandList className='max-h-64'>
        <CommandEmpty>{t('workspace.mentionEmpty')}</CommandEmpty>
        <CommandGroup>
          {items.map((item) => (
            <CommandItem
              key={`${item.target.type}:${item.label}`}
              value={item.label}
              onSelect={() => onPick(item.label, item.target)}
              className='flex h-7 items-center gap-2'
            >
              <FileKindIcon kind={item.kind} mime={item.mime} />
              <span className='min-w-0 flex-1 truncate text-sm'>{item.label}</span>
              <span className='shrink-0 text-dense text-muted-foreground'>{item.hint}</span>
            </CommandItem>
          ))}
        </CommandGroup>
      </CommandList>
    </Command>
  );
}
