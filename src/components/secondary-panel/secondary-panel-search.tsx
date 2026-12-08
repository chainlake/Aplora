'use client';

import * as React from 'react';

import { Icons } from '@/components/icons';
import { Kbd } from '@/components/ui/kbd';
import { cn } from '@/lib/utils';

/**
 * Muted, borderless Tier2 search (SQL Editor tree filter today). 8–12px
 * breathing room comes from the caller's `className` (my-2 mx-2.5 default).
 * `/` focuses it via the shared shortcut below (skipped while typing or in
 * the SQL editor); the kbd hint hides while focused or non-empty.
 */
export const SECONDARY_SEARCH_SHORTCUT = '/';

export function SecondaryPanelSearch({
  value,
  onChange,
  placeholder,
  inputRef,
  className
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  inputRef?: React.RefObject<HTMLInputElement | null>;
  className?: string;
}) {
  const innerRef = React.useRef<HTMLInputElement | null>(null);
  const ref = inputRef ?? innerRef;
  const [focused, setFocused] = React.useState(false);

  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== SECONDARY_SEARCH_SHORTCUT || event.metaKey || event.ctrlKey || event.altKey)
        return;
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || target?.isContentEditable) return;
      event.preventDefault();
      ref.current?.focus();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [ref]);

  return (
    <div
      className={cn(
        'bg-muted focus-within:ring-ring/30 mx-2.5 my-2 flex h-7.5 shrink-0 items-center gap-1.5 rounded-md px-2 text-sm focus-within:ring-[2px]',
        className
      )}
    >
      <Icons.search className='text-muted-foreground size-3.5 shrink-0' />
      <input
        ref={ref}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        placeholder={placeholder}
        aria-label={placeholder}
        className='placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent outline-none'
      />
      {!focused && value === '' && <Kbd className='h-4.5 shrink-0 px-1 text-xs'>/</Kbd>}
    </div>
  );
}
