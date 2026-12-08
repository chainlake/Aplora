'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';

import { Icons } from '@/components/icons';
import { useDebounce } from '@/hooks/use-debounce';
import { catalogSearchQueryOptions, type CatalogSearchItem } from '../api/catalog';
import type { CatalogSelection } from './catalog-tree';

/**
 * Unified catalog search results, rendered at the top of the tree while a
 * query is active. Server-driven (gateway fans out over connections,
 * datasets, models, metrics, and volume files); the static tree below keeps
 * its own client-side filter. Selecting a result navigates to the same
 * detail the tree would open.
 */
export function CatalogSearchResults({
  query,
  onSelect
}: {
  query: string;
  onSelect: (selection: CatalogSelection) => void;
}) {
  const { t } = useTranslation();
  const debounced = useDebounce(query.trim(), 300);
  const searchQuery = useQuery({
    ...catalogSearchQueryOptions(debounced, 'all'),
    enabled: debounced.length >= 2
  });
  const items = React.useMemo(() => searchQuery.data?.items ?? [], [searchQuery.data]);

  if (debounced.length < 2) return null;

  return (
    <div className='mb-1' data-testid='catalog-search-results'>
      <p className='text-muted-foreground px-1.5 pt-1 pb-0.5 text-xs font-medium'>
        {t('catalog.searchResults')}
      </p>
      {searchQuery.isLoading && (
        <p className='text-muted-foreground px-1.5 py-1 text-xs'>{t('catalog.searching')}</p>
      )}
      {searchQuery.error instanceof Error && (
        <p className='text-destructive px-1.5 py-1 text-xs'>{t('catalog.searchFailed')}</p>
      )}
      {!searchQuery.isLoading && !(searchQuery.error instanceof Error) && items.length === 0 && (
        <p className='text-muted-foreground px-1.5 py-1 text-xs'>{t('catalog.searchEmpty')}</p>
      )}
      <ul className='flex flex-col gap-0.5'>
        {items.map((item) => (
          <li key={`${item.kind}:${item.fqn}`}>
            <button
              type='button'
              onClick={() => {
                const selection = resultToSelection(item);
                if (selection) onSelect(selection);
              }}
              title={item.fqn}
              className='flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-left text-xs hover:bg-accent/40'
            >
              <ResultIcon kind={item.kind} />
              <span className='min-w-0 flex-1 truncate'>{item.name}</span>
              <span className='text-muted-foreground max-w-32 shrink-0 truncate font-mono text-xs'>
                {item.catalog}
                {item.schema ? `.${item.schema}` : ''}
              </span>
            </button>
          </li>
        ))}
      </ul>
      {searchQuery.data?.truncated === true && (
        <p className='text-muted-foreground px-1.5 py-0.5 text-xs'>
          {t('catalog.searchTruncated')}
        </p>
      )}
    </div>
  );
}

function ResultIcon({ kind }: { kind: CatalogSearchItem['kind'] }) {
  switch (kind) {
    case 'table':
    case 'view':
      return <Icons.table className='text-muted-foreground size-3.5 shrink-0' />;
    case 'volume':
      return <Icons.post className='text-muted-foreground size-3.5 shrink-0' />;
    case 'model':
      return <Icons.box className='text-muted-foreground size-3.5 shrink-0' />;
    case 'metric':
      return <Icons.chartLine className='text-muted-foreground size-3.5 shrink-0' />;
    case 'catalog':
    case 'schema':
      return <Icons.database className='text-muted-foreground size-3.5 shrink-0' />;
    default:
      return <Icons.database className='text-muted-foreground size-3.5 shrink-0' />;
  }
}

/** Maps a unified search hit onto the existing tree selection model.
 *  Branch on catalog/source (gateway kinds have no 'dataset'): a
 *  `chainlake.datasets` table is a managed dataset, a `volume` object is a
 *  file, everything else follows its kind. */
export function resultToSelection(item: CatalogSearchItem): CatalogSelection | null {
  if (item.catalog === 'chainlake' && item.schema === 'datasets') {
    if (item.source.type !== 'dataset') return null;
    return { kind: 'dataset', datasetId: item.source.id, name: item.name };
  }
  if (item.catalog === 'chainlake' && item.schema === 'metrics') {
    if (item.kind === 'model' && item.source.type === 'model') {
      return { kind: 'model', modelId: item.source.id, name: item.name };
    }
    if (item.kind === 'metric' && item.parent) {
      return { kind: 'model', modelId: item.parent.id, name: item.name };
    }
    return null;
  }
  switch (item.kind) {
    case 'table':
    case 'view':
      if (!item.database) return null;
      return {
        kind: 'table',
        database: item.database,
        schema: item.schema ?? undefined,
        table: item.name,
        connectionId: item.source.type === 'connection' ? item.source.id : null
      };
    case 'volume':
      return { kind: 'file', fileId: item.source.id, name: item.name };
    case 'catalog':
      return { kind: 'catalog', connectionId: item.source.id, name: item.name };
    default:
      return null;
  }
}
