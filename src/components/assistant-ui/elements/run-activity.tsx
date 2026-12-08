'use client';

// Official assistant-ui "Run activity" element (assistant-ui registry:
// elements-run-activity), vendored here so it shares this repo's collapsible
// primitive instead of pulling the registry's `surfaces` module (which would
// add a `tw-shimmer` dependency this repo already ports locally).
//
// Semantics (unchanged from upstream): commentary and tools fold into ONE
// disclosure per run; the final answer stays outside it and always visible.
// Props-driven — no runtime or provider required.
//
// Local addition: the expanded entry list is height-capped and scrolls, so a
// long multi-step run can never push the answer off-screen. The newest entry
// stays in view (auto-follow while pinned to the bottom, released as soon as
// the reader scrolls up).

import { type ReactNode, useEffect, useRef } from 'react';
import { ChevronRightIcon } from 'lucide-react';

import { cn } from '@/lib/utils';
import {
  CollapsibleContent,
  CollapsibleRoot as Collapsible,
  CollapsibleTrigger
} from './collapsible-root';

export type RunActivityStatus =
  | 'running'
  | 'requires-action'
  | 'complete'
  | 'cancelled'
  | 'incomplete'
  | 'error';

export type RunActivityEntry = {
  id: string;
  kind: 'commentary' | 'tool';
  label: string;
  content: ReactNode;
};

export type RunActivityProps = {
  status: RunActivityStatus;
  statusLabel: string;
  /** Formatted from the caller's persisted run timing. */
  durationLabel?: ReactNode;
  entries: readonly RunActivityEntry[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Pending decisions and recovery controls remain outside the disclosure. */
  attention?: ReactNode;
  /** Final-answer content remains outside the disclosure. */
  children?: ReactNode;
  className?: string;
};

/**
 * Panel height transition from the registry's `surfaces.collapsePanel`,
 * inlined: Base UI exposes `--collapsible-panel-height` and the
 * starting/ending style hooks.
 */
const COLLAPSE_PANEL =
  'h-(--collapsible-panel-height) overflow-hidden transition-[height] duration-200 ease-[cubic-bezier(0.32,0.72,0,1)] data-[ending-style]:h-0 data-[starting-style]:h-0 motion-reduce:transition-none';

/**
 * Height cap for the expanded entry list — the same 17rem (272px) as the
 * composer's `@` context menu (`composer-mention-trigger.tsx`), so the two
 * popovers read as one density language. Everything beyond it scrolls.
 */
const ENTRIES_MAX_HEIGHT = 'max-h-68';

/** Distance from the bottom (px) that still counts as "following the tail". */
const FOLLOW_THRESHOLD_PX = 32;

export function RunActivity({
  status,
  statusLabel,
  durationLabel,
  entries,
  open,
  onOpenChange,
  attention,
  children,
  className
}: RunActivityProps) {
  const latestActivity =
    status === 'running' ? entries.findLast((entry) => entry.label.trim())?.label : undefined;

  // Scroll container for the expanded list. `pinnedRef` tracks whether the
  // reader is still at the bottom; only then do we chase new entries.
  const listRef = useRef<HTMLDivElement | null>(null);
  const pinnedRef = useRef(true);

  const scrollToLatest = () => {
    const node = listRef.current;
    if (!node) return;
    node.scrollTop = node.scrollHeight;
  };

  // Expanding always lands on the newest activity — that is what the reader
  // opens the disclosure for. Resetting `pinned` re-arms auto-follow.
  useEffect(() => {
    if (!open) return;
    pinnedRef.current = true;
    scrollToLatest();
  }, [open]);

  // No dependency array on purpose: commentary text grows INSIDE an existing
  // entry, so "new content" is not just a new entry. The write is a no-op
  // when nothing changed, and the pinned guard keeps the reader in charge.
  useEffect(() => {
    if (!open || !pinnedRef.current) return;
    scrollToLatest();
  });

  const summary = (
    <span className='text-start tabular-nums'>
      {statusLabel}
      {durationLabel != null && <> {durationLabel}</>}
    </span>
  );

  return (
    <div
      data-slot='run-activity'
      data-status={status}
      className={cn('flex min-w-0 flex-col gap-3', className)}
    >
      {entries.length > 0 ? (
        <Collapsible open={open} onOpenChange={onOpenChange}>
          <CollapsibleTrigger
            aria-busy={status === 'running'}
            className='group/trigger text-run-activity-foreground hover:bg-accent focus-visible:ring-ring/50 -ms-1.5 flex max-w-full cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-1 text-body outline-none transition-colors focus-visible:ring-[3px]'
          >
            <ChevronRightIcon
              aria-hidden='true'
              className='size-3.5 shrink-0 transition-transform duration-200 group-data-open/trigger:rotate-90 group-data-panel-open/trigger:rotate-90 motion-reduce:transition-none'
            />
            {summary}
          </CollapsibleTrigger>
          <CollapsibleContent className={cn(COLLAPSE_PANEL, 'peer')}>
            {/* The rule lives on the scroll container (not the list) so the
                timeline spine stays put while the entries scroll. */}
            <div
              ref={listRef}
              onScroll={() => {
                const node = listRef.current;
                if (!node) return;
                const distance = node.scrollHeight - node.scrollTop - node.clientHeight;
                pinnedRef.current = distance <= FOLLOW_THRESHOLD_PX;
              }}
              data-slot='run-activity-entries'
              className={cn(
                'border-border text-run-activity-foreground ms-1.5 border-s ps-3.5 pt-2',
                ENTRIES_MAX_HEIGHT,
                // Keep the wheel inside the disclosure: hitting an edge must
                // not scroll the whole conversation out from under the reader.
                'overflow-y-auto overscroll-y-contain'
              )}
            >
              <ol className='flex min-w-0 flex-col gap-2 text-body wrap-anywhere'>
                {entries.map((entry) => (
                  <li key={entry.id} data-activity-kind={entry.kind}>
                    {entry.content}
                  </li>
                ))}
              </ol>
            </div>
          </CollapsibleContent>
          {!open && latestActivity && (
            // The panel stays mounted during its exit transition.
            <p className='text-run-activity-foreground peer-[:not([hidden])]:hidden ps-5 text-body wrap-anywhere'>
              {latestActivity}
            </p>
          )}
        </Collapsible>
      ) : (
        <p className='text-muted-foreground py-1 text-body'>{summary}</p>
      )}
      {/* Announce the settled duration without announcing streaming timer ticks. */}
      <span role='status' aria-atomic='true' className='sr-only'>
        {statusLabel}
        {status !== 'running' && durationLabel != null && <> {durationLabel}</>}
      </span>
      {attention}
      {children}
    </div>
  );
}
