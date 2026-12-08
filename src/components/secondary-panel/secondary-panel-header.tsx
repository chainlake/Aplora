'use client';

import * as React from 'react';

import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

export interface SecondaryPanelAction {
  key: string;
  label: string;
  icon: React.ReactNode;
  onClick: () => void;
  spin?: boolean;
}

/**
 * Shared Tier2 panel header (SQL Editor sidebar today; AI Agent + others
 * follow). Fixed 44px so its bottom border aligns with the workspace tab
 * strip — do not restyle per page, pass actions instead.
 */
export function SecondaryPanelHeader({
  title,
  actions,
  className
}: {
  title: string;
  actions?: SecondaryPanelAction[];
  className?: string;
}) {
  return (
    <div
      className={cn(
        'flex h-11 shrink-0 items-center justify-between gap-1 border-b pr-1.5 pl-3.5',
        className
      )}
    >
      <b className='truncate text-[12.5px] font-semibold'>{title}</b>
      {actions && actions.length > 0 && (
        <span className='flex shrink-0 items-center'>
          {actions.map((action) => (
            <Tooltip key={action.key}>
              <TooltipTrigger
                render={
                  <Button
                    variant='ghost'
                    size='icon'
                    onClick={action.onClick}
                    aria-label={action.label}
                    className='text-muted-foreground size-6.5 cursor-pointer'
                  >
                    <span className={cn(action.spin && 'animate-spin')}>{action.icon}</span>
                  </Button>
                }
              />
              <TooltipContent side='bottom'>{action.label}</TooltipContent>
            </Tooltip>
          ))}
        </span>
      )}
    </div>
  );
}
