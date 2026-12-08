'use client';

import { useActiveOrgStore } from '@/lib/auth/use-active-org';
import { useOrgList } from '@/lib/auth/use-org-list';
import { usePathname } from '@/spa/router';

export type WorkspaceRouteResolver = {
  /** The resolved workspace (org) id, so callers that need the raw id for a
   * data fetch don't have to re-parse it back out of `agent`/`catalog`. */
  workspaceId: string;
  agent: string;
  /** Full-page chat history list. */
  chats: string;
  catalog: string;
  dashboards: string;
  dashboard: (id: string) => string;
  models: string;
  modelCanvas: string;
  model: (id: string) => string;
  /** Workspace settings home (General). The old per-project settings page
   * is gone with the project layer. */
  settings: string;
  /** Data Sources — connection management (same dialog + service layer as
   * the Catalog's "Add data source" entry, as a dedicated route). */
  dataSources: string;
  /** Standalone chart asset detail. */
  chart: (id: string) => string;
  /** Metric detail. No dedicated page ships yet (matches the reserved
   * `/metrics/:id` href used by the AI agent trace panel); kept in the
   * resolver so lineage navigation targets a single source of truth. */
  metric: (id: string) => string;
  /** Knowledge base (uploaded files: search + query). */
  knowledge: string;
  /** Data Prep — the pipeline management center (notebook entry point). */
  dataPrep: string;
  /** Notebooks — the standalone exploration workspace (list + cell detail). */
  notebooks: string;
  /** Creation handler: mints a notebook (optionally seeded from
   *  `?fileId=` / `?dataset=`) and redirects into it. */
  dataPrepNew: string;
  /** Notebook workspace — standalone route with its own layout. */
  notebook: (id: string) => string;
  /** Catalog focused on one dataset asset. */
  catalogDataset: (id: string) => string;
  /** Catalog focused on one table asset (replaces the retired
   * SQL-editor deep link for the same purpose). */
  explorerTable: (database: string, table: string) => string;
  team: string;
  logs: string;
  billing: string;
};

/** Raw workspace id from the URL (`/w/:workspaceId/...`), if any. Available
 * synchronously during navigation -- before any record resolves. */
export function useUrlWorkspaceId(): string | undefined {
  const pathname = usePathname();
  return pathname.match(/^\/w\/([^/]+)/)?.[1];
}

export function useWorkspaceRoutes(): WorkspaceRouteResolver | null {
  const urlWorkspaceId = useUrlWorkspaceId();
  const { organizations } = useOrgList();
  const storeWorkspaceId = useActiveOrgStore((state) => state.activeOrgId);

  // URL first (it is the source of truth inside the /w/:id subtree),
  // then the stored workspace, then the first org. Unlike the old
  // project resolver there is no per-workspace fetch: workspaces ARE the
  // org list entries, so membership is a local lookup.
  const workspaceId =
    (urlWorkspaceId && organizations.some((org) => org.id === urlWorkspaceId)
      ? urlWorkspaceId
      : undefined) ??
    (storeWorkspaceId && organizations.some((org) => org.id === storeWorkspaceId)
      ? storeWorkspaceId
      : undefined) ??
    organizations[0]?.id;

  if (!workspaceId) return null;

  const base = `/w/${workspaceId}`;
  return {
    workspaceId,
    agent: `${base}/agent`,
    /** Full-page chat history list (opencode sessions-view parity). */
    chats: `${base}/chats`,
    catalog: `${base}/catalog`,
    dataSources: `${base}/data-sources`,
    dashboards: `${base}/dashboards`,
    dashboard: (id: string) => `${base}/dashboards/${id}`,
    models: `${base}/models`,
    modelCanvas: `${base}/models/canvas`,
    model: (id: string) => `${base}/models/${id}`,
    settings: `${base}/general`,
    chart: (id: string) => `${base}/charts/${id}`,
    metric: (id: string) => `${base}/metrics/${id}`,
    knowledge: `${base}/knowledge`,
    dataPrep: `${base}/data-prep`,
    notebooks: `${base}/notebooks`,
    dataPrepNew: `${base}/data-prep/new`,
    notebook: (id: string) => `${base}/notebooks/${id}`,
    catalogDataset: (id: string) => `${base}/catalog?datasetId=${encodeURIComponent(id)}`,
    // The legacy SQL Editor is retired; deep links into a specific table
    // land in the Catalog Explorer instead.
    explorerTable: (database: string, table: string) => {
      const params = new URLSearchParams({ database, table });
      return `${base}/catalog?${params.toString()}`;
    },
    team: `${base}/team`,
    logs: `${base}/logs`,
    billing: `${base}/billing`
  };
}
