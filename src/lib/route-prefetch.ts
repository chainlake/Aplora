import type { QueryClient } from '@tanstack/react-query';
import {
  dashboardFoldersQueryOptions,
  dashboardListingQueryOptions,
  dashboardsQueryOptions
} from '@/features/dashboards/api/queries';
import { metricsQueryOptions, modelsQueryOptions } from '@/features/models/api/queries';
import { explorerConnectionsQueryOptions } from '@/features/sql-editor/api/queries';

/**
 * Project route chunk prefetch (step B).
 *
 * The Agent page is now the default landing page. While the user reads /
 * types their first prompt, the browser is otherwise idle — use that window
 * to warm the JS chunks of the other project pages (notebooks /
 * dashboards / models) so switching to them later feels instant instead of
 * sitting on a route skeleton while the chunk round-trips from the origin.
 *
 * Design notes:
 * - Memoised per session: repeated calls never trigger duplicate downloads.
 * - Staged by idle callback: notebooks + dashboards first, then models.
 *   Never competes with the Agent
 *  首屏 — every stage waits for `requestIdleCallback` (setTimeout fallback).
 * - Weak-network guard: skips entirely on save-data / 2g connections.
 * - Failures are swallowed: prefetch must never break the host feature.
 * - Import specifiers intentionally mirror the `lazy()` calls in
 *   `src/spa/static-console-shell.tsx` so Vite reuses the same chunks
 *   instead of emitting duplicates.
 *
 * Data prefetch (React Query `prefetchQuery` for the list/home endpoints)
 * lives in step C and will extend this module — chunk warming here is
 * deliberately data-free.
 */

let notebookChunkPromise: Promise<unknown> | null = null;
let dashboardsChunkPromise: Promise<unknown> | null = null;
let modelsChunkPromise: Promise<unknown> | null = null;
let shellChunkPromise: Promise<unknown> | null = null;
let agentViewChunkPromise: Promise<unknown> | null = null;
let stagedPrefetchScheduled = false;

function shouldSkipPrefetch(): boolean {
  try {
    const connection =
      typeof navigator !== 'undefined'
        ? (
            navigator as Navigator & {
              connection?: { saveData?: boolean; effectiveType?: string };
            }
          ).connection
        : undefined;
    if (connection?.saveData) return true;
    if (connection?.effectiveType === '2g' || connection?.effectiveType === 'slow-2g') return true;
  } catch {
    /* navigator.connection unavailable — prefetch normally */
  }
  return false;
}

function scheduleIdle(callback: () => void, fallbackDelayMs: number): void {
  if (typeof window === 'undefined') return;
  if (typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(callback, { timeout: 3000 });
  } else {
    window.setTimeout(callback, fallbackDelayMs);
  }
}

/** Notebook chunk — heavy page, second priority (replaces the retired
 *  SQL Editor as the SQL workspace). */
export function prefetchNotebookChunk(): void {
  if (notebookChunkPromise || shouldSkipPrefetch()) return;
  notebookChunkPromise = import('@/features/notebooks/components/notebook-page').catch(() => {
    notebookChunkPromise = null;
  });
}

/** Dashboard listing chunk — third priority. Detail pages are NOT prefetched
 *  (low hit rate, large payload); they stay hover-prefetched on demand. */
export function prefetchDashboardsChunk(): void {
  if (dashboardsChunkPromise || shouldSkipPrefetch()) return;
  dashboardsChunkPromise = import('@/features/dashboards/components/dashboard-listing').catch(
    () => {
      dashboardsChunkPromise = null;
    }
  );
}

/** Models listing chunk — last in the staged queue. */
export function prefetchModelsChunk(): void {
  if (modelsChunkPromise || shouldSkipPrefetch()) return;
  modelsChunkPromise = import('@/features/models/components/model-listing').catch(() => {
    modelsChunkPromise = null;
  });
}

/**
 * Post-login chunks (G2): the authenticated shell + the default Agent page.
 * Called from the pre-auth pages (/auth/sign-in, /auth/callback), where the
 * browser is otherwise idle — typing credentials / waiting for the token
 * exchange takes seconds, during which these ~100KB gz would otherwise sit
 * undiscovered. Same chunk-splitting as the shell's own lazy() calls, so no
 * duplicates. Safe pre-auth (code only, no data).
 */
export function prefetchPostLoginChunks(): void {
  if (shouldSkipPrefetch()) return;
  if (!shellChunkPromise) {
    shellChunkPromise = import('@/spa/static-console-shell').catch(() => {
      shellChunkPromise = null;
    });
  }
  if (!agentViewChunkPromise) {
    agentViewChunkPromise = import('@/features/ai-agent/components/ai-agent-view').catch(() => {
      agentViewChunkPromise = null;
    });
  }
}

/**
 * Hover / intent prefetch for a single destination href. Wired into
 * `useRouter().prefetch()` (see `src/spa/router.ts`) so sidebar / link
 * hover can warm exactly the chunk the user is about to open.
 */
export function prefetchRouteByHref(href: string): void {
  if (!href || shouldSkipPrefetch()) return;
  if (href.includes('/notebooks/')) {
    prefetchNotebookChunk();
    return;
  }
  if (href.includes('/dashboards')) {
    prefetchDashboardsChunk();
    return;
  }
  if (href.includes('/models')) {
    prefetchModelsChunk();
    return;
  }
  if (href.includes('/agent')) {
    // Agent chunk is already loaded when this runs from the Agent page;
    // from other pages the shell's own lazy() handles it on navigation.
    // Kept as an explicit branch so future agent sub-chunks have a home.
  }
}

/**
 * Staged idle prefetch of all project route chunks. Call once after the
 * Agent page mounts — safe to call repeatedly (second call no-ops).
 */
export function scheduleWorkspaceChunksPrefetch(): void {
  if (stagedPrefetchScheduled || shouldSkipPrefetch()) return;
  stagedPrefetchScheduled = true;
  // Stage 1: notebooks + dashboards on the first idle window.
  scheduleIdle(() => {
    prefetchNotebookChunk();
    prefetchDashboardsChunk();
    // Stage 2: models last.
    scheduleIdle(() => {
      prefetchModelsChunk();
    }, 2500);
  }, 1200);
}

// ---------------------------------------------------------------------------
// Step C: data prefetch (React Query list/home endpoints).
//
// Chunk warming (step B) removes the code-download wait; this removes the
// *data* wait, so the first switch to another page renders from cache
// (stale-while-revalidate) instead of showing skeletons.
//
// Scope is deliberately list-level only:
// - Dashboards: canonical list + default `root` listing view + folders (the
//   three keys the listing page + sidebar actually read).
// - Models: models list + org-wide metrics list (per-model counts).
// - Explorer: connections + saved queries (databases need a connectionId,
//   tables need database+table — those stay on-demand).
// Detail queries (dashboard/model/table detail, query history) are NOT
// prefetched: low hit rate, wasted quota, and history is too volatile
// (15s staleTime).
// ---------------------------------------------------------------------------

let stagedDataPrefetchKey: string | null = null;

function prefetchSafely(promise: Promise<unknown>): void {
  promise.catch(() => {
    /* prefetch must never surface errors — the page fetches for real on open */
  });
}

/**
 * Fire-and-forget data warm for every workspace page. Call after the Agent
 * page's own initial data is ready (not on mount) so this never competes
 * with the Agent 首屏 requests.
 */
export function prefetchWorkspaceRouteData(queryClient: QueryClient, workspaceId: string): void {
  if (!workspaceId || shouldSkipPrefetch()) return;
  // Dashboards: canonical list + default listing view + folders.
  prefetchSafely(queryClient.prefetchQuery(dashboardsQueryOptions(workspaceId)));
  prefetchSafely(
    queryClient.prefetchQuery(dashboardListingQueryOptions(workspaceId, { kind: 'root' }))
  );
  prefetchSafely(queryClient.prefetchQuery(dashboardFoldersQueryOptions(workspaceId)));
  // Models: list + org-wide metrics (per-model counts on the listing page).
  prefetchSafely(queryClient.prefetchQuery(modelsQueryOptions()));
  prefetchSafely(queryClient.prefetchQuery(metricsQueryOptions()));
  // Explorer: connections only (catalog tree data).
  prefetchSafely(queryClient.prefetchQuery(explorerConnectionsQueryOptions(workspaceId)));
}

/**
 * Idle-scheduled wrapper around `prefetchWorkspaceRouteData`. Deduplicated per
 * workspaceId so workspace switches re-warm, but re-renders don't refire.
 */
export function scheduleWorkspaceDataPrefetch(queryClient: QueryClient, workspaceId: string): void {
  if (!workspaceId || stagedDataPrefetchKey === workspaceId || shouldSkipPrefetch()) return;
  stagedDataPrefetchKey = workspaceId;
  // Workspace-scoped lists on the next idle window to avoid a burst.
  scheduleIdle(() => {
    if (shouldSkipPrefetch()) return;
    scheduleIdle(() => {
      if (shouldSkipPrefetch()) return;
      prefetchSafely(queryClient.prefetchQuery(dashboardsQueryOptions(workspaceId)));
      prefetchSafely(
        queryClient.prefetchQuery(dashboardListingQueryOptions(workspaceId, { kind: 'root' }))
      );
      prefetchSafely(queryClient.prefetchQuery(dashboardFoldersQueryOptions(workspaceId)));
      prefetchSafely(queryClient.prefetchQuery(modelsQueryOptions()));
      prefetchSafely(queryClient.prefetchQuery(metricsQueryOptions()));
      prefetchSafely(queryClient.prefetchQuery(explorerConnectionsQueryOptions(workspaceId)));
    }, 2000);
  }, 1500);
}
