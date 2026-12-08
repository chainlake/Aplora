'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';

import { useOrgList } from '@/lib/auth/use-org-list';
import { knowledgeKeys } from '@/features/knowledge/api/queries';
import { volumeKeys, volumeFoldersQueryOptions } from '../api/volumes';
import { CatalogNavPanel } from './catalog-nav-panel';
import type { CatalogSelection, CatalogTypeFilter } from './catalog-tree';
import { CatalogVolumePanel } from './catalog-volume-panel';
import { CatalogDatasetDetail } from './catalog-dataset-detail';
import { CatalogFileDetail } from './catalog-file-detail';
import { CatalogAssetDetail } from './catalog-asset-detail';
import { useCatalogQuickAccess } from '../lib/catalog-quick-access';
import { useQuery } from '@tanstack/react-query';

/**
 * Catalog — the unified explorer for every governed asset in the workspace.
 * DataBuddy-style layout: draggable left navigation panel (Current workspace
 * → Quick access + My workspace → catalogs) and an asset detail panel on
 * the right driven by URL params, so every selection is shareable.
 */
export function CatalogPage({ workspaceId }: { workspaceId: string }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const [search, setSearch] = React.useState('');
  const [typeFilter, setTypeFilter] = React.useState<CatalogTypeFilter>('all');
  const [refreshing, setRefreshing] = React.useState(false);
  const [newFolderRequest, setNewFolderRequest] = React.useState<{
    nonce: number;
    parentId: string | null;
  } | null>(null);

  const { organizations } = useOrgList();
  const workspaceName = organizations.find((org) => org.id === workspaceId)?.name ?? workspaceId;
  const { favorites, recent, isFavorite, toggleFavorite, recordRecent } =
    useCatalogQuickAccess(workspaceId);
  const foldersQuery = useQuery(volumeFoldersQueryOptions());

  const selection: CatalogSelection | null = React.useMemo<CatalogSelection | null>(() => {
    const database = searchParams.get('database');
    const schema = searchParams.get('schema') ?? undefined;
    const table = searchParams.get('table');
    const conn = searchParams.get('conn');
    const fileId = searchParams.get('fileId');
    const datasetId = searchParams.get('datasetId');
    const modelId = searchParams.get('modelId');
    const volume = searchParams.get('volume');
    const folderId = searchParams.get('folderId');
    const catalogId = searchParams.get('catalogId');
    if (catalogId) {
      return { kind: 'catalog', connectionId: catalogId, name: catalogId };
    }
    if (database && table) return { kind: 'table', database, schema, table, connectionId: conn };
    if (database && schema) return { kind: 'schema', database, schema, connectionId: conn };
    if (database) return { kind: 'database', database, connectionId: conn };
    if (fileId) return { kind: 'file', fileId, name: fileId };
    if (datasetId) return { kind: 'dataset', datasetId, name: datasetId };
    if (modelId) return { kind: 'model', modelId, name: modelId };
    if (folderId) {
      const folder = foldersQuery.data?.find((f) => f.id === folderId);
      return { kind: 'folder', folderId, name: folder?.name ?? folderId, path: folder?.path ?? '' };
    }
    if (volume !== null) return { kind: 'volume' };
    return null;
  }, [searchParams, foldersQuery.data]);

  function handleSelect(next: CatalogSelection): void {
    const params = new URLSearchParams();
    if (next.kind === 'table') {
      params.set('database', next.database);
      if (next.schema) params.set('schema', next.schema);
      params.set('table', next.table);
      if (next.connectionId) params.set('conn', next.connectionId);
    } else if (next.kind === 'schema') {
      params.set('database', next.database);
      params.set('schema', next.schema);
      if (next.connectionId) params.set('conn', next.connectionId);
    } else if (next.kind === 'database') {
      params.set('database', next.database);
      if (next.connectionId) params.set('conn', next.connectionId);
    } else if (next.kind === 'volume') {
      params.set('volume', '1');
    } else if (next.kind === 'folder') {
      params.set('folderId', next.folderId);
    } else if (next.kind === 'file') {
      params.set('fileId', next.fileId);
    } else if (next.kind === 'dataset') {
      params.set('datasetId', next.datasetId);
    } else if (next.kind === 'model') {
      params.set('modelId', next.modelId);
    }
    if (next.kind === 'catalog') {
      params.set('catalogId', next.connectionId);
    }
    // 'home' is a tree-only state with no dedicated URL.
    if (next.kind === 'home') return;
    setSearchParams(params);
  }

  function handleRefresh() {
    setRefreshing(true);
    for (const key of [
      knowledgeKeys.all,
      volumeKeys.all,
      ['data-prep'],
      ['models'],
      ['data-explorer']
    ] as const) {
      void queryClient.invalidateQueries({ queryKey: key as unknown as string[] });
    }
    window.setTimeout(() => setRefreshing(false), 800);
  }

  function handleNewFolder() {
    const parentId = selection?.kind === 'folder' ? selection.folderId : null;
    setNewFolderRequest((prev) => ({ nonce: (prev?.nonce ?? 0) + 1, parentId }));
    if (selection?.kind !== 'volume' && selection?.kind !== 'folder') {
      handleSelect({ kind: 'volume' });
    }
  }

  const isAssetDetail =
    selection?.kind === 'home' ||
    selection?.kind === 'catalog' ||
    selection?.kind === 'database' ||
    selection?.kind === 'schema' ||
    selection?.kind === 'table' ||
    selection?.kind === 'dataset' ||
    selection?.kind === 'model';

  return (
    <div className='relative flex h-[calc(100dvh-var(--top-bar-height))] min-h-0 flex-1 overflow-hidden'>
      <CatalogNavPanel
        workspaceId={workspaceId}
        workspaceName={workspaceName}
        search={search}
        onSearchChange={setSearch}
        typeFilter={typeFilter}
        onTypeFilterChange={setTypeFilter}
        selection={selection}
        favorites={favorites}
        recent={recent}
        onSelect={handleSelect}
        onRefresh={handleRefresh}
        onNewFolder={handleNewFolder}
        refreshing={refreshing}
      />
      <section className='min-w-0 flex-1 overflow-y-auto px-4 py-4 md:px-6'>
        {!selection && (
          <div className='text-muted-foreground text-sm'>
            <p className='font-medium'>{t('catalog.emptyTitle')}</p>
            <p className='mt-1 text-xs'>{t('catalog.emptyHint')}</p>
          </div>
        )}
        {(selection?.kind === 'volume' || selection?.kind === 'folder') && (
          <CatalogVolumePanel
            workspaceId={workspaceId}
            folderId={selection.kind === 'folder' ? selection.folderId : null}
            newFolderRequest={newFolderRequest}
            isFavorite={
              selection.kind === 'folder'
                ? isFavorite(`folder:${selection.folderId}`)
                : isFavorite('volume:root')
            }
            onToggleFavorite={() => {
              if (selection.kind === 'folder') {
                toggleFavorite({
                  kind: 'folder',
                  id: `folder:${selection.folderId}`,
                  label: selection.name,
                  detail: selection.path,
                  href: ''
                });
              } else {
                toggleFavorite({
                  kind: 'volume',
                  id: 'volume:root',
                  label: t('catalog.volumeRoot'),
                  detail: t('catalog.volumeRoot'),
                  href: ''
                });
              }
            }}
            onOpenFile={(fileId) => handleSelect({ kind: 'file', fileId, name: fileId })}
            onOpenFolder={(folderId) => {
              if (folderId === null) {
                handleSelect({ kind: 'volume' });
                return;
              }
              handleSelect({
                kind: 'folder',
                folderId,
                name: foldersQuery.data?.find((f) => f.id === folderId)?.name ?? folderId,
                path: foldersQuery.data?.find((f) => f.id === folderId)?.path ?? ''
              });
            }}
          />
        )}
        {selection?.kind === 'file' && (
          <CatalogFileDetail
            fileId={selection.fileId}
            workspaceId={workspaceId}
            isFavorite={isFavorite(`file:${selection.fileId}`)}
            onToggleFavorite={() =>
              toggleFavorite({
                kind: 'file',
                id: `file:${selection.fileId}`,
                label: selection.name,
                detail: selection.name,
                href: ''
              })
            }
          />
        )}
        {isAssetDetail && selection && (
          <CatalogAssetDetail
            workspaceId={workspaceId}
            selection={selection}
            favorites={favorites}
            recent={recent}
            isFavorite={isFavorite}
            onToggleFavorite={toggleFavorite}
            recordRecent={recordRecent}
            onSelect={handleSelect}
          />
        )}
      </section>
    </div>
  );
}
