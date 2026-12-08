'use client';

// Dashboard drag-and-drop provider — Batch 2, split for lazy-loading
// after measuring its real bundle contribution (Mike, investigating why
// the console felt slow on open): @dnd-kit/core alone accounted for
// ~40KB raw / 13KB gzipped of static-console-shell's chunk — the single
// biggest contributor after echarts (fixed separately, see
// lazy-echart-view.tsx) — paid on EVERY page load, including ones that
// never touch a project (org home, account settings, etc.), because
// this provider sits at the shell level so a drag can cross between the
// sidebar tree and the listing page.
//
// This file already had a pre-existing escape hatch for exactly the
// condition that matters here: "no active project -> plain fragment,
// don't even render a DndContext" (nothing consumes one there). That
// condition maps directly onto "don't even DOWNLOAD dnd-kit in that
// case either" -- the actual heavy implementation (DashboardDragContext,
// everything that imports @dnd-kit/core) is now a separate file, loaded
// via this codebase's `dynamic()` shim (spa/dynamic.tsx) ONLY once
// workspaceId is truthy, i.e. only once someone is actually inside a
// project. Cold-loading the app (org home, account settings, before
// ever entering a project) now never requests dnd-kit's code at all.
//
// Trade-off, stated plainly: the FIRST time in a session someone
// navigates into any project, there's a brief Suspense-driven loading
// window while the ~13KB gzipped chunk downloads, before the sidebar/
// main content under it can render (dynamic()'s Suspense boundary
// necessarily wraps `children` too, since children are passed as a
// prop to the lazy component). Every navigation after that first one is
// instant (React.lazy caches the resolved module). Judged worth it:
// this cost is small, one-time, and lands on the SECOND navigation of a
// session rather than blocking the FIRST paint the way the unsplit
// version did for every single page load.
//
// Why a dedicated provider component (original rationale, still true):
//   1. Keeps the shell layout file free of dnd-kit imports.
//   2. Lets us gate the provider behind "user is in a project context"
//      so `/projects` (no active project) does not get a DndContext that
//      no consumer uses.
//   3. The mutations hook (`useDashboardTreeMutations`) needs the active
//      project id to call the right endpoints; computing it once here
//      means every child component can read the same workspaceId without
//      each one re-deriving it.

import dynamic from '@/spa/dynamic';
import { useWorkspaceRoutes } from '@/features/workspaces/hooks/use-workspace-routes';

const DashboardDragContextLazy = dynamic(() =>
  import('./dashboard-drag-context').then((module) => ({
    default: module.DashboardDragContext
  }))
);

interface DashboardDragProviderProps {
  children: React.ReactNode;
}

export function DashboardDragProvider({ children }: DashboardDragProviderProps) {
  const workspaceId = useWorkspaceRoutes()?.workspaceId ?? '';

  // If there is no active project, fall through to a plain fragment so
  // children do not consume a DndContext that does nothing -- and, as of
  // this split, so dnd-kit's code is never even requested in that case.
  if (!workspaceId) return <>{children}</>;

  return <DashboardDragContextLazy workspaceId={workspaceId}>{children}</DashboardDragContextLazy>;
}
