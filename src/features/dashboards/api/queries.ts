import { queryOptions } from '@tanstack/react-query';

import { listDashboards } from './service';
import { listFolders } from './folders-service';

export const dashboardKeys = {
  all: ['dashboards'] as const,
  list: (workspaceId: string) => [...dashboardKeys.all, 'list', workspaceId] as const,
  /**
   * Prefix shared by every listing-page cache entry of a project. Used as a
   * `queryClient.getQueriesData` filter so an optimistic move can reconcile
   * all open listing views at once (React Query matches key prefixes).
   */
  listingRoot: (workspaceId: string) => [...dashboardKeys.all, 'listing', workspaceId] as const,
  /** Exact listing key. The view object is hashed deterministically by React Query. */
  listing: (workspaceId: string, view: ListingViewKey) =>
    [...dashboardKeys.listingRoot(workspaceId), view] as const,
  detail: (workspaceId: string, id: string) =>
    [...dashboardKeys.all, 'detail', workspaceId, id] as const
};

export const folderKeys = {
  all: ['dashboard-folders'] as const,
  list: (workspaceId: string) => [...folderKeys.all, 'list', workspaceId] as const
};

/**
 * `dashboardsQueryOptions(workspaceId)` returns the canonical "all visible
 * dashboards in this project" list. Used by the home overview, the
 * dashboard breadcrumbs and the sidebar tree. The original signature is
 * deliberately untouched so those callers keep working.
 *
 * Folder-scoped variants live in `dashboardListingQueryOptions` below.
 * There is intentionally no second per-folder query factory: two key
 * shapes for the same rows would mean a drag could refresh one cache and
 * leave the other stale.
 */
export const dashboardsQueryOptions = (workspaceId: string) =>
  queryOptions({
    queryKey: dashboardKeys.list(workspaceId),
    queryFn: () => listDashboards(),
    staleTime: 30_000
  });

/**
 * Unified listing query for the dashboard listing page. Encodes the view
 * (folder / root / shared_with_me / my_drafts) into a single query key so
 * `useQuery` can be called unconditionally and we don't violate the
 * rules-of-hooks (every render must call hooks in the same order). The
 * queryFn branches on the key to dispatch to the right endpoint.
 *
 * `root` is the default "no folder selected" view — it shows only dashboards
 * with `folder_id IS NULL`, NOT every dashboard in the project. A separate
 * `unfiled` kind no longer exists; `?folderId=unfiled` is parsed into `root`
 * so old bookmarked links keep working.
 */
export type ListingViewKey =
  | { kind: 'root' }
  | { kind: 'folder'; folderId: string }
  | { kind: 'shared_with_me' }
  | { kind: 'my_drafts' };

export const dashboardListingQueryOptions = (workspaceId: string, view: ListingViewKey) =>
  queryOptions({
    queryKey: dashboardKeys.listing(workspaceId, view),
    queryFn: async () => {
      if (view.kind === 'shared_with_me') {
        return listDashboards({ view: 'shared_with_me' });
      }
      if (view.kind === 'my_drafts') {
        // Batch 3a §1.3: flat, cross-folder view of the caller's own
        // personal-scope dashboards. Mirrors `shared_with_me`.
        return listDashboards({ view: 'my_drafts' });
      }
      if (view.kind === 'folder') {
        return listDashboards({ folderId: view.folderId });
      }
      // `root` — the default view. Only dashboards with no folder
      // (`folder_id IS NULL`). `unfiled` is the backend sentinel for exactly
      // that, so it is the right filter to spell out here.
      return listDashboards({ folderId: 'unfiled' });
    },
    staleTime: 30_000
  });

/**
 * Does a dashboard belong in a given listing view after a move?
 *
 * Used by the optimistic update in `useDashboardTreeMutations` to decide
 * whether a moved dashboard should be inserted into or removed from each
 * cached listing view. `shared_with_me` and `my_drafts` are deliberately
 * treated as "match everything": their membership is decided by share grants
 * / ownership+scope on the server (not by folder placement), and moving a
 * dashboard between folders never changes it — but when a dashboard is
 * *deleted* we want it gone from every open view, so those views return true
 * here and the optimistic remove applies.
 *
 * `root` matches only `folder_id IS NULL` — it deliberately does NOT match
 * every dashboard, so a dashboard nested in a folder never leaks into the
 * default view.
 */
export function matchesListingView(
  view: ListingViewKey,
  folderId: string | null | undefined
): boolean {
  switch (view.kind) {
    case 'root':
      return !folderId;
    case 'folder':
      return folderId === view.folderId;
    case 'shared_with_me':
      return true;
    case 'my_drafts':
      return true;
  }
}

/** Folders for a project — kept separate from the listing queries so a
 * folder create / update / move invalidates only this slice. */
export const dashboardFoldersQueryOptions = (workspaceId: string) =>
  queryOptions({
    queryKey: folderKeys.list(workspaceId),
    queryFn: () => listFolders(),
    staleTime: 30_000
  });
