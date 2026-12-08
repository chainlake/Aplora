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

import type { CatalogSelection } from './catalog-tree';

export interface AssetCrumb {
  label: string;
  onSelect?: () => void;
}

export interface AssetHeaderAction {
  id: 'request-permission' | 'delete' | 'add-object' | 'add-folder' | 'upload' | 'agent';
  label: string;
}

/**
 * Shared asset header (DataBuddy-style detail head): icon + name + copy +
 * star, clickable breadcrumb, children search, and contextual actions.
 * Actions are strictly contextual — buttons without a backing capability
 * are never rendered.
 */
export function AssetHeader({
  icon,
  title,
  copyText,
  isFavorite,
  onToggleFavorite,
  favoriteDisabled,
  crumbs,
  searchValue,
  onSearchChange,
  searchPlaceholder,
  actions,
  onAction,
  busyAction
}: {
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  copyText: string;
  isFavorite: boolean;
  onToggleFavorite: () => void;
  favoriteDisabled?: boolean;
  crumbs: AssetCrumb[];
  searchValue?: string;
  onSearchChange?: (value: string) => void;
  searchPlaceholder?: string;
  actions: AssetHeaderAction[];
  onAction: (id: AssetHeaderAction['id']) => void;
  busyAction?: string | null;
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = React.useState(false);
  const Icon = icon;

  async function copyName() {
    try {
      await navigator.clipboard.writeText(copyText);
    } catch {
      const area = document.createElement('textarea');
      area.value = copyText;
      document.body.appendChild(area);
      area.select();
      document.execCommand('copy');
      document.body.removeChild(area);
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  return (
    <div className='space-y-2'>
      <div className='flex flex-wrap items-center gap-x-2 gap-y-2'>
        <h2 className='flex min-w-0 items-center gap-1.5 text-base font-semibold'>
          <Icon className='text-muted-foreground size-4 shrink-0' />
          <span className='truncate' title={title}>
            {title}
          </span>
        </h2>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size='sm'
                variant='ghost'
                className='h-7 w-7 px-0'
                onClick={() => void copyName()}
                aria-label={t('catalog.copyName')}
              />
            }
          >
            {copied ? <Icons.check className='size-3.5' /> : <Icons.copy className='size-3.5' />}
          </TooltipTrigger>
          <TooltipContent>{copied ? t('agent.copied') : t('catalog.copyName')}</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size='sm'
                variant='ghost'
                className='h-7 w-7 px-0'
                onClick={onToggleFavorite}
                disabled={favoriteDisabled}
                aria-label={t('catalog.toggleFavorite')}
                aria-pressed={isFavorite}
              />
            }
          >
            <Icons.star className={cn('size-3.5', isFavorite && 'fill-amber-400 text-amber-400')} />
          </TooltipTrigger>
          <TooltipContent>{t('catalog.toggleFavorite')}</TooltipContent>
        </Tooltip>
        <span className='flex-1' />
        {searchValue !== undefined && (
          <div className='relative'>
            <Icons.search className='text-muted-foreground absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2' />
            <Input
              value={searchValue}
              onChange={(event) => onSearchChange?.(event.target.value)}
              placeholder={searchPlaceholder ?? t('catalog.searchPlaceholder')}
              aria-label={searchPlaceholder ?? t('catalog.searchPlaceholder')}
              className='h-8 w-56 pl-8 text-xs'
            />
          </div>
        )}
        {actions.some((a) => a.id === 'request-permission') && (
          <Button
            size='sm'
            variant='outline'
            onClick={() => onAction('request-permission')}
            disabled={busyAction === 'request-permission'}
          >
            <Icons.add className='size-3.5' />
            {t('catalog.requestPermission')}
          </Button>
        )}
        {actions.some((a) => a.id === 'delete') && (
          <Button
            size='sm'
            variant='outline'
            className='hover:text-destructive'
            onClick={() => onAction('delete')}
            disabled={busyAction === 'delete'}
          >
            <Icons.trash className='size-3.5' />
            {actions.find((a) => a.id === 'delete')?.label}
          </Button>
        )}
        {actions.some((a) => a.id === 'add-object') && (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button size='sm' disabled={busyAction === 'add-object'}>
                  <Icons.add className='size-3.5' />
                  {t('catalog.addObject')}
                </Button>
              }
            >
              <Icons.add className='size-3.5' />
              {t('catalog.addObject')}
            </DropdownMenuTrigger>
            <DropdownMenuContent align='end'>
              <DropdownMenuItem onClick={() => onAction('upload')}>
                <Icons.upload className='size-3.5' />
                {t('catalog.volume.upload')}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => onAction('add-folder')}>
                <Icons.folderPlus className='size-3.5' />
                {t('catalog.volume.newFolder')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {actions.some((a) => a.id === 'agent') && (
          <Button size='sm' variant='secondary' onClick={() => onAction('agent')}>
            <Icons.sparkles className='size-3.5' />
            Buddy
          </Button>
        )}
      </div>
      <nav
        aria-label={t('catalog.breadcrumb')}
        className='text-muted-foreground flex flex-wrap items-center gap-1 text-xs'
      >
        {crumbs.map((crumb, index) => (
          <React.Fragment key={`${crumb.label}-${index}`}>
            {index > 0 && <Icons.chevronRight className='size-3' />}
            {index === crumbs.length - 1 || !crumb.onSelect ? (
              <span
                className={index === crumbs.length - 1 ? 'text-foreground font-medium' : undefined}
              >
                {crumb.label}
              </span>
            ) : (
              <button type='button' onClick={crumb.onSelect} className='hover:underline'>
                {crumb.label}
              </button>
            )}
          </React.Fragment>
        ))}
      </nav>
    </div>
  );
}

export type { CatalogSelection };
