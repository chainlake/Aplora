'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';

import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { useResizablePanel } from '@/lib/use-resizable-panel';
import { useBreakpoint } from '@/hooks/use-breakpoint';

import { CatalogTree, type CatalogSelection, type CatalogTypeFilter } from './catalog-tree';
import type { QuickAccessEntry } from '../lib/catalog-quick-access';

/**
 * Catalog navigation panel — the left pane, laid out exactly like the AI
 * Agent's chat-history rail: a borderless positioning `aside`, an inner
 * content div carrying the single `border-r` divider, and the same ±6px
 * drag-to-resize hotzone. Collapse is persisted; on phone/tablet the panel
 * becomes a Tier2-style overlay drawer with a dismiss backdrop.
 */

const PANEL_WIDTH_KEY = 'chainlake.catalog-nav-width';
const PANEL_COLLAPSED_KEY = 'chainlake.catalog-nav-collapsed';

const TYPE_FILTERS: Array<{
  id: CatalogTypeFilter;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'all', icon: Icons.gridView },
  { id: 'table', icon: Icons.table },
  { id: 'model', icon: Icons.box },
  { id: 'volume', icon: Icons.inbox }
];

export function CatalogNavPanel({
  workspaceId,
  workspaceName,
  search,
  onSearchChange,
  typeFilter,
  onTypeFilterChange,
  selection,
  favorites,
  recent,
  onSelect,
  onRefresh,
  onNewFolder,
  refreshing
}: {
  workspaceId: string;
  workspaceName: string;
  search: string;
  onSearchChange: (value: string) => void;
  typeFilter: CatalogTypeFilter;
  onTypeFilterChange: (filter: CatalogTypeFilter) => void;
  selection: CatalogSelection | null;
  favorites: QuickAccessEntry[];
  recent: QuickAccessEntry[];
  onSelect: (selection: CatalogSelection) => void;
  onRefresh: () => void;
  onNewFolder: () => void;
  refreshing: boolean;
}) {
  const { t } = useTranslation();
  const { isPhone, isTablet } = useBreakpoint();
  const isNarrow = isPhone || isTablet;
  // Narrow viewports render this panel as an overlay drawer: start
  // collapsed there (unless the user explicitly expanded it before) so the
  // drawer never covers the content on entry. Mirrors the Tier2
  // auto-collapse on narrow viewports in app-sidebar.tsx. The narrow cut
  // matches useBreakpoint (tablet + phone, <1024px).
  const [collapsed, setCollapsed] = React.useState(() => {
    try {
      const stored = window.localStorage.getItem(PANEL_COLLAPSED_KEY);
      if (stored === '1') return true;
      if (stored === '0') return false;
    } catch {
      /* storage unavailable */
    }
    return window.matchMedia('(max-width: 1023.5px)').matches;
  });
  const resize = useResizablePanel({
    min: 240,
    max: 480,
    storageKey: PANEL_WIDTH_KEY,
    side: 'left',
    defaultWidth: 300
  });
  const [resizing, setResizing] = React.useState(false);
  const resizingRef = React.useRef(false);

  function toggleCollapsed() {
    setCollapsed((current) => {
      try {
        window.localStorage.setItem(PANEL_COLLAPSED_KEY, current ? '0' : '1');
      } catch {
        /* storage unavailable */
      }
      return !current;
    });
  }

  function handleResizeStart() {
    resizingRef.current = true;
    setResizing(true);
    resize.beginResize();
  }

  React.useEffect(() => {
    const onPointerUp = () => {
      if (!resizingRef.current) return;
      resizingRef.current = false;
      setResizing(false);
    };
    window.addEventListener('pointerup', onPointerUp);
    return () => window.removeEventListener('pointerup', onPointerUp);
  }, []);

  // Narrow viewports: the panel is an overlay drawer (same as the agent
  // history rail and Tier2), dismissed by the backdrop or selection.
  const isOverlay = isNarrow && !collapsed;
  const outOfFlow = isOverlay || (isNarrow && collapsed);
  const overlayWidth = isPhone ? 'min(320px, 85vw)' : `${resize.width}px`;

  function handleSelect(entry: CatalogSelection) {
    onSelect(entry);
    // Choosing an asset dismisses the overlay drawer (same as the agent
    // history rail) so the detail gets full width immediately.
    if (isOverlay) toggleCollapsed();
  }

  const activeFilter = TYPE_FILTERS.find((f) => f.id === typeFilter) ?? TYPE_FILTERS[0]!;

  return (
    <>
      {isOverlay && (
        <button
          type='button'
          aria-label={t('common.closeSidebar')}
          onClick={toggleCollapsed}
          className='tablet-overlay-backdrop fixed inset-0 z-40 cursor-default bg-black/30'
          style={{ top: 'var(--top-bar-height)' }}
        />
      )}
      <aside
        className={cn(
          'shrink-0 flex-col',
          outOfFlow ? 'flex' : 'hidden md:flex',
          outOfFlow
            ? cn('fixed z-50', isOverlay && 'bg-sidebar shadow-lg', !isOverlay && 'overflow-hidden')
            : cn(
                !collapsed && 'relative',
                !isNarrow && !resizing && 'transition-[width] duration-200 ease-out',
                (collapsed || isNarrow) && 'overflow-hidden'
              )
        )}
        style={
          isOverlay
            ? {
                width: overlayWidth,
                // Floating overlay drawer: 4px card grid, aligned with the
                // content card (no app header anymore).
                top: 4,
                bottom: 4,
                left: 'var(--primary-rail-width, 48px)'
              }
            : { width: collapsed || isNarrow ? 0 : resize.width }
        }
      >
        <div
          className={cn(
            'flex h-full min-h-0 flex-1 flex-col overflow-hidden',
            isOverlay || !collapsed ? 'border-r border-border/60' : 'border-r border-transparent'
          )}
          style={{ width: isOverlay ? '100%' : resize.width }}
        >
          {/* Panel header: title + actions (refresh / new folder / collapse). */}
          <div className='flex items-center gap-0.5 px-2 pt-2'>
            <span className='min-w-0 flex-1 truncate px-1.5 text-sm font-semibold'>
              {t('nav.catalog')}
            </span>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    size='sm'
                    variant='ghost'
                    className='h-7 w-7 px-0'
                    onClick={onRefresh}
                    aria-label={t('catalog.refresh')}
                  />
                }
              >
                <Icons.refresh className={cn('size-3.5', refreshing && 'animate-spin')} />
              </TooltipTrigger>
              <TooltipContent>{t('catalog.refresh')}</TooltipContent>
            </Tooltip>
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    size='sm'
                    variant='ghost'
                    className='h-7 w-7 px-0'
                    aria-label={t('catalog.addMenu')}
                  />
                }
              >
                <Icons.add className='size-3.5' />
              </DropdownMenuTrigger>
              <DropdownMenuContent align='end'>
                <DropdownMenuItem onClick={onNewFolder}>
                  <Icons.folderPlus className='size-3.5' />
                  {t('catalog.volume.newFolder')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    size='sm'
                    variant='ghost'
                    className='h-7 w-7 px-0'
                    onClick={toggleCollapsed}
                    aria-label={t('catalog.collapsePanel')}
                  />
                }
              >
                <Icons.close className='size-3.5' />
              </TooltipTrigger>
              <TooltipContent>{t('catalog.collapsePanel')}</TooltipContent>
            </Tooltip>
          </div>
          {/* Tree search + type filter. */}
          <div className='flex items-center gap-1.5 px-2 pt-1.5'>
            <div className='relative min-w-0 flex-1'>
              <Icons.search className='text-muted-foreground absolute top-1/2 left-2 size-3.5 -translate-y-1/2' />
              <Input
                value={search}
                onChange={(event) => onSearchChange(event.target.value)}
                placeholder={t('catalog.searchPlaceholder')}
                aria-label={t('catalog.searchPlaceholder')}
                className='h-8 pl-7 text-xs'
              />
            </div>
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    size='sm'
                    variant={typeFilter === 'all' ? 'ghost' : 'secondary'}
                    className='h-8 w-8 shrink-0 px-0'
                    aria-label={t('catalog.typeFilter.label')}
                  />
                }
              >
                <activeFilter.icon className='size-3.5' />
              </DropdownMenuTrigger>
              <DropdownMenuContent align='end'>
                {TYPE_FILTERS.map((filter) => (
                  <DropdownMenuItem
                    key={filter.id}
                    onClick={() => onTypeFilterChange(filter.id)}
                    className={cn(typeFilter === filter.id && 'bg-accent/60')}
                  >
                    <filter.icon className='size-3.5' />
                    {t(`catalog.typeFilter.${filter.id}`)}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
          {/* Asset tree. */}
          <div className='mt-1 flex min-h-0 flex-1 flex-col overflow-y-auto'>
            <CatalogTree
              workspaceId={workspaceId}
              workspaceName={workspaceName}
              search={search}
              typeFilter={typeFilter}
              selection={selection}
              favorites={favorites}
              recent={recent}
              onSelect={handleSelect}
            />
          </div>
        </div>
        {!collapsed && !isOverlay && (
          <div
            className='group resize-handle-hotzone absolute inset-y-0 z-50 hidden md:block'
            style={{ right: -6, width: 12 }}
          >
            <button
              type='button'
              className='absolute inset-0 cursor-col-resize'
              onPointerDown={(event) => {
                event.preventDefault();
                handleResizeStart();
              }}
              aria-label={t('common.resizeSidebar')}
            />
            <div
              className={cn(
                'pointer-events-none absolute inset-y-0 left-1/2 w-0.5 -translate-x-1/2 transition-all',
                resizing
                  ? 'bg-primary-strong w-0.5'
                  : 'bg-muted-foreground/40 opacity-0 group-hover:opacity-100'
              )}
            />
          </div>
        )}
      </aside>
      {collapsed && (
        <div className='absolute top-3 left-3 z-10 flex gap-1'>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size='sm'
                  variant='outline'
                  className='bg-background h-8 w-8 px-0 shadow-sm'
                  onClick={toggleCollapsed}
                  aria-label={t('catalog.expandPanel')}
                />
              }
            >
              <Icons.chevronRight className='size-4' />
            </TooltipTrigger>
            <TooltipContent>{t('catalog.expandPanel')}</TooltipContent>
          </Tooltip>
        </div>
      )}
    </>
  );
}
