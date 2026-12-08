'use client';
import { useTranslation } from 'react-i18next';
import { useSidebar } from '@/components/ui/sidebar';
import { useWorkspaceRoutes } from '@/features/workspaces/hooks/use-workspace-routes';
import { useQuery } from '@tanstack/react-query';
import { usePathname, useRouter, useSearchParams } from '@/spa/router';
import * as React from 'react';
import { Icons } from '../icons';
import { cn } from '@/lib/utils';
import { treeSidebarWidthKey, useTreeSidebarStore, type PageKey } from '@/lib/tree-sidebar-store';
import { useResizablePanel } from '@/lib/use-resizable-panel';
import { DataSourcesDialog } from '@/components/data-sources/data-sources-dialog';
import { useDataSourcesDialogStore } from '@/components/data-sources/data-sources-dialog-store';
import dynamic from '@/spa/dynamic';
import { ModelsSidebar } from '@/features/models/components/models-sidebar';
import { modelsQueryOptions } from '@/features/models/api/queries';
import { listConnections } from '@/components/data-sources/connections';
import type { DataConnection } from '@/components/data-sources/types';
import { SidebarPanel } from './sidebar-panel';
import { useBreakpoint } from '@/hooks/use-breakpoint';

export type SidebarMode = 'home' | 'chat' | 'dashboards' | 'models';

/**
 * Map a pathname to the Tier2 sidebar mode. Shared with the Primary Rail
 * (Focus Mode is disabled on Home, which has no Tier2 at all).
 */
export function getSidebarMode(pathname: string): SidebarMode {
  if (pathname.endsWith('/agent')) return 'chat';
  // Catalog owns its own in-page explorer tree (two-panel Catalog Explorer),
  // so it falls back to the generic Tier2 nav ('home').
  if (pathname.match(/\/catalog(?:\/|$)/)) return 'home';
  if (pathname.match(/\/dashboards(?:\/|$)/)) return 'dashboards';
  if (pathname.match(/\/models(?:\/|$)/)) return 'models';
  return 'home';
}

const DashboardSidebarPanelLazy = dynamic(() =>
  import('@/features/dashboards/components/dashboard-sidebar-panel').then((module) => ({
    default: module.DashboardSidebarPanel
  }))
);

export default function AppSidebar() {
  const { t } = useTranslation();
  const pathname = usePathname();
  const router = useRouter();
  const { setOpen } = useSidebar();
  const isResizingRef = React.useRef(false);
  const [isResizing, setIsResizing] = React.useState(false);

  const sidebarMode = getSidebarMode(pathname);
  const pageKey: PageKey | null = sidebarMode === 'home' ? null : sidebarMode;

  const treeStore = useTreeSidebarStore();
  const treeExpanded = pageKey !== null && treeStore.state[pageKey] === 'expanded';
  const sidebarOpen = treeExpanded;
  const { isTablet, isPhone } = useBreakpoint();
  // Tablet (768-1023px) + phone (<768px): Tier2 becomes an overlay drawer
  // instead of a flex item — a 270px push column plus the Rail would
  // leave <450px for content on a portrait tablet, and nothing at all
  // on a 390px phone. `isOverlay` switches the aside to fixed positioning
  // so it floats above content with a dismiss backdrop. Phone caps at
  // 85vw so a swipe edge always remains visible.
  const isNarrow = isTablet || isPhone;
  const isOverlay = isNarrow && treeExpanded;
  // Narrow + collapsed: keep the aside fixed (out of flow) at zero width
  // instead of falling back to an in-flow w-0 column — otherwise closing
  // the overlay drawer runs a 200ms width transition inside the flex row
  // and visibly pushes the content. Desktop collapse keeps the in-flow
  // w-0 transition, which is the intended push behavior there.
  const asideOutOfFlow = isOverlay || (isNarrow && !treeExpanded);

  const sidebarResize = useResizablePanel({
    min: 270,
    max: 400,
    storageKey: pageKey !== null ? treeSidebarWidthKey(pageKey) : 'chainlake.tree-sidebar-width',
    side: 'left',
    defaultWidth: pageKey !== null ? treeStore.width[pageKey] : undefined
  });
  const overlayWidth = isPhone ? 'min(320px, 85vw)' : `${sidebarResize.width}px`;

  const treeWidth = pageKey !== null ? treeStore.width[pageKey] : undefined;
  const treeSetWidth = treeStore.setWidth;

  React.useEffect(() => {
    if (pageKey === null) return;
    if (sidebarResize.width !== treeWidth) {
      treeSetWidth(pageKey, sidebarResize.width);
    }
  }, [sidebarResize.width, treeWidth, treeSetWidth, pageKey]);

  React.useEffect(() => {
    if (sidebarOpen !== undefined) setOpen(sidebarOpen);
  }, [sidebarOpen, setOpen]);

  // Tablet + phone entry: auto-collapse an open Tier2 so content gets full
  // width; the user can reopen it as an overlay. Returning to desktop
  // restores the pre-tablet expanded state. Runs only on narrow transitions
  // (not on every open) so a manual reopen isn't immediately re-collapsed.
  React.useEffect(() => {
    if (pageKey === null) return;
    const store = useTreeSidebarStore.getState();
    if (isNarrow) {
      if (store.state[pageKey] === 'expanded') {
        store.setAutoCollapsed(true);
        store.collapse(pageKey);
      }
    } else if (store.isAutoCollapsed && store.state[pageKey] === 'collapsed') {
      store.setAutoCollapsed(false);
      store.expand(pageKey);
    }
  }, [isNarrow, pageKey]);
  const settingsSearchParams = useSearchParams();
  const projectRoutes = useWorkspaceRoutes();
  const workspaceId = projectRoutes?.workspaceId ?? '';

  // Models listing sidebar — data + filter state backed by URL query params
  // so the sidebar (rendered here) and the listing table (model-listing.tsx)
  // can communicate without a shared parent. `q` is the search term, `source`
  // is the selected data_connection_id.
  const modelsQuery = useQuery({
    ...modelsQueryOptions(),
    enabled: sidebarMode === 'models'
  });
  const modelsConnectionsQuery = useQuery<DataConnection[]>({
    queryKey: ['models', 'data-connections'],
    queryFn: () => listConnections().catch(() => [] as DataConnection[]),
    enabled: sidebarMode === 'models'
  });
  const modelsConnections = modelsConnectionsQuery.data ?? [];
  const modelsSearch = settingsSearchParams.get('q') ?? '';
  const modelsSource = settingsSearchParams.get('source');

  const setModelsParam = React.useCallback(
    (key: 'q' | 'source', value: string | null) => {
      const params = new URLSearchParams(settingsSearchParams.toString());
      if (value) params.set(key, value);
      else params.delete(key);
      const qs = params.toString();
      router.replace(qs ? `${pathname}?${qs}` : pathname);
    },
    [settingsSearchParams, pathname, router]
  );

  // The Data Sources dialog is opened from multiple surfaces: the
  // sidebar's "Add data source" button (no highlight) and external
  // callers like the explorer's structured error banner (highlight a
  // specific connection). Driving it from a small store keeps the
  // surfaces loosely coupled and avoids prop drilling.
  const addDataSourceOpen = useDataSourcesDialogStore((s) => s.isOpen);
  const setAddDataSourceOpen = useDataSourcesDialogStore((s) => s.closeDataSourcesDialog);
  const highlightedConnectionId = useDataSourcesDialogStore((s) => s.highlightedConnectionId);
  const sidebarRef = React.useRef<HTMLDivElement>(null);

  const handleResizeStart = React.useCallback(() => {
    isResizingRef.current = true;
    setIsResizing(true);
    sidebarResize.beginResize();
  }, [sidebarResize]);

  React.useEffect(() => {
    const onPointerUp = () => {
      if (!isResizingRef.current) return;
      isResizingRef.current = false;
      setIsResizing(false);
    };
    window.addEventListener('pointerup', onPointerUp);
    return () => window.removeEventListener('pointerup', onPointerUp);
  }, []);

  // Home has no Tier2 — no DOM at all, regardless of the persisted tree
  // expanded/collapsed state. Leaving the page restores the persisted state.
  // Org Home now also renders no Tier2 — its own nav (Projects/Team/
  // Integrations/Usage/Billing/Organization Settings) moved into the
  // Primary Rail itself instead of living in a second column next to it.
  // The AI Agent page renders no Tier2 either — the workspace owns its own
  // conversation history panel next to the thread.
  if (sidebarMode === 'home' || sidebarMode === 'chat') {
    return null;
  }

  const handleNewDashboard = () => router.push(projectRoutes?.agent ?? '/');
  const handleNewModel = () => router.push(projectRoutes ? `${projectRoutes.models}/new` : '/');

  return (
    <>
      {isOverlay && pageKey !== null && (
        <button
          type='button'
          aria-label={t('common.closeSidebar')}
          onClick={() => useTreeSidebarStore.getState().collapse(pageKey)}
          className='tablet-overlay-backdrop fixed inset-0 z-40 cursor-default bg-black/30'
          style={{ top: 'var(--top-bar-height)' }}
        />
      )}
      {/*
        Tier2 tree sidebar. Peek was removed, so the tree no longer needs the
        shadcn `Sidebar`'s `position: fixed` + gap/calc() mechanism (that was
        designed for off-canvas peeking). Like the Primary Rail it is a plain
        flex item in the layout row: its width is a single source of truth
        (`sidebarResize.width`, or 0 when collapsed) and its position comes
        from flex layout — no left offsets, no `--sidebar-width` var chain.
        The inner div keeps content at full width so the 200ms collapse/expand
        transition never squeezes or reflows it.
      */}
      <aside
        ref={sidebarRef}
        className={cn(
          // In-flow Tier2 is transparent: the content card behind it is the
          // surface (uniform bg-card, Databricks-style). The overlay drawer
          // floats above the card, so it gets its own card fill + border.
          isOverlay ? 'rounded-lg border border-border bg-card' : 'bg-transparent',
          asideOutOfFlow ? 'fixed z-50 shadow-xl' : 'shrink-0',
          !isNarrow && (isResizing ? '' : 'transition-[width] duration-200 ease-out'),
          !isOverlay && !treeExpanded && 'w-0 overflow-hidden',
          treeExpanded && !isOverlay && 'relative'
        )}
        style={
          treeExpanded
            ? isOverlay
              ? {
                  width: overlayWidth,
                  // Floating overlay drawer: 4px card grid on top/bottom,
                  // aligned with the content card (no app header anymore).
                  top: 4,
                  bottom: 4,
                  left: 'var(--primary-rail-width, 48px)'
                }
              : { width: `${sidebarResize.width}px` }
            : undefined
        }
      >
        {/*
          The right border lives on the inner (fixed-width) div rather than the
          aside so the aside itself stays a borderless positioning context —
          exactly like the pre-refactor wrapper — keeping the resize handle's
          ±6px hotzone and the tree's visual border in their original spots.
        */}
        <div
          className='border-border flex h-full min-h-0 flex-col border-r'
          style={{ width: isOverlay ? '100%' : `${sidebarResize.width}px` }}
        >
          {sidebarMode === 'dashboards' ? (
            <DashboardSidebarPanelLazy
              workspaceId={workspaceId}
              onNewDashboard={handleNewDashboard}
            />
          ) : (
            <SidebarPanel
              icon={<Icons.box />}
              title={t('sidebar.models')}
              footerLabel={t('sidebar.newModel')}
              onFooterAction={handleNewModel}
            >
              <ModelsSidebar
                models={modelsQuery.data ?? []}
                connections={modelsConnections}
                search={modelsSearch}
                onSearchChange={(value) => setModelsParam('q', value || null)}
                selectedConnection={modelsSource}
                onSelectConnection={(id) => setModelsParam('source', id)}
              />
            </SidebarPanel>
          )}
        </div>
        {treeExpanded && !isOverlay && (
          <div
            className='group resize-handle-hotzone absolute inset-y-0 z-50'
            style={{ right: -6, width: 12 }}
          >
            {/* Symmetric ±6px hotzone centered on the sidebar's right border
                (same sash convention as PushPanelShell and the AI Agent
                workspace handle), NOT the single-directional +12px this had
                before. z-50, not z-20: the hover/resize indicator must paint
                above the workspace's own z-20 surfaces -- the SQL editor's
                opaque line-number gutter (sql-editor.tsx) and the sticky
                results TableHeader. Both tie with z-20 and win the DOM-order
                tiebreak (the workspace renders after this aside), which
                covered the indicator's inner pixel and made the widened
                hover line read 1px in exactly those two regions.

                The indicator MUST be anchored to the hotzone's horizontal
                center (`left-1/2 -translate-x-1/2`), not `-left-px`. With the
                hotzone's left edge sitting 6px inside the sidebar, a
                `-left-px` anchor drifts the 2px line 6px into the sidebar --
                the exact bug that made 21b2e31 flip the whole hotzone to the
                workspace side instead of re-anchoring the line. Centering
                keeps the line on the border ([W-1, W+1]) regardless of where
                the hotzone hangs. */}
            <button
              type='button'
              className='absolute inset-0 cursor-col-resize'
              onPointerDown={handleResizeStart}
              aria-label={t('common.resizeSidebar')}
            />
            <div
              className={cn(
                'absolute inset-y-0 left-1/2 w-0.5 -translate-x-1/2 transition-all pointer-events-none',
                isResizing
                  ? 'bg-primary-strong w-0.5'
                  : 'bg-muted-foreground/40 opacity-0 group-hover:opacity-100'
              )}
            />
          </div>
        )}
      </aside>
      <DataSourcesDialog
        open={addDataSourceOpen}
        onOpenChange={setAddDataSourceOpen}
        workspaceId={workspaceId || undefined}
        highlightedConnectionId={highlightedConnectionId}
      />
    </>
  );
}
