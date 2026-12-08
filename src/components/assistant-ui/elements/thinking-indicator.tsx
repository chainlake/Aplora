'use client';

import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils';

export function ThinkingIndicator({
  label,
  elapsed,
  className,
  disableEnterAnimation,
  ...props
}: Omit<ComponentProps<'div'>, 'children' | 'label' | 'elapsed'> & {
  label: string;
  elapsed?: string;
  /**
   * Skip the one-shot fade/slide entrance (keeps the looping shimmer +
   * pulse). Used for the send-time pending placeholder, which mounts in the
   * same commit as the history/title update — an entrance animation there
   * reads as a flicker.
   */
  disableEnterAnimation?: boolean;
}) {
  return (
    <div
      data-slot='thinking-indicator'
      className={cn('text-muted-foreground flex items-center gap-2.5 text-body', className)}
      {...props}
    >
      <span
        aria-hidden
        className='size-1.5 shrink-0 animate-pulse rounded-full bg-blue-500 motion-reduce:animate-none dark:bg-blue-400'
      />
      <span
        key={label}
        className={cn(
          'shimmer relative inline-block min-w-0 truncate leading-tight motion-reduce:animate-none',
          !disableEnterAnimation && 'fade-in slide-in-from-bottom-1 animate-in duration-300'
        )}
      >
        {label}
      </span>
      {elapsed !== undefined && (
        <span className='font-mono text-dense tracking-tight text-muted-foreground tabular-nums'>
          {elapsed}
        </span>
      )}
    </div>
  );
}
