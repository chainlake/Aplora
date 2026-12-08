import { queryOptions } from '@tanstack/react-query';

import { getDataset, getDatasetVersion, listDatasets } from './service';

export const dataPrepKeys = {
  all: ['data-prep'] as const,
  list: () => [...dataPrepKeys.all, 'list'] as const,
  detail: (id: string) => [...dataPrepKeys.all, 'detail', id] as const,
  version: (datasetId: string, versionId: string) =>
    [...dataPrepKeys.all, 'version', datasetId, versionId] as const
};

/** Every ready dataset visible in the current workspace. */
export const datasetsQueryOptions = () =>
  queryOptions({
    queryKey: dataPrepKeys.list(),
    queryFn: () => listDatasets(),
    staleTime: 30_000
  });

export const datasetQueryOptions = (id: string) =>
  queryOptions({
    queryKey: dataPrepKeys.detail(id),
    queryFn: () => getDataset(id),
    enabled: Boolean(id),
    staleTime: 30_000
  });

export const datasetVersionQueryOptions = (datasetId: string, versionId: string) =>
  queryOptions({
    queryKey: dataPrepKeys.version(datasetId, versionId),
    queryFn: () => getDatasetVersion(datasetId, versionId),
    enabled: Boolean(datasetId && versionId),
    staleTime: 30_000
  });
