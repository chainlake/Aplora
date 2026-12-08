'use client';

import * as React from 'react';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { Icons } from '@/components/icons';
import { usePathname } from '@/spa/router';
import { useTreeSidebarStore, type PageKey } from '@/lib/tree-sidebar-store';
import { getSidebarMode } from './app-sidebar';
import { cn } from '@/lib/utils';
import { RAIL_ICON_SIZE, RAIL_ICON_STROKE } from './rail-button';

/**
 * Content-area toggle for the Tier2 tree sidebar. Reads/writes the per-page
 * `PageKey` slice of `useTreeSidebarStore`, so it collapses/expands the
 * `AppSidebar` panel (a sibling in the layout tree, linked purely through the
 * store) without any prop drilling.
 *
 * Uses a dedicated icon pair (`Icons.sidebarCollapse` / `Icons.sidebarExpand`)
 * distinct from the plain `Icons.panelLeft`/`panelRight` used elsewhere, so
 * this reads unambiguously as "collapse this page's own content-area panel"
 * — not to be confused with a future Primary Rail / global-nav collapse
 * control (Phase A), which is a different affordance for a different panel.
 *
 * `pageKey` must be a page that actually renders a Tier2 panel — 'home' has
 * none and is intentionally not a `PageKey`.
 */
export function ContentSidebarToggle({
  pageKey,
  className
}: {
  pageKey: PageKey;
  className?: string;
}) {
  const collapsed = useTreeSidebarStore((s) => s.state[pageKey] === 'collapsed');
  const toggle = useTreeSidebarStore((s) => s.toggle);

  const label = collapsed ? 'Expand sidebar (Ctrl+\\)' : 'Collapse sidebar (Ctrl+\\)';

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type='button'
            variant='ghost'
            size='icon'
            aria-label={label}
            onClick={() => toggle(pageKey)}
            className={cn('shrink-0', className)}
          >
            {collapsed ? (
              <Icons.sidebarExpand className={RAIL_ICON_SIZE} stroke={RAIL_ICON_STROKE} />
            ) : (
              <Icons.sidebarCollapse className={RAIL_ICON_SIZE} stroke={RAIL_ICON_STROKE} />
            )}
          </Button>
        }
      >
        {label}
      </TooltipTrigger>
      <TooltipContent side='right'>{label}</TooltipContent>
    </Tooltip>
  );
}

/**
 * Registers the ⌘\ / Ctrl+\ shortcut that toggles the Tier2 sidebar of the
 * currently open page. Call this exactly once, at the console shell level —
 * NOT from `ContentSidebarToggle` (which several pages render, so putting it
 * there risks a listener per mount). The listener reads the live pathname, so
 * a single registration stays correct across route changes. On Home, which has
 * no Tier2, the shortcut does nothing.
 */
export function useTreeSidebarShortcut() {
  const pathname = usePathname();
  const toggle = useTreeSidebarStore((s) => s.toggle);

  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key === '\\') {
        event.preventDefault();
        const mode = getSidebarMode(pathname);
        if (mode === 'home' || mode === 'chat') return;
        toggle(mode);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pathname, toggle]);
}
