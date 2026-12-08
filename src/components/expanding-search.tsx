'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { Icons } from '@/components/icons';

/**
 * Claude-style expanding search, shared by the Projects and Organizations
 * list pages: an icon button (with dark tooltip) that swaps itself for the
 * filter input on click (autofocused), and collapses back to the icon when
 * it blurs with an empty value. The blur collapse is deferred ~120ms so a
 * click that leaves the input (e.g. onto the sort button) still lands
 * before the layout shifts underneath it. The X button always closes the
 * bar outright (clearing first) — a collapsed bar with a still-active
 * filter would be invisible state. Escape clears and closes.
 */
export function ExpandingSearch({
  value,
  onChange,
  placeholder,
  label,
  tooltip
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  label: string;
  tooltip: string;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const valueRef = useRef(value);
  valueRef.current = value;

  // The input (re)mounts fresh on every expand — focus it whenever the bar
  // opens. (A plain `autoFocus` attr would do the same, but the a11y lint
  // forbids it. NOTE: dep must be `open`, not `[]` — this component stays
  // mounted across open/close, so a mount-only effect fires while there is
  // no input yet and focus silently never happens.)
  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  function handleBlur() {
    window.setTimeout(() => {
      if (valueRef.current) return;
      if (boxRef.current?.contains(document.activeElement)) return;
      setOpen(false);
    }, 120);
  }

  if (!open) {
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant='ghost'
              className='size-7'
              aria-label={label}
              onClick={() => setOpen(true)}
            />
          }
        >
          <Icons.search className='size-4' />
        </TooltipTrigger>
        <TooltipContent>{tooltip}</TooltipContent>
      </Tooltip>
    );
  }

  return (
    <div ref={boxRef} className='relative' onBlur={handleBlur}>
      <Icons.search className='text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2' />
      <Input
        ref={inputRef}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            onChange('');
            setOpen(false);
          }
        }}
        placeholder={placeholder}
        aria-label={label}
        className='h-7 w-44 bg-white pr-7 pl-8 text-xs sm:w-64 md:text-xs'
      />
      {/* Always rendered while expanded: the explicit "close the bar"
          affordance. Blur with an empty value collapses implicitly; this
          covers the non-empty case. */}
      <button
        type='button'
        aria-label={t('common.clear')}
        onClick={() => {
          onChange('');
          setOpen(false);
        }}
        className='text-muted-foreground hover:text-foreground absolute top-1/2 right-1 size-5 -translate-y-1/2 cursor-pointer rounded-sm'
      >
        <Icons.close className='size-3.5' />
      </button>
    </div>
  );
}
