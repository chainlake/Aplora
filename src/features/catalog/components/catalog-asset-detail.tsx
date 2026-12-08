'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';

import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from '@/components/ui/table';
import { Skeleton } from '@/components/ui/skeleton';
import { ErrorState } from '@/components/ui/error-state';
import { useAgentPanel } from '@/features/ai-agent/components/agent-panel';
import { useWorkspaceRoutes } from '@/features/workspaces/hooks/use-workspace-routes';
import { useRouter } from '@/spa/router';
import { explorerConnectionsQueryOptions } from '@/features/sql-editor/api/queries';
import {
  explorerDatabaseDetailsQueryOptions,
  explorerDatabasesQueryOptions,
  explorerSchemasQueryOptions,
  explorerTableDetailsQueryOptions,
  explorerTableSampleQueryOptions,
  explorerTablesQueryOptions
} from '@/features/sql-editor/api/queries';
import { datasetQueryOptions } from '@/features/data-prep/api/queries';
import { modelQueryOptions } from '@/features/models/api/queries';

import { AssetHeader, type AssetCrumb } from './asset-header';
import { modelFqn, tableFqn } from '../lib/catalog-fqn';
import { useCatalogConnectionName } from './catalog-tree';
import {
  AssetDescription,
  NoPermissionNote,
  PaginatedAssetTable,
  PermissionRequestDialog,
  type AssetChildRow
} from './asset-detail-tabs';
import { CatalogDatasetDetail } from './catalog-dataset-detail';
import { quickAccessIdFor, type CatalogSelection } from './catalog-tree';
import type { QuickAccessEntry } from '../lib/catalog-quick-access';

/**
 * Unified asset detail for catalog-level nodes (DataBuddy-style right
 * panel): shared header (icon/name/copy/star/breadcrumb/actions) plus
 * 概览/权限/详情 tabs — 数据 assets additionally get 数据预览.
 * Volume / folders / files keep their purpose-built panels; everything
 * else renders here from real backend metadata only.
 */
export function CatalogAssetDetail({
  workspaceId,
  selection,
  favorites,
  recent,
  isFavorite,
  onToggleFavorite,
  recordRecent,
  onSelect
}: {
  workspaceId: string;
  selection: Extract<
    CatalogSelection,
    | { kind: 'home' }
    | { kind: 'catalog' }
    | { kind: 'database' }
    | { kind: 'schema' }
    | { kind: 'table' }
    | { kind: 'dataset' }
    | { kind: 'model' }
  >;
  favorites: QuickAccessEntry[];
  recent: QuickAccessEntry[];
  isFavorite: (id: string) => boolean;
  onToggleFavorite: (entry: Omit<QuickAccessEntry, 'viewedAt'>) => void;
  recordRecent: (entry: Omit<QuickAccessEntry, 'viewedAt'>) => void;
  onSelect: (selection: CatalogSelection) => void;
}) {
  const agentPanel = useAgentPanel();

  const quickId = quickAccessIdFor(selection);
  const favEntry = React.useMemo(() => {
    if (!quickId) return null;
    const [kind] = quickId.split(':');
    return {
      kind: kind ?? '',
      id: quickId,
      label: selectionLabel(selection),
      detail: selectionDetail(selection),
      href: ''
    };
  }, [quickId, selection]);

  React.useEffect(() => {
    if (favEntry) recordRecent(favEntry);
    // Record once per selection change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quickId]);

  function openAgent() {
    agentPanel.open({
      presetPrompt: `I have a question about the ${selection.kind} "${selectionLabel(selection)}" (${selectionDetail(selection)}). `
    });
  }

  const favActive = quickId ? isFavorite(quickId) : false;

  if (selection.kind === 'home') {
    return <QuickAccessHome favorites={favorites} recent={recent} onSelect={onSelect} />;
  }
  if (selection.kind === 'catalog') {
    return (
      <ConnectionDetail
        workspaceId={workspaceId}
        selection={selection}
        isFavorite={favActive}
        onToggleFavorite={() => favEntry && onToggleFavorite(favEntry)}
        onAgent={openAgent}
        onSelect={onSelect}
      />
    );
  }
  if (selection.kind === 'database') {
    return (
      <DatabaseDetail
        workspaceId={workspaceId}
        selection={selection}
        isFavorite={favActive}
        onToggleFavorite={() => favEntry && onToggleFavorite(favEntry)}
        onAgent={openAgent}
        onSelect={onSelect}
      />
    );
  }
  if (selection.kind === 'schema') {
    return (
      <SchemaDetail
        workspaceId={workspaceId}
        selection={selection}
        isFavorite={favActive}
        onToggleFavorite={() => favEntry && onToggleFavorite(favEntry)}
        onAgent={openAgent}
        onSelect={onSelect}
      />
    );
  }
  if (selection.kind === 'table') {
    return (
      <TableDetail
        workspaceId={workspaceId}
        selection={selection}
        isFavorite={favActive}
        onToggleFavorite={() => favEntry && onToggleFavorite(favEntry)}
        onAgent={openAgent}
        onSelect={onSelect}
      />
    );
  }
  if (selection.kind === 'dataset') {
    return (
      <DatasetDetail
        selection={selection}
        isFavorite={favActive}
        onToggleFavorite={() => favEntry && onToggleFavorite(favEntry)}
        onAgent={openAgent}
        onSelect={onSelect}
      />
    );
  }
  return (
    <ModelDetail
      selection={selection}
      isFavorite={favActive}
      onToggleFavorite={() => favEntry && onToggleFavorite(favEntry)}
      onAgent={openAgent}
      onSelect={onSelect}
    />
  );
}

function selectionLabel(selection: CatalogSelection): string {
  switch (selection.kind) {
    case 'table':
      return selection.table;
    case 'database':
      return selection.database;
    case 'schema':
      return selection.schema;
    case 'catalog':
      return selection.name;
    case 'file':
      return selection.name;
    case 'folder':
      return selection.name;
    case 'dataset':
      return selection.name;
    case 'model':
      return selection.name;
    default:
      return '';
  }
}

function selectionDetail(selection: CatalogSelection): string {
  switch (selection.kind) {
    case 'table':
      return [selection.database, selection.schema, selection.table].filter(Boolean).join('.');
    case 'database':
      return selection.database;
    case 'schema':
      return `${selection.database}.${selection.schema}`;
    case 'catalog':
      return selection.name;
    case 'file':
      return selection.name;
    case 'folder':
      return selection.path;
    case 'dataset':
      return selection.name;
    case 'model':
      return selection.name;
    default:
      return '';
  }
}

function QuickAccessHome({
  favorites,
  recent,
  onSelect
}: {
  favorites: QuickAccessEntry[];
  recent: QuickAccessEntry[];
  onSelect: (selection: CatalogSelection) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className='space-y-5'>
      <div>
        <h3 className='mb-2 flex items-center gap-1.5 text-sm font-semibold'>
          <Icons.star className='size-4' />
          {t('catalog.myFavorites')}
        </h3>
        {favorites.length === 0 ? (
          <p className='text-muted-foreground text-xs'>{t('catalog.noFavoritesHint')}</p>
        ) : (
          <ul className='grid grid-cols-1 gap-1 sm:grid-cols-2'>
            {favorites.map((entry) => (
              <li key={entry.id}>
                <button
                  type='button'
                  onClick={() => onSelect(quickAccessSelection(entry))}
                  className='hover:bg-accent/40 flex w-full items-center gap-2 rounded-md border border-border/60 px-2.5 py-2 text-left text-xs'
                >
                  <Icons.star className='size-3.5 shrink-0 fill-amber-400 text-amber-400' />
                  <span className='min-w-0'>
                    <span className='block truncate font-medium'>{entry.label}</span>
                    <span className='text-muted-foreground block truncate'>{entry.detail}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div>
        <h3 className='mb-2 flex items-center gap-1.5 text-sm font-semibold'>
          <Icons.history className='size-4' />
          {t('catalog.recentAccess')}
        </h3>
        {recent.length === 0 ? (
          <p className='text-muted-foreground text-xs'>{t('catalog.noRecentHint')}</p>
        ) : (
          <ul className='grid grid-cols-1 gap-1 sm:grid-cols-2'>
            {recent.slice(0, 10).map((entry) => (
              <li key={entry.id}>
                <button
                  type='button'
                  onClick={() => onSelect(quickAccessSelection(entry))}
                  className='hover:bg-accent/40 flex w-full items-center gap-2 rounded-md border border-border/60 px-2.5 py-2 text-left text-xs'
                >
                  <Icons.history className='text-muted-foreground size-3.5 shrink-0' />
                  <span className='min-w-0'>
                    <span className='block truncate font-medium'>{entry.label}</span>
                    <span className='text-muted-foreground block truncate'>{entry.detail}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function quickAccessSelection(entry: QuickAccessEntry): CatalogSelection {
  const [kind, ...rest] = entry.id.split(':');
  const id = rest.join(':');
  switch (kind) {
    case 'file':
      return { kind: 'file', fileId: id, name: entry.label };
    case 'folder':
      return { kind: 'folder', folderId: id, name: entry.label, path: entry.detail };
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
    case 'schema': {
      const [database, schema, connectionId] = id.split('|');
      return { kind: 'schema', database, schema, connectionId: connectionId || null };
    }
    case 'database': {
      const [database, connectionId] = id.split('|');
      return { kind: 'database', database, connectionId: connectionId || null };
    }
    case 'catalog':
      return { kind: 'catalog', connectionId: id, name: entry.label };
    default:
      return { kind: 'home' };
  }
}

function DetailShell({
  icon,
  title,
  copyText,
  isFavorite,
  onToggleFavorite,
  crumbs,
  searchValue,
  onSearchChange,
  searchPlaceholder,
  actions,
  onAction,
  permission,
  children
}: {
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  copyText: string;
  isFavorite: boolean;
  onToggleFavorite: () => void;
  crumbs: AssetCrumb[];
  searchValue?: string;
  onSearchChange?: (value: string) => void;
  searchPlaceholder?: string;
  actions: Array<{
    id: 'request-permission' | 'delete' | 'add-object' | 'add-folder' | 'upload' | 'agent';
    label: string;
  }>;
  onAction: (
    id: 'request-permission' | 'delete' | 'add-object' | 'add-folder' | 'upload' | 'agent'
  ) => void;
  permission: { resourceType: string; resourceId: string; resourceName: string } | null;
  children: (openPermissionRequest: () => void) => React.ReactNode;
}) {
  const [permissionOpen, setPermissionOpen] = React.useState(false);
  return (
    <div className='space-y-4'>
      <AssetHeader
        icon={icon}
        title={title}
        copyText={copyText}
        isFavorite={isFavorite}
        onToggleFavorite={onToggleFavorite}
        crumbs={crumbs}
        searchValue={searchValue}
        onSearchChange={onSearchChange}
        searchPlaceholder={searchPlaceholder}
        actions={actions}
        onAction={(id) => {
          if (id === 'request-permission') setPermissionOpen(true);
          else onAction(id);
        }}
      />
      {children(() => setPermissionOpen(true))}
      {permission && (
        <PermissionRequestDialog
          open={permissionOpen}
          onOpenChange={setPermissionOpen}
          resourceType={permission.resourceType}
          resourceId={permission.resourceId}
          resourceName={permission.resourceName}
        />
      )}
    </div>
  );
}

function ConnectionDetail({
  workspaceId,
  selection,
  isFavorite,
  onToggleFavorite,
  onAgent,
  onSelect
}: {
  workspaceId: string;
  selection: Extract<CatalogSelection, { kind: 'catalog' }>;
  isFavorite: boolean;
  onToggleFavorite: () => void;
  onAgent: () => void;
  onSelect: (selection: CatalogSelection) => void;
}) {
  const { t } = useTranslation();
  const [childSearch, setChildSearch] = React.useState('');
  const connectionsQuery = useQuery(explorerConnectionsQueryOptions(workspaceId));
  const connection = (connectionsQuery.data ?? []).find((c) => c.id === selection.connectionId);
  const databasesQuery = useQuery({
    ...explorerDatabasesQueryOptions(workspaceId, selection.connectionId),
    enabled: Boolean(workspaceId)
  });
  const databases = (
    (databasesQuery.data as { databases?: Array<{ name: string }> } | undefined)?.databases ?? []
  ).filter(
    (db) => !childSearch.trim() || db.name.toLowerCase().includes(childSearch.trim().toLowerCase())
  );

  const rows: AssetChildRow[] = databases.map((db) => ({
    key: db.name,
    icon: Icons.database,
    name: db.name,
    onOpen: () =>
      onSelect({ kind: 'database', database: db.name, connectionId: selection.connectionId })
  }));

  return (
    <DetailShell
      icon={Icons.database}
      title={selection.name}
      copyText={selection.name}
      isFavorite={isFavorite}
      onToggleFavorite={onToggleFavorite}
      crumbs={[
        { label: t('catalog.quickAccess'), onSelect: () => onSelect({ kind: 'home' }) },
        { label: selection.name }
      ]}
      searchValue={childSearch}
      onSearchChange={setChildSearch}
      searchPlaceholder={t('catalog.searchDatabases')}
      actions={[
        { id: 'request-permission', label: t('catalog.requestPermission') },
        { id: 'agent', label: 'Buddy' }
      ]}
      onAction={(id) => {
        if (id === 'agent') onAgent();
      }}
      permission={{
        resourceType: 'data_source',
        resourceId: selection.connectionId,
        resourceName: selection.name
      }}
    >
      {(openPermissionRequest) => (
        <Tabs defaultValue='overview'>
          <TabsList className='justify-start rounded-none border-b bg-transparent px-0'>
            <TabsTrigger value='overview'>{t('catalog.tabOverview')}</TabsTrigger>
            <TabsTrigger value='permissions'>{t('catalog.tabPermissions')}</TabsTrigger>
            <TabsTrigger value='details'>{t('catalog.tabDetails')}</TabsTrigger>
          </TabsList>
          <TabsContent value='overview' className='space-y-4 pt-3'>
            <div className='space-y-1'>
              <p className='text-sm'>
                <span className='text-muted-foreground'>{t('catalog.fieldEngine')}: </span>
                {connection?.dbType ?? '—'}
              </p>
              <p className='text-sm'>
                <span className='text-muted-foreground'>{t('catalog.fieldOwner')}: </span>
                {t('catalog.fieldOwnerUnknown')}
              </p>
            </div>
            <PaginatedAssetTable
              rows={rows}
              nameHeader={t('catalog.colName')}
              emptyLabel={t('catalog.noDatabases')}
            />
          </TabsContent>
          <TabsContent value='permissions' className='space-y-3 pt-3'>
            <PermissionsBody owner={null} scope={null} onRequest={openPermissionRequest} />
          </TabsContent>
          <TabsContent value='details' className='space-y-2 pt-3'>
            <DetailsList
              entries={[
                [t('catalog.fieldName'), selection.name],
                [t('catalog.fieldEngine'), connection?.dbType ?? '—'],
                [t('catalog.fieldDatabase'), connection?.database ?? '—'],
                [t('catalog.fieldId'), selection.connectionId]
              ]}
            />
          </TabsContent>
        </Tabs>
      )}
    </DetailShell>
  );
}

function DatabaseDetail({
  workspaceId,
  selection,
  isFavorite,
  onToggleFavorite,
  onAgent,
  onSelect
}: {
  workspaceId: string;
  selection: Extract<CatalogSelection, { kind: 'database' }>;
  isFavorite: boolean;
  onToggleFavorite: () => void;
  onAgent: () => void;
  onSelect: (selection: CatalogSelection) => void;
}) {
  const { t } = useTranslation();
  const [childSearch, setChildSearch] = React.useState('');
  const connectionName = useCatalogConnectionName(selection.connectionId);
  const detailsQuery = useQuery({
    ...explorerDatabaseDetailsQueryOptions(workspaceId, selection.database, selection.connectionId),
    enabled: Boolean(workspaceId && selection.database)
  });
  const details = detailsQuery.data as
    | {
        engine?: string;
        comment?: string;
        table_count?: string | number;
        total_bytes?: string | number;
      }
    | undefined;
  const schemasQuery = useQuery({
    ...explorerSchemasQueryOptions(workspaceId, selection.database, selection.connectionId),
    enabled: Boolean(workspaceId && selection.database)
  });
  const schemas = (schemasQuery.data ?? []).filter(
    (schema) =>
      !childSearch.trim() || schema.name.toLowerCase().includes(childSearch.trim().toLowerCase())
  );
  const tablesQuery = useQuery({
    ...explorerTablesQueryOptions(
      workspaceId,
      selection.database,
      undefined,
      selection.connectionId
    ),
    enabled: Boolean(
      workspaceId && selection.database && !schemasQuery.isLoading && schemas.length === 0
    )
  });
  const tables = (tablesQuery.data ?? []).filter(
    (table) =>
      !childSearch.trim() || table.name.toLowerCase().includes(childSearch.trim().toLowerCase())
  );

  const rows: AssetChildRow[] =
    schemas.length > 0
      ? schemas.map((schema) => ({
          key: schema.name,
          icon: Icons.database,
          name: schema.name,
          onOpen: () =>
            onSelect({
              kind: 'schema',
              database: selection.database,
              schema: schema.name,
              connectionId: selection.connectionId
            })
        }))
      : tables.map((table) => ({
          key: table.name,
          icon: table.type === 'view' ? Icons.eye : Icons.table,
          name: table.name,
          description: table.type === 'view' ? t('catalog.viewKind') : undefined,
          onOpen: () =>
            onSelect({
              kind: 'table',
              database: selection.database,
              table: table.name,
              connectionId: selection.connectionId
            })
        }));

  return (
    <DetailShell
      icon={Icons.database}
      title={selection.database}
      copyText={connectionName ? `${connectionName}.${selection.database}` : selection.database}
      isFavorite={isFavorite}
      onToggleFavorite={onToggleFavorite}
      crumbs={[
        { label: t('catalog.quickAccess'), onSelect: () => onSelect({ kind: 'home' }) },
        ...(connectionName && selection.connectionId
          ? [
              {
                label: connectionName,
                onSelect: () =>
                  onSelect({
                    kind: 'catalog',
                    connectionId: selection.connectionId as string,
                    name: connectionName
                  })
              }
            ]
          : []),
        { label: selection.database }
      ]}
      searchValue={childSearch}
      onSearchChange={setChildSearch}
      searchPlaceholder={t('catalog.searchTables')}
      actions={[{ id: 'agent', label: 'Buddy' }]}
      onAction={(id) => {
        if (id === 'agent') onAgent();
      }}
      permission={null}
    >
      {() => (
        <Tabs defaultValue='overview'>
          <TabsList className='justify-start rounded-none border-b bg-transparent px-0'>
            <TabsTrigger value='overview'>{t('catalog.tabOverview')}</TabsTrigger>
            <TabsTrigger value='permissions'>{t('catalog.tabPermissions')}</TabsTrigger>
            <TabsTrigger value='details'>{t('catalog.tabDetails')}</TabsTrigger>
          </TabsList>
          <TabsContent value='overview' className='space-y-4 pt-3'>
            {detailsQuery.isLoading ? (
              <Skeleton className='h-24 w-full' />
            ) : (
              <div className='space-y-1'>
                <p className='text-sm'>
                  <span className='text-muted-foreground'>{t('catalog.fieldDescription')}: </span>
                  {details?.comment || t('catalog.noDescription')}
                </p>
                <p className='text-sm'>
                  <span className='text-muted-foreground'>{t('catalog.fieldEngine')}: </span>
                  {details?.engine ?? '—'}
                </p>
              </div>
            )}
            <PaginatedAssetTable
              rows={rows}
              nameHeader={t('catalog.colName')}
              emptyLabel={t('catalog.noTables')}
            />
          </TabsContent>
          <TabsContent value='permissions' className='space-y-3 pt-3'>
            <NoPermissionNote />
          </TabsContent>
          <TabsContent value='details' className='space-y-2 pt-3'>
            <DetailsList
              entries={[
                [t('catalog.fieldName'), selection.database],
                [t('catalog.fieldEngine'), details?.engine ?? '—'],
                [
                  t('catalog.fieldTableCount'),
                  details?.table_count != null ? String(details.table_count) : '—'
                ],
                [
                  t('catalog.fieldSize'),
                  details?.total_bytes != null ? String(details.total_bytes) : '—'
                ]
              ]}
            />
          </TabsContent>
        </Tabs>
      )}
    </DetailShell>
  );
}

function SchemaDetail({
  workspaceId,
  selection,
  isFavorite,
  onToggleFavorite,
  onAgent,
  onSelect
}: {
  workspaceId: string;
  selection: Extract<CatalogSelection, { kind: 'schema' }>;
  isFavorite: boolean;
  onToggleFavorite: () => void;
  onAgent: () => void;
  onSelect: (selection: CatalogSelection) => void;
}) {
  const { t } = useTranslation();
  const [childSearch, setChildSearch] = React.useState('');
  const connectionName = useCatalogConnectionName(selection.connectionId);
  const tablesQuery = useQuery({
    ...explorerTablesQueryOptions(
      workspaceId,
      selection.database,
      selection.schema,
      selection.connectionId
    ),
    enabled: Boolean(workspaceId && selection.database && selection.schema)
  });
  const tables = (tablesQuery.data ?? []).filter(
    (table) =>
      !childSearch.trim() || table.name.toLowerCase().includes(childSearch.trim().toLowerCase())
  );
  const rows: AssetChildRow[] = tables.map((table) => ({
    key: table.name,
    icon: table.type === 'view' ? Icons.eye : Icons.table,
    name: table.name,
    description: table.type === 'view' ? t('catalog.viewKind') : undefined,
    onOpen: () =>
      onSelect({
        kind: 'table',
        database: selection.database,
        schema: selection.schema,
        table: table.name,
        connectionId: selection.connectionId
      })
  }));

  return (
    <DetailShell
      icon={Icons.database}
      title={selection.schema}
      copyText={
        connectionName
          ? `${connectionName}.${selection.database}.${selection.schema}`
          : `${selection.database}.${selection.schema}`
      }
      isFavorite={isFavorite}
      onToggleFavorite={onToggleFavorite}
      crumbs={[
        { label: t('catalog.quickAccess'), onSelect: () => onSelect({ kind: 'home' }) },
        ...(connectionName && selection.connectionId
          ? [
              {
                label: connectionName,
                onSelect: () =>
                  onSelect({
                    kind: 'catalog',
                    connectionId: selection.connectionId as string,
                    name: connectionName
                  })
              }
            ]
          : []),
        {
          label: selection.database,
          onSelect: () =>
            onSelect({
              kind: 'database',
              database: selection.database,
              connectionId: selection.connectionId
            })
        },
        { label: selection.schema }
      ]}
      searchValue={childSearch}
      onSearchChange={setChildSearch}
      searchPlaceholder={t('catalog.searchTables')}
      actions={[{ id: 'agent', label: 'Buddy' }]}
      onAction={(id) => {
        if (id === 'agent') onAgent();
      }}
      permission={null}
    >
      {() => (
        <Tabs defaultValue='overview'>
          <TabsList className='justify-start rounded-none border-b bg-transparent px-0'>
            <TabsTrigger value='overview'>{t('catalog.tabOverview')}</TabsTrigger>
            <TabsTrigger value='permissions'>{t('catalog.tabPermissions')}</TabsTrigger>
            <TabsTrigger value='details'>{t('catalog.tabDetails')}</TabsTrigger>
          </TabsList>
          <TabsContent value='overview' className='space-y-4 pt-3'>
            {tablesQuery.isLoading ? (
              <Skeleton className='h-32 w-full' />
            ) : (
              <PaginatedAssetTable
                rows={rows}
                nameHeader={t('catalog.colName')}
                emptyLabel={t('catalog.noTables')}
              />
            )}
          </TabsContent>
          <TabsContent value='permissions' className='space-y-3 pt-3'>
            <NoPermissionNote />
          </TabsContent>
          <TabsContent value='details' className='space-y-2 pt-3'>
            <DetailsList
              entries={[
                [t('catalog.fieldName'), selection.schema],
                [t('catalog.fieldDatabase'), selection.database]
              ]}
            />
          </TabsContent>
        </Tabs>
      )}
    </DetailShell>
  );
}

function TableDetail({
  workspaceId,
  selection,
  isFavorite,
  onToggleFavorite,
  onAgent,
  onSelect
}: {
  workspaceId: string;
  selection: Extract<CatalogSelection, { kind: 'table' }>;
  isFavorite: boolean;
  onToggleFavorite: () => void;
  onAgent: () => void;
  onSelect: (selection: CatalogSelection) => void;
}) {
  const { t } = useTranslation();
  const connectionName = useCatalogConnectionName(selection.connectionId);
  const detailsQuery = useQuery({
    ...explorerTableDetailsQueryOptions(
      workspaceId,
      selection.database,
      selection.table,
      selection.schema,
      selection.connectionId
    ),
    enabled: Boolean(workspaceId && selection.database && selection.table)
  });
  const details = detailsQuery.data as
    | {
        engine?: string;
        comment?: string;
        total_rows?: string | number;
        total_bytes?: string | number;
        partition_key?: string;
        sorting_key?: string;
        primary_key?: string;
        columns?: Array<{ name: string; type: string; comment?: string }>;
      }
    | undefined;
  const sampleQuery = useQuery({
    ...explorerTableSampleQueryOptions(
      workspaceId,
      selection.database,
      selection.table,
      100,
      selection.schema,
      selection.connectionId
    ),
    enabled: Boolean(workspaceId && selection.database && selection.table)
  });

  const qualified = [selection.database, selection.schema, selection.table]
    .filter(Boolean)
    .join('.');
  const fqn = tableFqn(
    connectionName ?? selection.connectionId ?? '',
    selection.database,
    selection.schema,
    selection.table
  );
  const displayFqn = connectionName ? fqn : qualified;
  const columns = details?.columns ?? [];
  const sample = sampleQuery.data as
    | { meta?: Array<{ name: string }>; data?: Array<Record<string, unknown>> }
    | undefined;
  const sampleColumns = sample?.meta?.map((m) => m.name) ?? columns.map((c) => c.name);
  const sampleRows = sample?.data ?? [];

  return (
    <DetailShell
      icon={Icons.table}
      title={selection.table}
      copyText={displayFqn}
      isFavorite={isFavorite}
      onToggleFavorite={onToggleFavorite}
      crumbs={[
        { label: t('catalog.quickAccess'), onSelect: () => onSelect({ kind: 'home' }) },
        ...(connectionName && selection.connectionId
          ? [
              {
                label: connectionName,
                onSelect: () =>
                  onSelect({
                    kind: 'catalog',
                    connectionId: selection.connectionId as string,
                    name: connectionName
                  })
              }
            ]
          : []),
        {
          label: selection.database,
          onSelect: () =>
            onSelect({
              kind: 'database',
              database: selection.database,
              connectionId: selection.connectionId
            })
        },
        ...(selection.schema
          ? [
              {
                label: selection.schema,
                onSelect: () =>
                  onSelect({
                    kind: 'schema',
                    database: selection.database,
                    schema: selection.schema as string,
                    connectionId: selection.connectionId
                  })
              }
            ]
          : []),
        { label: selection.table }
      ]}
      actions={[{ id: 'agent', label: 'Buddy' }]}
      onAction={(id) => {
        if (id === 'agent') onAgent();
      }}
      permission={null}
    >
      {() => (
        <Tabs defaultValue='overview'>
          <TabsList className='justify-start rounded-none border-b bg-transparent px-0'>
            <TabsTrigger value='overview'>{t('catalog.tabOverview')}</TabsTrigger>
            <TabsTrigger value='data'>{t('catalog.tabData')}</TabsTrigger>
            <TabsTrigger value='permissions'>{t('catalog.tabPermissions')}</TabsTrigger>
            <TabsTrigger value='details'>{t('catalog.tabDetails')}</TabsTrigger>
          </TabsList>
          <TabsContent value='overview' className='space-y-4 pt-3'>
            {detailsQuery.isLoading ? (
              <Skeleton className='h-32 w-full' />
            ) : detailsQuery.error instanceof Error ? (
              <ErrorState error={detailsQuery.error} onRetry={() => void detailsQuery.refetch()} />
            ) : (
              <>
                <div className='space-y-1'>
                  <p className='text-sm'>
                    <span className='text-muted-foreground'>{t('catalog.fieldDescription')}: </span>
                    {details?.comment || t('catalog.noDescription')}
                  </p>
                  <p className='text-sm'>
                    <span className='text-muted-foreground'>{t('catalog.fieldRows')}: </span>
                    {details?.total_rows != null
                      ? Number(details.total_rows).toLocaleString()
                      : '—'}
                    <span className='text-muted-foreground'> · {t('catalog.fieldColumns')}: </span>
                    {columns.length}
                  </p>
                </div>
                <div className='overflow-x-auto rounded-md border border-border/60'>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>{t('catalog.colColumn')}</TableHead>
                        <TableHead>{t('catalog.colType')}</TableHead>
                        <TableHead>{t('catalog.colDescription')}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {columns.map((column) => (
                        <TableRow key={column.name}>
                          <TableCell className='font-mono text-xs'>{column.name}</TableCell>
                          <TableCell className='text-muted-foreground font-mono text-xs'>
                            {column.type}
                          </TableCell>
                          <TableCell className='text-muted-foreground max-w-64 truncate text-xs'>
                            {column.comment || '—'}
                          </TableCell>
                        </TableRow>
                      ))}
                      {columns.length === 0 && (
                        <TableRow>
                          <TableCell
                            colSpan={3}
                            className='text-muted-foreground py-6 text-center text-xs'
                          >
                            {t('catalog.noColumns')}
                          </TableCell>
                        </TableRow>
                      )}
                    </TableBody>
                  </Table>
                </div>
              </>
            )}
          </TabsContent>
          <TabsContent value='data' className='space-y-2 pt-3'>
            {sampleQuery.isLoading ? (
              <Skeleton className='h-48 w-full' />
            ) : sampleQuery.error instanceof Error ? (
              <ErrorState error={sampleQuery.error} onRetry={() => void sampleQuery.refetch()} />
            ) : (
              <div className='overflow-x-auto rounded-md border border-border/60'>
                <Table>
                  <TableHeader>
                    <TableRow>
                      {sampleColumns.map((column) => (
                        <TableHead key={column} className='whitespace-nowrap font-mono text-xs'>
                          {column}
                        </TableHead>
                      ))}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {sampleRows.slice(0, 100).map((row, index) => (
                      <TableRow key={index}>
                        {sampleColumns.map((column) => (
                          <TableCell key={column} className='max-w-48 truncate font-mono text-xs'>
                            {row[column] === null || row[column] === undefined
                              ? '—'
                              : String(row[column])}
                          </TableCell>
                        ))}
                      </TableRow>
                    ))}
                    {sampleRows.length === 0 && (
                      <TableRow>
                        <TableCell
                          colSpan={Math.max(sampleColumns.length, 1)}
                          className='text-muted-foreground py-6 text-center text-xs'
                        >
                          {t('notebooks.result.empty')}
                        </TableCell>
                      </TableRow>
                    )}
                  </TableBody>
                </Table>
              </div>
            )}
          </TabsContent>
          <TabsContent value='permissions' className='space-y-3 pt-3'>
            <NoPermissionNote />
          </TabsContent>
          <TabsContent value='details' className='space-y-2 pt-3'>
            <DetailsList
              entries={[
                [t('catalog.fieldName'), selection.table],
                [t('catalog.fieldEngine'), details?.engine ?? '—'],
                [
                  t('catalog.fieldRows'),
                  details?.total_rows != null ? String(details.total_rows) : '—'
                ],
                [
                  t('catalog.fieldSize'),
                  details?.total_bytes != null ? String(details.total_bytes) : '—'
                ],
                [t('catalog.fieldPartitionKey'), details?.partition_key ?? '—'],
                [t('catalog.fieldSortKey'), details?.sorting_key ?? '—'],
                [t('catalog.fieldPrimaryKey'), details?.primary_key ?? '—']
              ]}
            />
          </TabsContent>
        </Tabs>
      )}
    </DetailShell>
  );
}

function DatasetDetail({
  selection,
  isFavorite,
  onToggleFavorite,
  onAgent,
  onSelect
}: {
  selection: Extract<CatalogSelection, { kind: 'dataset' }>;
  isFavorite: boolean;
  onToggleFavorite: () => void;
  onAgent: () => void;
  onSelect: (selection: CatalogSelection) => void;
}) {
  const { t } = useTranslation();
  const datasetQuery = useQuery(datasetQueryOptions(selection.datasetId));
  const dataset = datasetQuery.data;
  return (
    <DetailShell
      icon={Icons.table}
      title={dataset?.name ?? selection.name}
      copyText={dataset?.name ?? selection.name}
      isFavorite={isFavorite}
      onToggleFavorite={onToggleFavorite}
      crumbs={[
        { label: t('catalog.quickAccess'), onSelect: () => onSelect({ kind: 'home' }) },
        { label: dataset?.name ?? selection.name }
      ]}
      actions={[
        { id: 'request-permission', label: t('catalog.requestPermission') },
        { id: 'agent', label: 'Buddy' }
      ]}
      onAction={(id) => {
        if (id === 'agent') onAgent();
      }}
      permission={{
        resourceType: 'dataset',
        resourceId: selection.datasetId,
        resourceName: dataset?.name ?? selection.name
      }}
    >
      {(openPermissionRequest) => (
        <Tabs defaultValue='overview'>
          <TabsList className='justify-start rounded-none border-b bg-transparent px-0'>
            <TabsTrigger value='overview'>{t('catalog.tabOverview')}</TabsTrigger>
            <TabsTrigger value='permissions'>{t('catalog.tabPermissions')}</TabsTrigger>
          </TabsList>
          <TabsContent value='overview' className='pt-3'>
            {datasetQuery.isLoading ? (
              <Skeleton className='h-48 w-full' />
            ) : datasetQuery.error instanceof Error ? (
              <ErrorState error={datasetQuery.error} onRetry={() => void datasetQuery.refetch()} />
            ) : (
              <CatalogDatasetDetail datasetId={selection.datasetId} embedded />
            )}
          </TabsContent>
          <TabsContent value='permissions' className='space-y-3 pt-3'>
            <PermissionsBody
              owner={dataset?.createdBy ?? null}
              scope={null}
              onRequest={openPermissionRequest}
            />
          </TabsContent>
        </Tabs>
      )}
    </DetailShell>
  );
}

function ModelDetail({
  selection,
  isFavorite,
  onToggleFavorite,
  onAgent,
  onSelect
}: {
  selection: Extract<CatalogSelection, { kind: 'model' }>;
  isFavorite: boolean;
  onToggleFavorite: () => void;
  onAgent: () => void;
  onSelect: (selection: CatalogSelection) => void;
}) {
  const { t } = useTranslation();
  const routes = useWorkspaceRoutes();
  const router = useRouter();
  const modelQuery = useQuery(modelQueryOptions(selection.modelId));
  const model = modelQuery.data;
  return (
    <DetailShell
      icon={Icons.box}
      title={model?.name ?? selection.name}
      copyText={modelFqn(model?.name ?? selection.name)}
      isFavorite={isFavorite}
      onToggleFavorite={onToggleFavorite}
      crumbs={[
        { label: t('catalog.quickAccess'), onSelect: () => onSelect({ kind: 'home' }) },
        { label: 'chainlake' },
        { label: model?.name ?? selection.name }
      ]}
      actions={[
        { id: 'request-permission', label: t('catalog.requestPermission') },
        { id: 'agent', label: 'Buddy' }
      ]}
      onAction={(id) => {
        if (id === 'agent') onAgent();
      }}
      permission={{
        resourceType: 'semantic_model',
        resourceId: selection.modelId,
        resourceName: model?.name ?? selection.name
      }}
    >
      {(openPermissionRequest) => (
        <Tabs defaultValue='overview'>
          <TabsList className='justify-start rounded-none border-b bg-transparent px-0'>
            <TabsTrigger value='overview'>{t('catalog.tabOverview')}</TabsTrigger>
            <TabsTrigger value='permissions'>{t('catalog.tabPermissions')}</TabsTrigger>
            <TabsTrigger value='details'>{t('catalog.tabDetails')}</TabsTrigger>
          </TabsList>
          <TabsContent value='overview' className='space-y-4 pt-3'>
            {modelQuery.isLoading ? (
              <Skeleton className='h-32 w-full' />
            ) : modelQuery.error instanceof Error ? (
              <ErrorState error={modelQuery.error} onRetry={() => void modelQuery.refetch()} />
            ) : (
              <>
                <div className='space-y-1'>
                  <p className='text-sm'>
                    <span className='text-muted-foreground'>{t('catalog.fieldOwner')}: </span>
                    {model?.createdBy ?? t('catalog.fieldOwnerUnknown')}
                  </p>
                  <p className='text-sm'>
                    <span className='text-muted-foreground'>{t('catalog.fieldBaseTable')}: </span>
                    <span className='font-mono text-xs'>{model?.baseTable ?? '—'}</span>
                  </p>
                  <p className='text-sm'>
                    <span className='text-muted-foreground'>{t('catalog.fieldMeasures')}: </span>
                    {t('catalog.fieldDimensionsCount', { count: model?.dimensions.length ?? 0 })}
                  </p>
                </div>
                {routes && (
                  <Button
                    size='sm'
                    variant='outline'
                    onClick={() => model && routes && router.push(routes.model(model.id))}
                  >
                    <Icons.externalLink className='size-3.5' />
                    {t('catalog.openInModels')}
                  </Button>
                )}
              </>
            )}
          </TabsContent>
          <TabsContent value='permissions' className='space-y-3 pt-3'>
            <PermissionsBody
              owner={model?.createdBy ?? null}
              scope={null}
              onRequest={openPermissionRequest}
            />
          </TabsContent>
          <TabsContent value='details' className='space-y-2 pt-3'>
            <DetailsList
              entries={[
                [t('catalog.fieldName'), model?.name ?? selection.name],
                [t('catalog.fieldBaseTable'), model?.baseTable ?? '—'],
                [t('catalog.fieldPrimaryKey'), model?.primaryKey ?? '—'],
                [t('catalog.fieldTimeColumn'), model?.timeColumn ?? '—'],
                [t('catalog.fieldCreated'), model?.createdAt ?? '—']
              ]}
            />
          </TabsContent>
        </Tabs>
      )}
    </DetailShell>
  );
}

function PermissionsBody({
  owner,
  scope,
  onRequest
}: {
  owner: string | null;
  scope: string | null;
  onRequest: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className='space-y-3'>
      <div className='space-y-1'>
        <p className='text-sm'>
          <span className='text-muted-foreground'>{t('catalog.fieldOwner')}: </span>
          {owner ?? t('catalog.fieldOwnerUnknown')}
        </p>
        {scope && (
          <p className='text-sm'>
            <span className='text-muted-foreground'>{t('catalog.fieldScope')}: </span>
            <Badge variant='outline'>{scope}</Badge>
          </p>
        )}
      </div>
      <Button size='sm' variant='outline' onClick={onRequest}>
        <Icons.add className='size-3.5' />
        {t('catalog.requestPermission')}
      </Button>
    </div>
  );
}

function DetailsList({ entries }: { entries: Array<[string, string]> }) {
  return (
    <dl className='grid grid-cols-1 gap-x-6 gap-y-2 text-xs sm:grid-cols-2'>
      {entries.map(([label, value]) => (
        <div key={label} className='flex gap-2'>
          <dt className='text-muted-foreground w-28 shrink-0'>{label}</dt>
          <dd className='min-w-0 flex-1 break-words font-mono'>{value}</dd>
        </div>
      ))}
    </dl>
  );
}
