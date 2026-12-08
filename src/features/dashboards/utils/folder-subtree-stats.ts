/**
 * Aggregate stats for the *whole subtree* rooted at one folder — computed
 * on the backend and returned alongside the folder. Used by the tree sidebar
 * to word the (irreversible) delete confirmation accurately.
 *
 * Deleting a folder cascades on the backend:
 *   - `dashboard_folders.parent_folder_id` is `ON DELETE CASCADE`, so every
 *     descendant folder at *every* level is removed, not just direct children.
 *   - `dashboards.folder_id` is `ON DELETE SET NULL`, so the deleted folder's
 *     dashboards *and* every descendant folder's dashboards are all moved to
 *     Unfiled.
 *
 * A non-recursive count (how many direct children / how many dashboards in
 * the folder itself) would under-report both numbers whenever the folder has
 * grandchildren — which matters for an operation that cannot be undone.
 */
export interface FolderSubtreeStats {
  /**
   * Every descendant folder across all levels. Excludes the folder being
   * deleted (matching how many rows the cascade actually removes beyond it).
   */
  totalDescendantFolders: number;
  /**
   * Dashboards that will land in Unfiled on delete: the target folder's own
   * `dashboardCount` plus the `dashboardCount` of every descendant folder.
   */
  totalAffectedDashboards: number;
}
