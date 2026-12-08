'use client';

// Port of the official assistant-ui `ThreadListSearch` registry element
// (packages/ui/src/components/react/assistant-ui/elements/thread-list.aui.tsx).
// There is no `ThreadListPrimitive.Search`, so this is the official search UI.
//
// Two intentional deviations from upstream, both documented at the call site:
// - `bg-white` in light mode so the field is pure white like the composer
//   (`--composer-bg: white` in thread.aui.tsx). Dark keeps the base
//   Input `dark:bg-input/30`, which already matches.
// - `text-sm` instead of upstream `text-sm` to match the sidebar rows.
//   The `md:` copy is required: the base Input ships `md:text-sm`, which
//   tailwind-merge keeps alongside a bare `text-sm` and wins on desktop.

import * as React from 'react';
import { useTranslation } from 'react-i18next';

import { Input } from '@/components/ui/input';
import { Icons } from '@/components/icons';
import { cn } from '@/lib/utils';

export interface ThreadListSearchProps extends Omit<
  React.ComponentPropsWithoutRef<typeof Input>,
  'value' | 'onChange'
> {
  value: string;
  onValueChange: (value: string) => void;
}

export const ThreadListSearch = React.forwardRef<HTMLInputElement, ThreadListSearchProps>(
  ({ className, value, onValueChange, placeholder, ...props }, ref) => {
    const { t } = useTranslation();
    return (
      <div data-slot='aui_thread-list-search' className='relative px-0.5 py-1'>
        <Icons.search
          data-slot='aui_thread-list-search-icon'
          className='text-muted-foreground pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2'
        />
        <Input
          ref={ref}
          type='search'
          value={value}
          onChange={(event) => onValueChange(event.target.value)}
          aria-label={placeholder}
          placeholder={placeholder ?? t('common.searchChats')}
          className={cn('h-8 bg-white ps-8 text-sm md:text-sm', className)}
          {...props}
        />
      </div>
    );
  }
);

ThreadListSearch.displayName = 'ThreadListSearch';
