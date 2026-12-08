'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';

import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { ErrorState } from '@/components/ui/error-state';
import { cn } from '@/lib/utils';
import {
  explorerSchemasQueryOptions,
  explorerTablesQueryOptions
} from '@/features/sql-editor/api/queries';
import { knowledgeListQueryOptions } from '@/features/knowledge/api/queries';
import type { KnowledgeFile } from '@/features/knowledge/api/types';
import { filterCatalogNames } from '../utils/filter';
import { useWorkspaceRoutes } from '@/features/workspaces/hooks/use-workspace-routes';
import { useRouter } from '@/spa/router';
import { LearningBadge } from '@/features/knowledge/components/learning-badge';
import { volumeFoldersQueryOptions, type VolumeFolder } from '../api/volumes';
import type { QuickAccessEntry } from '../lib/catalog-quick-access';
import { catalogTreeQueryOptions } from '../api/catalog';
import { CatalogSearchResults } from './catalog-search';

/**
 * Connection display name for a connection id (FQN catalog segment),
 * resolved from the unified tree cache. Null while loading or unknown.
 */
export function useCatalogConnectionName(connectionId: string | null | undefined): string | null {
  const treeQuery = useQuery({
    ...catalogTreeQueryOptions(),
    enabled: Boolean(connectionId)
  });
  if (!connectionId) return null;
  return (
    (treeQuery.data ?? []).find((catalog) => catalog.connectionId === connectionId)?.name ?? null
  );
}

/**
 * Catalog Explorer tree — Databricks-style three-level navigation.
 *
 *   当前工作空间 (workspace root)
 *   ├── 快速访问 (favorites + recent, browser-local shortcuts)
 *   ├── server search results (while typing, gateway fan-out)
 *   ├── chainlake (system catalog: datasets + metrics objects)
 *   ├── volume (R2 files; folders expand to files)
 *   └── <connection> (foreign catalog: schemas → lazily loaded tables)
 *
 * Structure comes from a single `GET /api/catalog/tree` call. Only the
 * foreign-table level stays lazy (existing explorer queries), everything
 * else renders from the tree response — no N-query fan-out.
 */
export type CatalogSelection =
  | { kind: 'home' }
  | { kind: 'catalog'; connectionId: string; name: string }
  | { kind: 'volume' }
  | { kind: 'folder'; folderId: string; name: string; path: string }
  | { kind: 'database'; database: string; connectionId: string | null }
  | { kind: 'schema'; database: string; schema: string; connectionId: string | null }
  | { kind: 'table'; database: string; schema?: string; table: string; connectionId: string | null }
  | { kind: 'file'; fileId: string; name: string }
  | { kind: 'dataset'; datasetId: string; name: string }
  | { kind: 'model'; modelId: string; name: string };

export type CatalogTypeFilter = 'all' | 'table' | 'model' | 'volume';

function fileIcon(kind: KnowledgeFile['kind']) {
  if (kind === 'table') return Icons.table;
  if (kind === 'image') return Icons.media;
  if (kind === 'document') return Icons.post;
  return Icons.fileZip;
}

export function matchesType(kind: CatalogSelection['kind'], filter: CatalogTypeFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'table')
    return (
      kind === 'table' ||
      kind === 'schema' ||
      kind === 'dataset' ||
      kind === 'database' ||
      kind === 'catalog'
    );
  if (filter === 'model') return kind === 'model';
  return kind === 'volume' || kind === 'folder' || kind === 'file';
}

export function CatalogTree({
  workspaceId,
  workspaceName,
  search,
  typeFilter,
  selection,
  favorites,
  recent,
  onSelect
}: {
  workspaceId: string;
  workspaceName: string;
  search: string;
  typeFilter: CatalogTypeFilter;
  selection: CatalogSelection | null;
  favorites: QuickAccessEntry[];
  recent: QuickAccessEntry[];
  onSelect: (selection: CatalogSelection) => void;
}) {
  const { t } = useTranslation();
  const routes = useWorkspaceRoutes();
  const router = useRouter();
  const treeQuery = useQuery({
    ...catalogTreeQueryOptions(),
    enabled: Boolean(workspaceId)
  });
  const catalogs = React.useMemo(() => treeQuery.data ?? [], [treeQuery.data]);
  const chainlake = React.useMemo(() => catalogs.find((c) => c.name === 'chainlake'), [catalogs]);
  const volumeCatalog = React.useMemo(() => catalogs.find((c) => c.name === 'volume'), [catalogs]);
  const foreignCatalogs = React.useMemo(
    () => catalogs.filter((c) => c.kind === 'foreign'),
    [catalogs]
  );
  const datasetObjects = React.useMemo(
    () => chainlake?.schemas.find((s) => s.name === 'datasets')?.objects ?? [],
    [chainlake]
  );
  const metricObjects = React.useMemo(
    () => chainlake?.schemas.find((s) => s.name === 'metrics')?.objects ?? [],
    [chainlake]
  );
  const knowledgeQuery = useQuery({
    ...knowledgeListQueryOptions({ limit: 200 }),
    enabled: Boolean(workspaceId)
  });
  const foldersQuery = useQuery({
    ...volumeFoldersQueryOptions(),
    enabled: Boolean(workspaceId)
  });

  const files = React.useMemo(() => knowledgeQuery.data?.files ?? [], [knowledgeQuery.data]);
  const folders = React.useMemo(() => foldersQuery.data ?? [], [foldersQuery.data]);
  const rootFolders = React.useMemo(() => folders.filter((f) => f.parentId === null), [folders]);
  const childrenByParent = React.useMemo(() => {
    const map = new Map<string, VolumeFolder[]>();
    for (const folder of folders) {
      if (folder.parentId === null) continue;
      const list = map.get(folder.parentId) ?? [];
      list.push(folder);
      map.set(folder.parentId, list);
    }
    return map;
  }, [folders]);
  const rootFiles = React.useMemo(() => files.filter((f) => !f.folderId), [files]);
  const filesByFolder = React.useMemo(() => {
    const map = new Map<string, KnowledgeFile[]>();
    for (const file of files) {
      if (!file.folderId) continue;
      const list = map.get(file.folderId) ?? [];
      list.push(file);
      map.set(file.folderId, list);
    }
    return map;
  }, [files]);

  const normalizedSearch = search.trim().toLowerCase();
  const searching = normalizedSearch !== '';

  const showTables = typeFilter === 'all' || typeFilter === 'table';
  const showModels = typeFilter === 'all' || typeFilter === 'model';
  const showVolume = typeFilter === 'all' || typeFilter === 'volume';

  return (
    <div className='flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto p-2'>
      {/* Root: current workspace. */}
      <div className='flex h-8 items-center gap-1.5 rounded-md px-2 text-xs font-semibold'>
        <Icons.buildingCommunity className='text-muted-foreground size-4 shrink-0' />
        <span className='truncate' title={workspaceName}>
          {t('catalog.currentWorkspace')}
        </span>
      </div>

      <div className='ml-3.5 border-l border-border py-0.5 pl-1.5'>
        {/* Quick access: favorites + recent. */}
        <button
          type='button'
          onClick={() => onSelect({ kind: 'home' })}
          className={cn(
            'flex h-7 w-full items-center gap-1.5 rounded-md px-1.5 text-left text-xs hover:bg-accent/40',
            selection?.kind === 'home' && 'bg-accent/60'
          )}
        >
          <Icons.star className='text-muted-foreground size-3.5 shrink-0' />
          <span className='truncate font-medium'>{t('catalog.quickAccess')}</span>
        </button>
        {selection?.kind === 'home' || searching ? (
          <div className='ml-3.5 border-l border-border py-0.5 pl-1.5'>
            <QuickAccessList
              entries={favorites.filter(
                (e) => !searching || e.label.toLowerCase().includes(normalizedSearch)
              )}
              emptyLabel={t('catalog.noFavorites')}
              onSelect={onSelect}
            />
            <p className='text-muted-foreground px-1.5 pt-1.5 text-xs font-medium'>
              {t('catalog.recentAccess')}
            </p>
            <QuickAccessList
              entries={recent
                .filter((e) => !searching || e.label.toLowerCase().includes(normalizedSearch))
                .slice(0, 10)}
              emptyLabel={t('catalog.noRecent')}
              onSelect={onSelect}
            />
          </div>
        ) : null}

        {/* Server search results (gateway fan-out over every catalog branch);
            the static tree below keeps its own client-side filter. */}
        {searching && <CatalogSearchResults query={search} onSelect={onSelect} />}

        {treeQuery.isLoading && catalogs.length === 0 && (
          <div className='flex flex-col gap-1 p-1' aria-label={t('catalog.loadingTree')}>
            {[0, 1, 2].map((index) => (
              <Skeleton key={index} className='h-7 w-full rounded-md' />
            ))}
          </div>
        )}
        {treeQuery.error instanceof Error && catalogs.length === 0 && (
          <ErrorState error={treeQuery.error} onRetry={() => void treeQuery.refetch()} />
        )}

        {/* chainlake system catalog: managed datasets + semantic objects. */}
        {(showTables || showModels) && chainlake && (
          <CatalogGroupNode
            icon={Icons.box}
            label='chainlake'
            note={t('catalog.systemCatalogNote')}
            defaultExpanded
            forceOpen={searching}
          >
            {showTables && (
              <CatalogGroupNode
                icon={Icons.table}
                label={t('catalog.sectionDatasets')}
                defaultExpanded
                forceOpen={searching}
                count={datasetObjects.length}
              >
                {filterCatalogNames(
                  datasetObjects.map((d) => ({ name: d.name })),
                  search
                ).map((dataset) => {
                  const source = datasetObjects.find((d) => d.name === dataset.name)?.source;
                  if (!source) return null;
                  return (
                    <button
                      key={dataset.name}
                      type='button'
                      onClick={() =>
                        onSelect({ kind: 'dataset', datasetId: source.id, name: dataset.name })
                      }
                      className={cn(
                        'flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-left text-xs hover:bg-accent/40',
                        selection?.kind === 'dataset' &&
                          selection.datasetId === source.id &&
                          'bg-accent/60'
                      )}
                    >
                      <Icons.table className='text-muted-foreground size-3.5 shrink-0' />
                      <span className='truncate'>{dataset.name}</span>
                    </button>
                  );
                })}
              </CatalogGroupNode>
            )}
            {showModels && (
              <CatalogGroupNode
                icon={Icons.box}
                label={t('catalog.sectionModels')}
                defaultExpanded
                forceOpen={searching}
                count={metricObjects.length}
              >
                {filterCatalogNames(
                  metricObjects.map((m) => ({ name: m.name })),
                  search
                ).map((metric) => {
                  const obj = metricObjects.find((m) => m.name === metric.name);
                  if (!obj || !obj.source) return null;
                  const targetModelId = obj.kind === 'metric' ? obj.parent?.id : obj.source.id;
                  if (!targetModelId) return null;
                  return (
                    <button
                      key={`${obj.kind}:${metric.name}`}
                      type='button'
                      onClick={() =>
                        onSelect({ kind: 'model', modelId: targetModelId, name: metric.name })
                      }
                      className={cn(
                        'flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-left text-xs hover:bg-accent/40',
                        selection?.kind === 'model' &&
                          selection.modelId === targetModelId &&
                          'bg-accent/60'
                      )}
                    >
                      <Icons.box className='text-muted-foreground size-3.5 shrink-0' />
                      <span className='truncate'>{metric.name}</span>
                    </button>
                  );
                })}
              </CatalogGroupNode>
            )}
          </CatalogGroupNode>
        )}

        {/* Volume catalog (R2 files). Folders + files keep their existing
            lazy editors; the tree only contributes the catalog grouping. */}
        {showVolume && volumeCatalog && (
          <CatalogGroupNode
            icon={Icons.inbox}
            label='volume'
            note={t('catalog.volumeRoot')}
            forceOpen={searching}
            count={files.length}
            active={selection?.kind === 'volume'}
            onSelect={() => onSelect({ kind: 'volume' })}
          >
            {searching ? (
              <VolumeFileList files={files} selection={selection} onSelect={onSelect} />
            ) : (
              <>
                {rootFolders.map((folder) => (
                  <CatalogFolderNode
                    key={folder.id}
                    folder={folder}
                    childrenByParent={childrenByParent}
                    filesByFolder={filesByFolder}
                    selection={selection}
                    onSelect={onSelect}
                  />
                ))}
                <VolumeFileList files={rootFiles} selection={selection} onSelect={onSelect} />
              </>
            )}
            {!knowledgeQuery.isLoading && files.length === 0 && folders.length === 0 && (
              <p className='text-muted-foreground px-1.5 py-1 text-xs'>
                {t('catalog.volumeEmpty')}
              </p>
            )}
          </CatalogGroupNode>
        )}

        {/* Foreign catalogs: one per visible data connection, schemas from
            the tree, tables lazy-loaded on expand (existing queries). */}
        {showTables &&
          foreignCatalogs.map((catalog) => {
            const active =
              selection?.kind === 'catalog' && selection.connectionId === catalog.connectionId;
            const visibleSchemas = filterCatalogNames(
              catalog.schemas.map((s) => ({ name: s.name })),
              search
            );
            return (
              <div key={catalog.connectionId ?? catalog.name}>
                <CatalogGroupNode
                  icon={Icons.database}
                  label={catalog.name}
                  forceOpen={searching}
                  active={active}
                  onSelect={
                    catalog.connectionId
                      ? () =>
                          onSelect({
                            kind: 'catalog',
                            connectionId: catalog.connectionId as string,
                            name: catalog.name
                          })
                      : undefined
                  }
                >
                  {visibleSchemas.map((schema) => {
                    const full = catalog.schemas.find((s) => s.name === schema.name);
                    if (!full || !catalog.connectionId) return null;
                    if (full.schema === null) {
                      return (
                        <CatalogDatabaseNode
                          key={schema.name}
                          workspaceId={workspaceId}
                          database={full.database ?? schema.name}
                          hasSchemas={false}
                          connectionId={catalog.connectionId}
                          search={search}
                          selection={selection}
                          onSelect={onSelect}
                        />
                      );
                    }
                    return (
                      <CatalogSchemaNode
                        key={schema.name}
                        workspaceId={workspaceId}
                        database={full.database ?? ''}
                        schema={full.schema}
                        connectionId={catalog.connectionId}
                        search={search}
                        selection={selection}
                        onSelect={onSelect}
                      />
                    );
                  })}
                  {visibleSchemas.length === 0 && (
                    <p className='text-muted-foreground px-1.5 py-1 text-xs'>
                      {t('catalog.groupEmpty')}
                    </p>
                  )}
                </CatalogGroupNode>
              </div>
            );
          })}
        {showTables && foreignCatalogs.length === 0 && !treeQuery.isLoading && !searching && (
          <div className='rounded-md border border-dashed border-border/70 px-2 py-3 text-center'>
            <p className='text-xs font-medium'>{t('catalog.noDataSourceTitle')}</p>
            <p className='text-muted-foreground mt-0.5 text-xs'>{t('catalog.noDataSourceHint')}</p>
            {/* Display-only: connections are created on the Data Sources
                page; the Catalog never opens the connection dialog. */}
            <Button
              size='sm'
              variant='outline'
              className='mt-2 h-7 text-xs'
              onClick={() => router.push(routes?.dataSources ?? '/data-sources')}
            >
              <Icons.database className='size-3.5' />
              {t('catalog.goToDataSources')}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}

function QuickAccessList({
  entries,
  emptyLabel,
  onSelect
}: {
  entries: QuickAccessEntry[];
  emptyLabel: string;
  onSelect: (selection: CatalogSelection) => void;
}) {
  const { t } = useTranslation();
  if (entries.length === 0) {
    return <p className='text-muted-foreground px-1.5 py-1 text-xs'>{emptyLabel}</p>;
  }
  return (
    <ul className='flex flex-col gap-0.5'>
      {entries.map((entry) => (
        <li key={entry.id}>
          <button
            type='button'
            onClick={() => onSelect(quickAccessToSelection(entry))}
            title={`${entry.label} · ${entry.detail}`}
            className='flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-left text-xs hover:bg-accent/40'
          >
            <Icons.history className='text-muted-foreground size-3.5 shrink-0' />
            <span className='min-w-0 flex-1 truncate'>{entry.label}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function quickAccessToSelection(entry: QuickAccessEntry): CatalogSelection {
  const [kind, ...rest] = entry.id.split(':');
  const id = rest.join(':');
  switch (kind) {
    case 'file':
      return { kind: 'file', fileId: id, name: entry.label };
    case 'folder':
      return { kind: 'folder', folderId: id, name: entry.label, path: entry.detail };
    case 'volume':
      return { kind: 'volume' };
    case 'dataset':
      return { kind: 'dataset', datasetId: id, name: entry.label };
    case 'model':
      return { kind: 'model', modelId: id, name: entry.label };
    case 'table': {
      const [database, schema, table, connectionId] = id.split('|');
      return {
        kind: 'table',
        database,
        schema: schema || undefined,
        table,
        connectionId: connectionId || null
      };
    }
    case 'database': {
      const [database, connectionId] = id.split('|');
      return { kind: 'database', database, connectionId: connectionId || null };
    }
    case 'schema': {
      const [database, schema, connectionId] = id.split('|');
      return { kind: 'schema', database, schema, connectionId: connectionId || null };
    }
    case 'catalog':
      return { kind: 'catalog', connectionId: id, name: entry.label };
    default:
      return { kind: 'home' };
  }
}

export function quickAccessIdFor(selection: CatalogSelection): string | null {
  switch (selection.kind) {
    case 'volume':
      return 'volume:root';
    case 'file':
      return `file:${selection.fileId}`;
    case 'folder':
      return `folder:${selection.folderId}`;
    case 'dataset':
      return `dataset:${selection.datasetId}`;
    case 'model':
      return `model:${selection.modelId}`;
    case 'table':
      return `table:${selection.database}|${selection.schema ?? ''}|${selection.table}|${selection.connectionId ?? ''}`;
    case 'database':
      return `database:${selection.database}|${selection.connectionId ?? ''}`;
    case 'schema':
      return `schema:${selection.database}|${selection.schema}|${selection.connectionId ?? ''}`;
    case 'catalog':
      return `catalog:${selection.connectionId}`;
    default:
      return null;
  }
}

/** Collapsible group node with optional count, note, and selection action. */
function CatalogGroupNode({
  icon: Icon,
  label,
  note,
  count,
  active,
  defaultExpanded,
  forceOpen,
  onSelect,
  children
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  note?: string;
  count?: number;
  active?: boolean;
  defaultExpanded?: boolean;
  /** While searching, groups stay open so matches are visible. */
  forceOpen?: boolean;
  onSelect?: () => void;
  children: React.ReactNode;
}) {
  const [expanded, setExpanded] = React.useState(Boolean(defaultExpanded));
  const open = expanded || forceOpen === true;
  return (
    <div>
      <div
        className={cn(
          'flex h-7 w-full items-center rounded-md px-1.5 text-left text-xs hover:bg-accent/40',
          active && 'bg-accent/60'
        )}
      >
        <button
          type='button'
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className='flex shrink-0 cursor-pointer items-center rounded-xs px-0.5'
        >
          <Icons.chevronRight
            className={cn('size-3 transition-transform', expanded && 'rotate-90')}
          />
        </button>
        {onSelect ? (
          <button
            type='button'
            onClick={onSelect}
            className='flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left'
          >
            <Icon className='text-muted-foreground size-3.5 shrink-0' />
            <span className='truncate font-medium'>{label}</span>
            {note && <span className='text-muted-foreground truncate text-xs'>({note})</span>}
            {count !== undefined && count > 0 && (
              <span className='bg-muted text-muted-foreground rounded-full px-1.5 py-px text-xs font-medium tabular-nums'>
                {count}
              </span>
            )}
          </button>
        ) : (
          <span className='flex min-w-0 flex-1 items-center gap-1.5'>
            <Icon className='text-muted-foreground size-3.5 shrink-0' />
            <span className='truncate font-medium'>{label}</span>
            {note && <span className='text-muted-foreground truncate text-xs'>({note})</span>}
            {count !== undefined && count > 0 && (
              <span className='bg-muted text-muted-foreground rounded-full px-1.5 py-px text-xs font-medium tabular-nums'>
                {count}
              </span>
            )}
          </span>
        )}
      </div>
      {open && <div className='ml-3.5 border-l border-border py-0.5 pl-1.5'>{children}</div>}
    </div>
  );
}

function VolumeFileList({
  files,
  selection,
  onSelect
}: {
  files: KnowledgeFile[];
  selection: CatalogSelection | null;
  onSelect: (selection: CatalogSelection) => void;
}) {
  return (
    <ul className='flex flex-col gap-0.5'>
      {filterCatalogNames(
        files.map((f) => ({ name: f.name, fileId: f.fileId, status: f.status, kind: f.kind })),
        ''
      ).map((file) => {
        const Icon = fileIcon(file.kind);
        return (
          <li key={file.fileId}>
            <button
              type='button'
              onClick={() => onSelect({ kind: 'file', fileId: file.fileId, name: file.name })}
              title={file.name}
              className={cn(
                'flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-left text-xs hover:bg-accent/40',
                selection?.kind === 'file' && selection.fileId === file.fileId && 'bg-accent/60'
              )}
            >
              <Icon className='text-muted-foreground size-3.5 shrink-0' />
              <span className='min-w-0 flex-1 truncate'>{file.name}</span>
              {file.status && file.status !== 'ready' && <LearningBadge status={file.status} />}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function CatalogFolderNode({
  folder,
  childrenByParent,
  filesByFolder,
  selection,
  onSelect
}: {
  folder: VolumeFolder;
  childrenByParent: Map<string, VolumeFolder[]>;
  filesByFolder: Map<string, KnowledgeFile[]>;
  selection: CatalogSelection | null;
  onSelect: (selection: CatalogSelection) => void;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = React.useState(false);
  const children = childrenByParent.get(folder.id) ?? [];
  const files = filesByFolder.get(folder.id) ?? [];
  const active = selection?.kind === 'folder' && selection.folderId === folder.id;
  return (
    <div>
      <div
        className={cn(
          'flex h-7 w-full items-center rounded-md px-1.5 text-left text-xs hover:bg-accent/40',
          active && 'bg-accent/60'
        )}
      >
        <button
          type='button'
          aria-label={expanded ? t('catalog.collapseNode') : t('catalog.expandNode')}
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className='flex shrink-0 cursor-pointer items-center rounded-xs px-0.5'
        >
          <Icons.chevronRight
            className={cn('size-3 transition-transform', expanded && 'rotate-90')}
          />
        </button>
        <button
          type='button'
          onClick={() =>
            onSelect({ kind: 'folder', folderId: folder.id, name: folder.name, path: folder.path })
          }
          title={folder.path}
          className='flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left'
        >
          <Icons.folder className='text-muted-foreground size-3.5 shrink-0' />
          <span className='truncate'>{folder.name}</span>
          {folder.fileCount > 0 && (
            <span className='bg-muted text-muted-foreground rounded-full px-1 py-px text-xs tabular-nums'>
              {folder.fileCount}
            </span>
          )}
        </button>
      </div>
      {expanded && (children.length > 0 || files.length > 0) && (
        <div className='ml-3.5 border-l border-border py-0.5 pl-1.5'>
          {children.map((child) => (
            <CatalogFolderNode
              key={child.id}
              folder={child}
              childrenByParent={childrenByParent}
              filesByFolder={filesByFolder}
              selection={selection}
              onSelect={onSelect}
            />
          ))}
          <VolumeFileList files={files} selection={selection} onSelect={onSelect} />
        </div>
      )}
    </div>
  );
}

function CatalogDatabaseNode({
  workspaceId,
  database,
  hasSchemas,
  connectionId,
  search,
  selection,
  onSelect
}: {
  workspaceId: string;
  database: string;
  hasSchemas: boolean;
  connectionId: string | null;
  search: string;
  selection: CatalogSelection | null;
  onSelect: (selection: CatalogSelection) => void;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = React.useState(false);
  const open = expanded || search.trim() !== '';
  const schemasQuery = useQuery({
    ...explorerSchemasQueryOptions(workspaceId, database, connectionId),
    enabled: Boolean(workspaceId && open && hasSchemas)
  });
  const tablesQuery = useQuery({
    ...explorerTablesQueryOptions(workspaceId, database, undefined, connectionId),
    enabled: Boolean(workspaceId && open && !hasSchemas)
  });
  const tables = React.useMemo(() => tablesQuery.data ?? [], [tablesQuery.data]);
  const visibleTables = filterCatalogNames(
    tables.map((tbl) => ({ name: tbl.name })),
    search
  );
  const selected = selection?.kind === 'database' && selection.database === database;

  return (
    <div>
      <div
        className={cn(
          'flex h-7 w-full items-center rounded-md px-1.5 text-left text-xs hover:bg-accent/40',
          selected && 'bg-accent/60'
        )}
      >
        <button
          type='button'
          aria-label={expanded ? t('catalog.collapseNode') : t('catalog.expandNode')}
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className='flex shrink-0 cursor-pointer items-center rounded-xs px-0.5'
        >
          <Icons.chevronRight
            className={cn('size-3 transition-transform', expanded && 'rotate-90')}
          />
        </button>
        <button
          type='button'
          onClick={() => onSelect({ kind: 'database', database, connectionId })}
          className='flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left'
        >
          <Icons.database className='text-muted-foreground size-3.5 shrink-0' />
          <span className='truncate'>{database}</span>
        </button>
      </div>
      {open && !hasSchemas && (
        <div className='ml-3.5 border-l border-border py-0.5 pl-1.5'>
          {visibleTables.map((tbl) => {
            const active =
              selection?.kind === 'table' &&
              selection.database === database &&
              selection.table === tbl.name;
            return (
              <button
                key={tbl.name}
                type='button'
                onClick={() => onSelect({ kind: 'table', database, table: tbl.name, connectionId })}
                className={cn(
                  'flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-left text-xs hover:bg-accent/40',
                  active && 'bg-accent/60'
                )}
              >
                <Icons.table className='text-muted-foreground size-3.5 shrink-0' />
                <span className='truncate'>{tbl.name}</span>
              </button>
            );
          })}
        </div>
      )}
      {open && hasSchemas && (
        <div className='ml-3.5 border-l border-border py-0.5 pl-1.5'>
          {(schemasQuery.data ?? [])
            .filter(
              (schema) =>
                !search.trim() || schema.name.toLowerCase().includes(search.trim().toLowerCase())
            )
            .map((schema) => (
              <CatalogSchemaNode
                key={schema.name}
                workspaceId={workspaceId}
                database={database}
                schema={schema.name}
                connectionId={connectionId}
                search={search}
                selection={selection}
                onSelect={onSelect}
              />
            ))}
        </div>
      )}
    </div>
  );
}

function CatalogSchemaNode({
  workspaceId,
  database,
  schema,
  connectionId,
  search,
  selection,
  onSelect
}: {
  workspaceId: string;
  database: string;
  schema: string;
  connectionId: string | null;
  search: string;
  selection: CatalogSelection | null;
  onSelect: (selection: CatalogSelection) => void;
}) {
  const [expanded, setExpanded] = React.useState(false);
  const open = expanded || search.trim() !== '';
  const tablesQuery = useQuery({
    ...explorerTablesQueryOptions(workspaceId, database, schema, connectionId),
    enabled: Boolean(workspaceId && open)
  });
  const tables = React.useMemo(() => tablesQuery.data ?? [], [tablesQuery.data]);
  const visibleTables = filterCatalogNames(
    tables.map((tbl) => ({ name: tbl.name })),
    search
  );
  return (
    <div>
      <div
        className={cn(
          'flex h-7 w-full items-center rounded-md px-1.5 text-left text-xs hover:bg-accent/40',
          selection?.kind === 'schema' && selection.schema === schema && 'bg-accent/60'
        )}
      >
        <button
          type='button'
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          className='flex shrink-0 cursor-pointer items-center rounded-xs px-0.5'
        >
          <Icons.chevronRight
            className={cn('size-3 transition-transform', expanded && 'rotate-90')}
          />
        </button>
        <button
          type='button'
          onClick={() => onSelect({ kind: 'schema', database, schema, connectionId })}
          className='flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left'
        >
          <Icons.database className='text-muted-foreground size-3.5 shrink-0' />
          <span className='truncate'>{schema}</span>
        </button>
      </div>
      {open && (
        <div className='ml-3.5 border-l border-border py-0.5 pl-1.5'>
          {visibleTables.map((tbl) => {
            const active =
              selection?.kind === 'table' &&
              selection.database === database &&
              selection.schema === schema &&
              selection.table === tbl.name;
            return (
              <button
                key={tbl.name}
                type='button'
                onClick={() =>
                  onSelect({ kind: 'table', database, schema, table: tbl.name, connectionId })
                }
                className={cn(
                  'flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-left text-xs hover:bg-accent/40',
                  active && 'bg-accent/60'
                )}
              >
                <Icons.table className='text-muted-foreground size-3.5 shrink-0' />
                <span className='truncate'>{tbl.name}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
