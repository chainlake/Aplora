import { queryOptions } from '@tanstack/react-query';

import { getApp, listApps, listAppVersions, type AppScope } from './apps';

export const appKeys = {
  all: ['apps'] as const,
  list: () => [...appKeys.all, 'list'] as const,
  detail: (id: string) => [...appKeys.all, 'detail', id] as const,
  versions: (id: string) => [...appKeys.all, 'versions', id] as const
};

export const appsQueryOptions = (options?: { limit?: number }) =>
  queryOptions({
    queryKey: [...appKeys.list(), options?.limit ?? 50],
    queryFn: () => listApps(options),
    staleTime: 30_000
  });

export const appDetailQueryOptions = (id: string) =>
  queryOptions({
    queryKey: appKeys.detail(id),
    queryFn: () => getApp(id),
    staleTime: 30_000
  });

export const appVersionsQueryOptions = (id: string) =>
  queryOptions({
    queryKey: appKeys.versions(id),
    queryFn: () => listAppVersions(id),
    staleTime: 30_000
  });

export type { AppScope };
