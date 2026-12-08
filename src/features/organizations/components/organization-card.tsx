'use client';

import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import type { OrgSummary } from '@/lib/auth/use-org-list';
import { formatFullTimestamp, formatHumanFriendlyDate } from '@/lib/format-timestamp';
import { OrgAvatar } from '@/components/org-avatar';

/**
 * Single organization row on the All Organizations page — same card
 * language as the (deleted) Projects list used to:
 * project-card.tsx): title, meta line, and a bottom-right human-friendly
 * timestamp ("19 hours ago", "Jun 30") with the full absolute time on
 * hover. No "current" badge — every org is one click away.
 */
export function OrganizationCard({
  org,
  onOpen,
  className
}: {
  org: OrgSummary;
  onOpen: (orgId: string) => void;
  className?: string;
}) {
  const { t, i18n } = useTranslation();
  const updatedAt = org.updatedAt;
  const cardRef = useRef<HTMLDivElement>(null);

  function open() {
    onOpen(org.id);
  }

  return (
    // NOTE: deliberately a div, not a <button> — native buttons swallow
    // mouse-drag text selection (mousedown starts button activation, the
    // selection never extends), which broke drag-to-copy on the timestamp.
    // Keyboard parity with the old button is kept via tabIndex + Enter/Space.
    <div
      ref={cardRef}
      role='button'
      tabIndex={0}
      aria-label={org.name}
      onClick={(event) => {
        // Same timestamp guard as the project card: clicks starting inside
        // [data-timestamp] (I-beam territory) never navigate, only
        // hand-cursor areas do — plus the drag-select guard for selections
        // that start on the timestamp and release outside of it.
        const target = event.target as HTMLElement | null;
        if (target?.closest?.('[data-timestamp]')) return;
        const selection = window.getSelection();
        if (selection && selection.toString() && cardRef.current?.contains(selection.anchorNode)) {
          return;
        }
        open();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          open();
        }
      }}
      className={cn(
        // `bg-card` is pure white in light theme and a stepped-up surface in
        // dark theme (see styles/themes/chainlake.css) — distinct from the
        // page background either way. Hover only shifts the fill to the
        // same `rail-hover` tone the left app nav bar uses — no border
        // recolor, matching the project cards.
        'border-border bg-card hover:bg-rail-hover flex min-h-[70px] cursor-pointer items-center gap-3 rounded-lg border p-3 text-left shadow-xs transition-colors outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
        className
      )}
    >
      <span className='border-border bg-muted flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-full border'>
        <OrgAvatar orgId={org.id} name={org.name} className='size-full rounded-none text-xs' />
      </span>
      <span className='flex min-w-0 grow flex-col'>
        {/* `block` matters: these spans are inline by default and `truncate`
            is a no-op on inline boxes — without it a long name runs past the
            card edge instead of ellipsizing. */}
        <span className='block truncate text-body font-normal'>{org.name}</span>
        <span className='text-muted-foreground flex items-center gap-x-1 text-xs'>
          <span>{t('org.list.freePlan')}</span>
        </span>
        <span className='text-muted-foreground flex items-center text-xs'>
          {/* Third row, time pinned bottom-right like the project cards.
              Hidden when the timestamp is unknown (org without a local row,
              or a gateway predating the fields). */}
          {updatedAt && (
            <span className='ml-auto cursor-text' data-timestamp>
              <Tooltip>
                <TooltipTrigger render={<span />}>
                  {formatHumanFriendlyDate(updatedAt, t, i18n.language)}
                </TooltipTrigger>
                <TooltipContent>{formatFullTimestamp(updatedAt, i18n.language)}</TooltipContent>
              </Tooltip>
            </span>
          )}
        </span>
      </span>
    </div>
  );
}
