'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Icons } from '@/components/icons';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useMetadataSidebarStore, METADATA_SIDEBAR_WIDTH } from '@/lib/metadata-sidebar-store';
import { PushPanelShell } from '@/components/layout/push-panel-shell';
import { useRouter } from '@/spa/router';

import { MetadataSidebarContent } from '@/features/sql-editor/components/metadata-sidebar-content';
import { EntityTypeIcon } from '@/features/sql-editor/components/explorer-type-icon';

function fullLabel(entity: { database: string; table?: string }): string {
  return entity.table ? `${entity.database}.${entity.table}` : entity.database;
}

export function MetadataSidebar({
  overlay,
  workspaceId
}: {
  overlay: boolean;
  workspaceId: string;
}) {
  const { t } = useTranslation();
  const router = useRouter();
  const isOpen = useMetadataSidebarStore((s) => s.isOpen);
  const entity = useMetadataSidebarStore((s) => s.entity);
  const subTab = useMetadataSidebarStore((s) => s.subTab);
  const close = useMetadataSidebarStore((s) => s.close);

  const expandToFullPage = () => {
    if (!entity) return;
    const params = new URLSearchParams({ database: entity.database });
    if (entity.table) {
      params.set('table', entity.table);
    } else {
      params.set('database', entity.database);
    }
    if (entity.connectionId) params.set('conn', entity.connectionId);
    close();
    router.push(`/w/${workspaceId}/catalog?${params.toString()}`);
  };

  React.useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'i' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        useMetadataSidebarStore.getState().toggle();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  // Esc closes like the X button (sidebar selection clears with it via the
  // isOpen subscription). Skip when another handler already consumed it
  // (menus, dialogs) or when typing.
  React.useEffect(() => {
    if (!isOpen) return;
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || target?.isContentEditable) return;
      event.preventDefault();
      close();
    };
    window.addEventListener('keydown', handleEscape);
    return () => window.removeEventListener('keydown', handleEscape);
  }, [isOpen, close]);

  return (
    <PushPanelShell
      open={isOpen}
      overlay={overlay}
      width={METADATA_SIDEBAR_WIDTH}
      onWidthChange={() => undefined}
      resizable={false}
    >
      {entity ? (
        <div className='flex h-12 shrink-0 items-center gap-2 border-b px-3'>
          <Tooltip>
            <TooltipTrigger
              render={
                <div className='flex min-w-0 flex-1 items-center gap-1.5'>
                  <EntityTypeIcon
                    type={entity.type}
                    isDatabase={!entity.table}
                    className='text-muted-foreground size-4 shrink-0'
                  />
                  {entity.table ? (
                    <>
                      <span className='text-muted-foreground max-w-[45%] truncate text-xs'>
                        {entity.database}
                      </span>
                      <Icons.slash className='text-muted-foreground/60 size-3 shrink-0' />
                      <span className='text-foreground min-w-0 flex-1 truncate text-xs font-medium'>
                        {entity.table}
                      </span>
                    </>
                  ) : (
                    <span className='text-foreground min-w-0 flex-1 truncate text-xs font-medium'>
                      {entity.database}
                    </span>
                  )}
                </div>
              }
            >
              <span className='sr-only'>
                {t('common.showMetadataForAria', { name: fullLabel(entity) })}
              </span>
            </TooltipTrigger>
            <TooltipContent side='bottom' align='start'>
              {fullLabel(entity)}
            </TooltipContent>
          </Tooltip>
          <Button
            type='button'
            variant='ghost'
            size='icon'
            className='shrink-0 cursor-pointer'
            aria-label={t('sqlEditor.expandFullPage')}
            title={t('sqlEditor.expandFullPage')}
            onClick={expandToFullPage}
          >
            <Icons.maximize className='size-4' />
          </Button>
          <Button
            type='button'
            variant='ghost'
            size='icon'
            className='shrink-0'
            aria-label={t('common.closeInfo')}
            onClick={close}
          >
            <Icons.chevronsRight className='size-4' />
          </Button>
        </div>
      ) : (
        <div className='flex h-12 shrink-0 items-center justify-end gap-3 border-b px-4'>
          <Button
            type='button'
            variant='ghost'
            size='icon'
            aria-label={t('common.closeInfo')}
            onClick={close}
          >
            <Icons.chevronsRight className='size-4' />
          </Button>
        </div>
      )}

      <div className='flex min-h-0 flex-1 flex-col overflow-hidden'>
        {entity && (
          <MetadataSidebarContent
            workspaceId={workspaceId}
            database={entity.database}
            table={entity.table}
            type={entity.type}
            initialTab={subTab}
            connectionId={entity.connectionId ?? null}
          />
        )}
      </div>
    </PushPanelShell>
  );
}
