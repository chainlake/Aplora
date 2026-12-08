'use client';

import { useQueries, useQuery } from '@tanstack/react-query';

import {
  explorerConnectionsQueryOptions,
  explorerDatabasesQueryOptions
} from '@/features/sql-editor/api/queries';
import type { ExplorerConnection, ExplorerDatabaseNode } from '@/features/sql-editor/api/types';

/**
 * Flat database list for the notebook SQL editor's completion. Reuses the
 * explorer metadata queries (no new backend capability); each visible
 * connection contributes its databases, so `db.table` completion works
 * across sources the same way the legacy SQL Editor sidebar did. Also
 * returns the connections themselves so each cell can pin its execution
 * target (pipeline sources vs. one external connection).
 */
export function useNotebookDatabases(workspaceId: string): {
  databases: ExplorerDatabaseNode[];
  connections: ExplorerConnection[];
  isLoading: boolean;
} {
  const connectionsQuery = useQuery(explorerConnectionsQueryOptions(workspaceId));
  const connections = (connectionsQuery.data ?? []).slice(0, 8);

  const databaseQueries = useQueries({
    queries: connections.map((connection) =>
      explorerDatabasesQueryOptions(workspaceId, connection.id)
    ),
    combine: (results) => ({
      isLoading: results.some((result) => result.isLoading),
      data: results.flatMap((result) => result.data?.databases ?? [])
    })
  });

  return {
    databases: databaseQueries.data,
    connections: connectionsQuery.data ?? [],
    isLoading: connectionsQuery.isLoading || databaseQueries.isLoading
  };
}
