'use client';

import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';

import { Icons } from '@/components/icons';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';

import { explorerDatabaseDetailsQueryOptions } from '../api/queries';
import { userFacingError } from '@/lib/user-error';

function formatBytes(value: string | number | undefined): string {
  const bytes = typeof value === 'string' ? Number(value) : value;
  if (!bytes || !Number.isFinite(bytes)) return '—';

  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  const unit = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** unit).toFixed(unit === 0 ? 0 : 2)} ${units[unit]}`;
}

function formatInteger(value: string | number | undefined): string {
  if (value === undefined || value === null || value === '') return '—';
  const numericValue = Number(value);
  return Number.isFinite(numericValue) ? numericValue.toLocaleString() : String(value);
}

export function ExplorerDatabaseMetadataPanel({
  database,
  workspaceId,
  connectionId
}: {
  database: string;
  workspaceId: string;
  /** Owning data source id. Threaded into the database-details
   *  fetch so the gateway hits the right data source instead of
   *  falling back to `getDefaultConnection` (which can 502 if the
   *  default doesn't own this database). */
  connectionId: string | null;
}) {
  const { t } = useTranslation();
  const detailsQuery = useQuery({
    ...explorerDatabaseDetailsQueryOptions(workspaceId, database, connectionId),
    enabled: Boolean(workspaceId && database)
  });
  const details = detailsQuery.data;

  const fields = useMemo(() => {
    if (!details) return [];
    return [
      { key: 'engine', label: t('sqlEditor.fieldEngine'), value: details.engine || '—' },
      { key: 'comment', label: t('sqlEditor.fieldComment'), value: details.comment || '—' },
      {
        key: 'table_count',
        label: t('sqlEditor.fieldTableCount'),
        value: formatInteger(details.table_count)
      },
      {
        key: 'total_bytes',
        label: t('sqlEditor.fieldSize'),
        value: formatBytes(details.total_bytes)
      }
    ];
  }, [details, t]);

  if (detailsQuery.isLoading) {
    return (
      <div className='text-muted-foreground flex min-h-48 items-center justify-center gap-2 bg-card text-sm'>
        <Icons.spinner className='size-4 animate-spin' /> {t('sqlEditor.loadingDatabaseDetails')}
      </div>
    );
  }

  if (detailsQuery.error instanceof Error) {
    return (
      <div className='bg-card p-4'>
        <Alert variant='destructive' className='w-auto'>
          <Icons.alertCircle />
          <AlertTitle>{t('sqlEditor.unableToLoadDatabaseDetails')}</AlertTitle>
          <AlertDescription>{userFacingError(detailsQuery.error)}</AlertDescription>
        </Alert>
      </div>
    );
  }

  if (!details) return null;

  return (
    <div className='flex min-h-0 flex-1 flex-col overflow-auto bg-card p-4'>
      <div className='grid grid-cols-2 gap-4'>
        {fields.map((field) => (
          <div key={field.key} className='rounded-md border bg-muted/10 p-3'>
            <p className='text-muted-foreground mb-1 text-xs font-medium tracking-[0.1em] uppercase'>
              {field.label}
            </p>
            <p className='truncate text-xs'>{field.value}</p>
          </div>
        ))}
      </div>
    </div>
  );
}
