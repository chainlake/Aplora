import { queryOptions } from '@tanstack/react-query';

import { gatewayFetch } from '@/lib/gateway-client';

export type CatalogObjectKind =
  | 'catalog'
  | 'schema'
  | 'table'
  | 'view'
  | 'volume'
  | 'model'
  | 'metric';

export interface CatalogSearchItem {
  kind: CatalogObjectKind;
  fqn: string;
  catalog: string;
  schema: string | null;
  database: string | null;
  name: string;
  description: string | null;
  owner: string | null;
  updatedAt: string | null;
  source: { type: 'connection' | 'dataset' | 'upload' | 'model' | 'metric'; id: string };
  parent?: { type: 'model'; id: string };
  flags: { readOnly: boolean; queryable: boolean };
}

export interface CatalogTreeObject {
  name: string;
  kind: CatalogObjectKind;
  fqn: string;
  source: { type: 'dataset' | 'model' | 'metric'; id: string } | null;
  parent?: { type: 'model'; id: string };
}

export interface CatalogTreeSchema {
  name: string;
  objects: CatalogTreeObject[] | null;
  lazy: boolean;
  database: string | null;
  schema: string | null;
}

export interface CatalogTreeCatalog {
  name: string;
  kind: 'foreign' | 'system';
  description: string | null;
  connectionId: string | null;
  schemas: CatalogTreeSchema[];
}

type ApiResponse<T> = { success: true; data: T } | { success: false; error?: { message?: string } };

async function catalogRequest<T>(path: string, fallbackMessage: string): Promise<T> {
  const response = await gatewayFetch(path);
  const payload = (await response.json()) as ApiResponse<T>;
  if (!response.ok || !payload.success) {
    throw new Error(!payload.success ? payload.error?.message || fallbackMessage : fallbackMessage);
  }
  return payload.data;
}

export const catalogKeys = {
  all: ['catalog'] as const,
  tree: () => [...catalogKeys.all, 'tree'] as const,
  search: (query: string, kind: string) => [...catalogKeys.all, 'search', query, kind] as const
};

/** Unified tree: system catalogs with objects, foreign/volume schemas lazy. */
export function catalogTreeQueryOptions() {
  return queryOptions({
    queryKey: catalogKeys.tree(),
    queryFn: () =>
      catalogRequest<{ catalogs: CatalogTreeCatalog[] }>(
        '/api/catalog/tree',
        'Unable to load the catalog tree.'
      ).then((data) => data.catalogs),
    staleTime: 30_000
  });
}

export function catalogSearchQueryOptions(query: string, kind: string) {
  return queryOptions({
    queryKey: catalogKeys.search(query, kind),
    queryFn: () =>
      catalogRequest<{ items: CatalogSearchItem[]; truncated: boolean }>(
        `/api/catalog/search?q=${encodeURIComponent(query)}&kind=${encodeURIComponent(kind)}&limit=50`,
        'Catalog search failed.'
      ),
    enabled: query.trim().length > 0,
    staleTime: 30_000
  });
}
