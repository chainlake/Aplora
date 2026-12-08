'use client';

import { cn } from '@/lib/utils';

/** Shared visual spec for every icon button rendered on the Primary Rail —
 *  the 48px always-present Tier1 nav column. Anything that renders a button
 *  inside the Rail (nav items, AI Assistant trigger, Notification trigger,
 *  Focus Mode, Settings, avatar) should use these, not hand-roll its own
 *  className string — that's how the icon size/stroke drifted out of sync
 *  across files before. */

export const RAIL_ICON_SIZE = 'size-5';
export const RAIL_ICON_STROKE = 1.5;

export const railIconButton =
  'relative flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-md outline-none transition-colors focus-visible:border-ring focus-visible:ring-[2px] focus-visible:ring-ring/30';

export const railActiveClasses = 'bg-sidebar-active text-sidebar-active-foreground';
export const railIdleHoverClasses =
  'text-sidebar-foreground hover:bg-rail-hover hover:text-rail-hover-foreground';

export function RailActiveIndicator({ className }: { className?: string }) {
  return (
    <span
      aria-hidden='true'
      className={cn(
        'bg-sidebar-active-border absolute inset-y-1.5 -left-2.5 w-[3px] rounded-r-[3px]',
        className
      )}
    />
  );
}

/** Convenience className combiner for the common case (idle/active toggle,
 *  no extra classes). Callers with more custom needs (e.g. NotificationCenter's
 *  badge, AgentPanelTrigger's Tooltip) can still use the primitives above
 *  directly instead of this helper. */
export function railButtonClasses(isActive: boolean, extra?: string) {
  return cn(railIconButton, isActive ? railActiveClasses : railIdleHoverClasses, extra);
}
