'use client';

// Split out of app-sidebar.tsx (measuring why the console felt slow on
// open, following the same investigation as dashboard-drag-provider.tsx's
// own split -- see that file's header comment for the full context).
// DashboardTreeSidebar/NewFolderAffordance/useDashboardTreeMutations all
// live in dashboard-tree-sidebar.tsx, which has a top-level
// `import { useDraggable, useDroppable } from '@dnd-kit/core'` --
// importing ANY of the three from that module pulls dnd-kit's code in
// with it, regardless of which named export is actually used. AppSidebar
// previously imported all three directly and called the mutations hook
// unconditionally at its own top level (its own comment explained why:
// Rules-of-Hooks requires a hook to run on every render of the SAME
// component, and AppSidebar has an early return for sidebarMode ===
// 'home'). Moving the hook call into this separate component sidesteps
// that entirely -- it's a different component instance now, conditionally
// MOUNTED (not conditionally skipping a hook mid-render), which
// Rules-of-Hooks has no objection to.
//
// Lazy-loaded from app-sidebar.tsx via this codebase's `dynamic()` shim,
// only when sidebarMode === 'dashboards' -- every other sidebar mode
// (Explorer, Models, Chat, Home) never requests dnd-kit's code at all now.

import { Icons } from '@/components/icons';
import { SidebarPanel } from '@/components/layout/sidebar-panel';
import { useTranslation } from 'react-i18next';
import {
  DashboardTreeSidebar,
  NewFolderAffordance,
  useDashboardTreeMutations
} from '@/features/dashboards/components/dashboard-tree-sidebar';

export function DashboardSidebarPanel({
  workspaceId,
  onNewDashboard
}: {
  workspaceId: string;
  onNewDashboard: () => void;
}) {
  const { t } = useTranslation();
  const dashboardFolderMutations = useDashboardTreeMutations({ workspaceId });

  return (
    <SidebarPanel
      icon={<Icons.dashboard />}
      title={t('dashboard.title')}
      footerLabel={t('dashboard.newDashboard')}
      onFooterAction={onNewDashboard}
      footerExtra={<NewFolderAffordance mutations={dashboardFolderMutations} />}
    >
      <DashboardTreeSidebar workspaceId={workspaceId} />
    </SidebarPanel>
  );
}
