import { queryOptions } from '@tanstack/react-query';

import { listConnections } from '@/components/data-sources/connections';

export const dataSourceKeys = {
  all: ['data-connections'] as const,
  /** Connections visible in the current workspace. Shares the key prefix
   *  with the Data Sources dialog's own query so its post-save
   *  invalidations refresh this page too (and vice versa). */
  list: (workspaceId: string) => [...dataSourceKeys.all, workspaceId] as const
};

/** All manageable connections in the current workspace. */
export const dataSourceConnectionsQueryOptions = (workspaceId: string) =>
  queryOptions({
    queryKey: dataSourceKeys.list(workspaceId),
    queryFn: () => listConnections().catch(() => []),
    staleTime: 30_000
  });
