'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';

import { Icons } from '@/components/icons';
import { DataSourcesDialog } from '@/components/data-sources/data-sources-dialog';
import { useDataSourcesDialogStore } from '@/components/data-sources/data-sources-dialog-store';
import { DbVendorLogo } from '@/components/data-sources/vendor-logos';
import { getConnectorTypes } from '@/components/data-sources/connections';
import type { ConnectorType, DataConnection } from '@/components/data-sources/types';
import { useIsActiveOrgAdmin } from '@/lib/auth/use-active-org-role';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ErrorState } from '@/components/ui/error-state';
import { Skeleton } from '@/components/ui/skeleton';
import { useWorkspaceRoutes } from '@/features/workspaces/hooks/use-workspace-routes';
import { useRouter } from '@/spa/router';
import { cn } from '@/lib/utils';
import { dataSourceConnectionsQueryOptions } from '../api/queries';
import { DB_CATEGORIES, filterGalleryTypes, type DbCategory } from '../lib/db-categories';

/**
 * Data Sources — the connector gallery. Every servable database type is
 * listed directly as a card (brand mark + name + connected/not-connected
 * status) instead of hiding the catalogue behind a type-picker popup:
 * clicking an unconnected card opens that type's create form straight
 * away, while a connected card expands inline to manage its connections.
 * Full create / edit / share / delete flows stay inside the shared
 * `DataSourcesDialog`; this page introduces no second form implementation.
 */
export function DataSourcesPage({ workspaceId }: { workspaceId: string }) {
  const { t, i18n } = useTranslation();
  const routes = useWorkspaceRoutes();
  const router = useRouter();
  const queryClient = useQueryClient();
  const organizationAdmin = useIsActiveOrgAdmin();
  const connectionsQuery = useQuery(dataSourceConnectionsQueryOptions(workspaceId));
  const connections = React.useMemo(() => connectionsQuery.data ?? [], [connectionsQuery.data]);

  const typesQuery = useQuery({
    queryKey: ['connector-types'],
    queryFn: () => getConnectorTypes().catch(() => [] as ConnectorType[]),
    staleTime: 5 * 60_000
  });
  const availableTypes = React.useMemo(
    () =>
      (typesQuery.data ?? [])
        .filter((type) => !type.import_error)
        .toSorted((a, b) => a.label.localeCompare(b.label, i18n.language)),
    [typesQuery.data, i18n.language]
  );

  const [category, setCategory] = React.useState<DbCategory | 'all'>('all');
  const [search, setSearch] = React.useState('');
  const [expandedType, setExpandedType] = React.useState<string | null>(null);

  const filtered = React.useMemo(
    () => filterGalleryTypes(availableTypes, { category, query: search }),
    [availableTypes, category, search]
  );

  const byType = React.useMemo(() => {
    const map = new Map<string, DataConnection[]>();
    for (const connection of connections) {
      const key = connection.db_type.trim().toLowerCase();
      const list = map.get(key) ?? [];
      list.push(connection);
      map.set(key, list);
    }
    return map;
  }, [connections]);

  const dialogOpen = useDataSourcesDialogStore((s) => s.isOpen);
  const closeDialog = useDataSourcesDialogStore((s) => s.closeDataSourcesDialog);
  const openDialog = useDataSourcesDialogStore((s) => s.openDataSourcesDialog);
  const highlightedConnectionId = useDataSourcesDialogStore((s) => s.highlightedConnectionId);

  const categoryLabels: Record<DbCategory | 'all', string> = {
    all: t('dataSources.catAll'),
    relational: t('dataSources.catRelational'),
    olap: t('dataSources.catOlap'),
    search: t('dataSources.catSearch'),
    local: t('dataSources.catLocal')
  };

  // The dialog invalidates `['data-connections']` on save; this page's own
  // query (`['data-connections', workspaceId]`) shares that prefix, so a
  // refetch here after the dialog closes picks up creations/edits made
  // from the page without a second invalidation path.
  const hadDialogOpen = React.useRef(false);
  React.useEffect(() => {
    if (dialogOpen) {
      hadDialogOpen.current = true;
      return;
    }
    if (hadDialogOpen.current) {
      hadDialogOpen.current = false;
      void queryClient.invalidateQueries({
        queryKey: dataSourceConnectionsQueryOptions(workspaceId).queryKey
      });
    }
  }, [dialogOpen, queryClient, workspaceId]);

  function handleCardActivate(type: ConnectorType, connected: DataConnection[]) {
    if (!organizationAdmin) return;
    if (connected.length === 0) {
      setExpandedType(null);
      openDialog(null, { initialTypeName: type.name });
      return;
    }
    setExpandedType((current) => (current === type.name ? null : type.name));
  }

  return (
    <div className='flex flex-col gap-4'>
      <DataSourcesDialog
        open={dialogOpen}
        onOpenChange={closeDialog}
        workspaceId={workspaceId || undefined}
        highlightedConnectionId={highlightedConnectionId}
      />

      {!organizationAdmin && (
        <p className='text-xs text-muted-foreground'>{t('dataSources.adminOnly')}</p>
      )}

      {typesQuery.isLoading || connectionsQuery.isLoading ? (
        <div
          className='grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3'
          aria-label={t('dataSources.loadingConnections')}
        >
          {Array.from({ length: 6 }, (_, index) => (
            <Skeleton key={index} className='h-20 w-full rounded-lg' />
          ))}
        </div>
      ) : typesQuery.error ? (
        <ErrorState error={typesQuery.error} onRetry={() => void typesQuery.refetch()} />
      ) : availableTypes.length === 0 ? (
        <div className='border-border bg-card flex flex-col items-center gap-2 rounded-lg border px-6 py-12 text-center'>
          <Icons.database className='size-5 text-muted-foreground' aria-hidden='true' />
          <p className='text-sm font-medium'>{t('dataSources.noDatabaseTypes')}</p>
        </div>
      ) : (
        <>
          <div className='flex flex-wrap items-center gap-2'>
            <div
              className='flex flex-wrap items-center gap-1.5'
              role='group'
              aria-label={t('dataSources.categoryLabel')}
            >
              {(['all', ...DB_CATEGORIES] as const).map((value) => (
                <button
                  key={value}
                  type='button'
                  onClick={() => setCategory(value)}
                  aria-pressed={category === value}
                  className={cn(
                    'h-7 rounded-full border px-3 text-xs font-medium transition-colors',
                    category === value
                      ? 'border-foreground bg-foreground text-background'
                      : 'border-input bg-transparent text-muted-foreground hover:text-foreground'
                  )}
                >
                  {categoryLabels[value]}
                </button>
              ))}
            </div>
            <Input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder={t('dataSources.searchPlaceholder')}
              aria-label={t('dataSources.searchPlaceholder')}
              className='h-8 max-w-xs sm:ml-auto'
            />
          </div>

          <button
            type='button'
            onClick={() => router.push(`${routes?.catalog ?? '/catalog'}?volume=1`)}
            className='border-border/60 bg-card hover:border-border flex items-center gap-3 rounded-lg border p-4 text-left transition-colors'
          >
            <Icons.upload className='size-8 shrink-0 text-muted-foreground' aria-hidden='true' />
            <span className='min-w-0 flex-1'>
              <span className='block truncate text-sm font-medium'>
                {t('dataSources.fileUploadTitle')}
              </span>
              <span className='block truncate text-xs text-muted-foreground'>
                {t('dataSources.fileUploadDesc')}
              </span>
            </span>
            <Icons.chevronRight
              className='size-4 shrink-0 text-muted-foreground'
              aria-hidden='true'
            />
          </button>

          {filtered.length === 0 ? (
            <div className='border-border/70 bg-card flex min-h-40 flex-col items-center justify-center rounded-lg border border-dashed p-8 text-center'>
              <p className='text-sm font-medium'>
                {t('dataSources.noMatch', { query: search.trim() })}
              </p>
            </div>
          ) : (
            <>
              <p className='text-xs text-muted-foreground'>
                {t('dataSources.typeCount', { count: filtered.length })}
              </p>
              <ul className='grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3'>
                {filtered.map((type) => {
                  const connected = byType.get(type.name.toLowerCase()) ?? [];
                  const expanded = expandedType === type.name;
                  return (
                    <li
                      key={type.name}
                      className='border-border/60 bg-card overflow-hidden rounded-lg border'
                    >
                      <button
                        type='button'
                        disabled={!organizationAdmin}
                        onClick={() => handleCardActivate(type, connected)}
                        aria-expanded={connected.length > 0 ? expanded : undefined}
                        className={cn(
                          'flex w-full items-center gap-3 p-4 text-left transition-colors',
                          organizationAdmin && 'hover:bg-muted/30'
                        )}
                      >
                        <DbVendorLogo dbType={type.name} />
                        <span className='min-w-0 flex-1'>
                          <span className='block truncate text-sm font-medium'>{type.label}</span>
                        </span>
                        {connected.length > 0 ? (
                          <span className='flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground'>
                            {t('dataSources.connectedCount', { count: connected.length })}
                            <span
                              aria-hidden='true'
                              className='size-1.5 rounded-full bg-emerald-500'
                            />
                          </span>
                        ) : (
                          <span className='flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground'>
                            {t('dataSources.notConnected')}
                            <span
                              aria-hidden='true'
                              className='size-1.5 rounded-full bg-muted-foreground/40'
                            />
                          </span>
                        )}
                        {connected.length > 0 && (
                          <Icons.chevronDown
                            aria-hidden='true'
                            className={cn(
                              'size-4 shrink-0 text-muted-foreground transition-transform',
                              expanded && 'rotate-180'
                            )}
                          />
                        )}
                      </button>
                      {expanded && connected.length > 0 && (
                        <div className='border-t border-border/60 px-4 py-3'>
                          <ul className='flex flex-col gap-1'>
                            {connected.map((connection) => (
                              <li
                                key={connection.id}
                                className='flex items-center gap-2 rounded-md px-1 py-1.5'
                              >
                                <span className='min-w-0 flex-1 truncate text-xs font-medium'>
                                  {connection.name}
                                </span>
                                {connection.scope === 'org' && (
                                  <Badge variant='secondary' className='text-dense'>
                                    {t('dataSources.badgeOrgShared')}
                                  </Badge>
                                )}
                                <Button
                                  variant='ghost'
                                  size='sm'
                                  className='h-7 text-xs'
                                  aria-label={t('dataSources.manageConnectionAria')}
                                  onClick={() => openDialog(connection.id)}
                                >
                                  {t('dataSources.manage')}
                                </Button>
                              </li>
                            ))}
                          </ul>
                          <Button
                            variant='outline'
                            size='sm'
                            className='mt-2 h-7 text-xs'
                            onClick={() => openDialog(null, { initialTypeName: type.name })}
                          >
                            <Icons.add className='size-3.5' aria-hidden='true' />
                            {t('dataSources.newConnectionFor', { label: type.label })}
                          </Button>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </>
      )}
    </div>
  );
}
