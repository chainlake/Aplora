'use client';

import { cn } from '@/lib/utils';
import { Icons } from '@/components/icons';

/**
 * Shared Tier2 sidebar shell. Every `sidebarMode` renders the same three-part
 * structure so the title row and footer action are pixel-identical across
 * AI Agent / Data Explorer / Dashboards / Models:
 *
 *   [icon + title]      <- fixed height, identical everywhere
 *   [scrollable content]<- mode-specific, provided by the caller
 *   [+ footer action]   <- pinned bottom, fixed h-12 (3rem) everywhere,
 *                          matching the Primary Rail's own toggle-button
 *                          row height
 *
 * Global search lives in the Primary Rail top row (icon button + Cmd+K) —
 * a per-panel kbar trigger used to sit under the title row but duplicated
 * it, so it was removed. Mode-local filters (Explorer's tree filter,
 * Models' `q` filter) live inside each mode's own content, not here.
 */
export type SidebarPanelProps = {
  icon: React.ReactNode;
  title: string;
  /** Pinned footer button label. Omit (along with `onFooterAction`) when the
   *  page has no "new xxx" affordance — e.g. Org Home's flat nav, which has
   *  no creation action tied to the sidebar. The entire footer row is hidden
   *  in that case so the panel's content area fills the remaining height. */
  footerLabel?: string;
  footerIcon?: React.ReactNode;
  onFooterAction?: () => void;
  /** Extra footer content rendered to the LEFT of the main footer button,
   *  in the same row (e.g. Dashboards' "Add collection" trigger next to
   *  "New Dashboard") — both share the fixed h-12 row instead of stacking
   *  as two separate pinned rows. Omit for the common single-action case. */
  footerExtra?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
};

export function SidebarPanel({
  icon,
  title,
  footerLabel,
  footerIcon,
  onFooterAction,
  footerExtra,
  children,
  className
}: SidebarPanelProps) {
  return (
    <div className={cn('flex min-h-0 flex-1 flex-col', className)}>
      {/* Title row */}
      <div className='flex h-9 shrink-0 items-center gap-2 px-2'>
        <span className='text-sidebar-foreground [&>svg]:size-4 [&>svg]:shrink-0'>{icon}</span>
        <span className='text-sidebar-foreground truncate text-body font-medium'>{title}</span>
      </div>

      {/* Scrollable mode content */}
      <div className='min-h-0 flex-1 overflow-y-auto overflow-x-hidden'>{children}</div>

      {/* Pinned footer action — fixed h-12 (3rem), same height as the
          Primary Rail's own toggle-button row, so every page's sidebar
          bottom edge lines up consistently. Hidden when the page has no
          footer affordance (e.g. Org Home's flat nav), so the content area
          fills the remaining height. */}
      {footerLabel && onFooterAction && (
        <div className='border-border flex h-12 shrink-0 items-center gap-1.5 border-t px-1.5'>
          {footerExtra}
          <button
            type='button'
            onClick={onFooterAction}
            className='hover:bg-sidebar-hover hover:text-sidebar-hover-foreground flex h-8 flex-1 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors outline-none focus-visible:border-ring focus-visible:ring-[2px] focus-visible:ring-ring/30'
          >
            {footerIcon ?? <Icons.add className='size-3.5 shrink-0' />}
            <span>{footerLabel}</span>
          </button>
        </div>
      )}
    </div>
  );
}
