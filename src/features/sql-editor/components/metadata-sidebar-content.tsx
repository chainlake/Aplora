'use client';

import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';

import { Icons } from '@/components/icons';
import { buttonVariants } from '@/components/ui/button';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from '@/components/ui/table';
import { cn } from '@/lib/utils';
import { useMetadataSidebarStore, type MetadataSubTab } from '@/lib/metadata-sidebar-store';

import {
  explorerDatabaseDetailsQueryOptions,
  explorerTableDetailsQueryOptions,
  explorerTableSampleQueryOptions
} from '@/features/sql-editor/api/queries';
import type { ExplorerDatabaseDetails, QueryColumn } from '@/features/sql-editor/api/types';
import {
  formatBytes,
  formatCellValue,
  formatInteger,
  getTypeColorClass,
  getTypeTextClass
} from '@/features/sql-editor/components/explorer-metadata-utils';
import { isViewEngine, isViewType } from '@/features/sql-editor/components/explorer-type-icon';
import { ErrorState } from '@/components/ui/error-state';

const SAMPLE_LIMIT = 3;

const MONO_FONT =
  '"JetBrains Mono", "Fira Code", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';

type DetailTab = MetadataSubTab;

const DETAIL_TABS: { id: DetailTab; label: string }[] = [
  { id: 'overview', label: 'sqlEditor.tabOverview' },
  { id: 'schema', label: 'sqlEditor.tabSchema' },
  { id: 'sample', label: 'sqlEditor.tabSample' }
];

function openHref(workspaceId: string, database: string, table?: string): string {
  const params = new URLSearchParams({ database });
  if (table) {
    params.set('table', table);
    params.set('tab', 'info');
  } else {
    params.set('tab', 'db-info');
  }
  return `/w/${workspaceId}/sql-editor?${params.toString()}`;
}

function PropertyList({
  rows
}: {
  rows: Array<{ key: string; label: string; value: string; mono?: boolean }>;
}) {
  return (
    <dl className='divide-y divide-border'>
      {rows.map((row) => (
        <div key={row.key} className='flex items-baseline justify-between gap-3 py-2'>
          <dt className='text-muted-foreground shrink-0 text-dense'>{row.label}</dt>
          <dd
            className={cn('min-w-0 truncate text-right text-xs', row.mono && 'font-mono')}
            title={row.value}
          >
            {row.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function DdlLine({ ddlText }: { ddlText: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(ddlText);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // clipboard unavailable
    }
  }

  return (
    <div className='flex items-center gap-2 rounded-md border bg-muted/10 px-2 py-1.5'>
      <Icons.code className='text-muted-foreground size-3 shrink-0' />
      <span
        className='text-foreground/80 min-w-0 flex-1 truncate text-dense'
        style={{ fontFamily: MONO_FONT }}
        title={ddlText}
      >
        {ddlText}
      </span>
      <button
        type='button'
        className='hover:bg-accent text-muted-foreground flex size-5 shrink-0 cursor-pointer items-center justify-center rounded'
        onClick={() => void copy()}
        aria-label={t('sqlEditor.copyCreateTable')}
      >
        {copied ? (
          <Icons.check className='size-3 text-emerald-500 dark:text-emerald-400' />
        ) : (
          <Icons.copy className='size-3' />
        )}
      </button>
    </div>
  );
}

type OverviewDetails = {
  engine?: string;
  comment?: string;
  total_rows?: string | number;
  table_count?: string | number;
  total_bytes?: string | number;
  partition_key?: string;
  sorting_key?: string;
  primary_key?: string;
};

function OverviewTab({
  table,
  type,
  details,
  ddlText
}: {
  table?: string;
  type?: string;
  details: OverviewDetails | null;
  ddlText?: string;
}) {
  const { t } = useTranslation();
  const isTable = Boolean(table);
  const isView = isViewType(type) || isViewEngine(details?.engine);

  const rows: Array<{ key: string; label: string; value: string; mono?: boolean }> = isView
    ? [{ key: 'comment', label: t('sqlEditor.fieldComment'), value: details?.comment || '—' }]
    : isTable
      ? [
          {
            key: 'total_rows',
            label: t('sqlEditor.fieldRows'),
            value: formatInteger(details?.total_rows)
          },
          {
            key: 'total_bytes',
            label: t('sqlEditor.fieldSize'),
            value: formatBytes(details?.total_bytes)
          },
          { key: 'comment', label: t('sqlEditor.fieldComment'), value: details?.comment || '—' },
          {
            key: 'partition_key',
            label: t('sqlEditor.fieldPartitionKey'),
            value: details?.partition_key || '—',
            mono: true
          },
          {
            key: 'sorting_key',
            label: t('sqlEditor.fieldSortingKey'),
            value: details?.sorting_key || '—',
            mono: true
          },
          {
            key: 'primary_key',
            label: t('sqlEditor.fieldPrimaryKey'),
            value: details?.primary_key || '—',
            mono: true
          }
        ]
      : [
          {
            key: 'table_count',
            label: t('sqlEditor.fieldTables'),
            value: formatInteger(details?.table_count)
          },
          {
            key: 'total_bytes',
            label: t('sqlEditor.fieldSize'),
            value: formatBytes(details?.total_bytes)
          },
          { key: 'comment', label: t('sqlEditor.fieldComment'), value: details?.comment || '—' }
        ];

  const badge = isView ? t('sqlEditor.viewBadge') : (details?.engine ?? null);

  return (
    <div className='flex flex-col gap-4'>
      {badge && (
        <div className='flex items-center gap-1.5 text-xs text-muted-foreground'>
          <span
            className={cn(
              'bg-muted text-foreground rounded-md px-1.5 py-0.5 text-dense font-medium',
              !isView && 'font-mono'
            )}
          >
            {badge}
          </span>
        </div>
      )}

      {isTable && ddlText && <DdlLine ddlText={ddlText} />}

      <PropertyList rows={rows} />
    </div>
  );
}

function SchemaTab({
  columns
}: {
  columns: Array<{ name: string; type: string; comment?: string }>;
}) {
  const { t } = useTranslation();
  if (!columns.length) {
    return (
      <p className='text-muted-foreground flex h-32 items-center justify-center text-xs'>
        {t('sqlEditor.noSchemaInfo')}
      </p>
    );
  }

  return (
    <div className='rounded-md border border-border/40 bg-card overflow-hidden'>
      <Table className='[&_th]:border-b [&_th]:border-border/40 [&_td]:border-b [&_td]:border-border/30 [&_tr:last-child_td]:border-b-0'>
        <TableHeader className='bg-sidebar'>
          <TableRow className='hover:bg-transparent'>
            <TableHead className='text-muted-foreground px-2.5 py-1.5 text-sm font-medium tracking-[0.1em] uppercase'>
              {t('sqlEditor.colColumn')}
            </TableHead>
            <TableHead className='text-muted-foreground px-2.5 py-1.5 text-sm font-medium tracking-[0.1em] uppercase'>
              {t('sqlEditor.colType')}
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {columns.map((column) => (
            <TableRow key={column.name}>
              <TableCell className='text-foreground px-2.5 py-1.5 text-xs font-medium'>
                {column.name}
              </TableCell>
              <TableCell className='px-2.5 py-1.5'>
                <div className='flex items-center gap-2'>
                  <span
                    aria-hidden
                    className={cn(
                      'inline-block size-1.5 shrink-0 rounded-full',
                      getTypeColorClass(column.type)
                    )}
                  />
                  <span className={cn('truncate text-xs', getTypeTextClass(column.type))}>
                    {column.type}
                  </span>
                </div>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

function SampleTab({
  columns,
  rows,
  isLoading
}: {
  columns: QueryColumn[];
  rows: Record<string, unknown>[];
  isLoading: boolean;
}) {
  const { t } = useTranslation();
  if (isLoading) {
    return (
      <p className='text-muted-foreground flex items-center justify-center gap-2 text-xs'>
        <Icons.spinner className='size-3.5 animate-spin' /> {t('sqlEditor.loadingSample')}
      </p>
    );
  }

  if (!columns.length) {
    return (
      <p className='text-muted-foreground flex h-32 items-center justify-center text-xs'>
        {t('sqlEditor.noColumns')}
      </p>
    );
  }

  if (!rows.length) {
    return (
      <p className='text-muted-foreground flex h-32 items-center justify-center text-xs'>
        {t('sqlEditor.noRows')}
      </p>
    );
  }

  return (
    <div className='flex flex-col gap-3'>
      {rows.slice(0, SAMPLE_LIMIT).map((row, rowIndex) => (
        <div key={rowIndex} className='rounded-md border border-border/40 bg-card overflow-hidden'>
          <div className='bg-sidebar flex items-center gap-1.5 border-b px-2.5 py-1'>
            <span className='text-muted-foreground text-xs font-medium tracking-[0.1em] uppercase'>
              {t('sqlEditor.rowN', { n: rowIndex + 1 })}
            </span>
          </div>
          <dl className='flex flex-col'>
            {columns.map((column) => {
              const value = formatCellValue(row[column.name]);
              return (
                <div
                  key={column.name}
                  className='flex items-baseline justify-between gap-2 border-b border-border/30 px-2.5 py-1.5 last:border-b-0'
                >
                  <dt className='text-muted-foreground shrink-0 text-dense'>{column.name}</dt>
                  <dd
                    className={cn(
                      'min-w-0 truncate text-right text-xs tabular-nums',
                      value === 'NULL' && 'text-muted-foreground italic'
                    )}
                    title={value}
                  >
                    {value}
                  </dd>
                </div>
              );
            })}
          </dl>
        </div>
      ))}
    </div>
  );
}

export function MetadataSidebarContent({
  workspaceId,
  database,
  table,
  type,
  initialTab = 'overview',
  connectionId
}: {
  workspaceId: string;
  database: string;
  table?: string;
  type?: string;
  initialTab?: MetadataSubTab;
  /** Owning data source id. Threaded into the table-details /
   *  sample / database-details fetches so the gateway hits the
   *  right data source. Optional for callers that haven't
   *  migrated yet -- passing `null` / `undefined` makes those
   *  fetches fall back to `getDefaultConnection`. */
  connectionId?: string | null;
}) {
  const { t } = useTranslation();
  const [activeTab, setActiveTab] = useState<DetailTab>(initialTab);
  const isTable = Boolean(table);

  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab]);

  function selectTab(tab: DetailTab) {
    setActiveTab(tab);
    useMetadataSidebarStore.getState().setSubTab(tab);
  }

  const tableDetailsQuery = useQuery({
    ...explorerTableDetailsQueryOptions(
      workspaceId,
      database,
      table ?? '',
      undefined,
      connectionId ?? null
    ),
    enabled: isTable && Boolean(workspaceId && database)
  });
  const dbDetailsQuery = useQuery({
    ...explorerDatabaseDetailsQueryOptions(workspaceId, database, connectionId ?? null),
    enabled: !isTable && Boolean(workspaceId && database)
  });

  const sampleQuery = useQuery({
    ...explorerTableSampleQueryOptions(
      workspaceId,
      database,
      table ?? '',
      SAMPLE_LIMIT,
      undefined,
      connectionId ?? null
    ),
    enabled: isTable && Boolean(workspaceId) && activeTab === 'sample'
  });

  const loading = isTable ? tableDetailsQuery.isLoading : dbDetailsQuery.isLoading;
  const error = isTable ? tableDetailsQuery.error : dbDetailsQuery.error;
  const tableDetails = isTable ? tableDetailsQuery.data : undefined;
  const dbDetails = isTable
    ? undefined
    : (dbDetailsQuery.data as ExplorerDatabaseDetails | undefined);

  const overviewDetails: OverviewDetails | null = isTable
    ? tableDetails
      ? {
          engine: tableDetails.engine,
          comment: tableDetails.comment,
          total_rows: tableDetails.total_rows,
          total_bytes: tableDetails.total_bytes,
          partition_key: tableDetails.partition_key,
          sorting_key: tableDetails.sorting_key,
          primary_key: tableDetails.primary_key
        }
      : null
    : dbDetails
      ? {
          engine: dbDetails.engine,
          comment: dbDetails.comment,
          table_count: dbDetails.table_count,
          total_bytes: dbDetails.total_bytes
        }
      : null;

  return (
    <div className='flex min-h-0 flex-1 flex-col overflow-hidden'>
      <div className='flex items-center gap-2 px-4 pt-3 pb-2'>
        <a
          href={openHref(workspaceId, database, table)}
          target='_blank'
          rel='noopener noreferrer'
          className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'h-7 gap-1.5 text-xs')}
        >
          <Icons.externalLink className='size-3' />
          {t('sqlEditor.openInExplorer')}
        </a>
      </div>

      {isTable && (
        <div className='relative flex h-9 items-stretch gap-1 px-4'>
          <span
            aria-hidden
            className='pointer-events-none absolute inset-x-0 bottom-0 h-px bg-border'
          />
          {DETAIL_TABS.map((tab) => (
            <button
              key={tab.id}
              type='button'
              className={cn(
                'relative flex h-full cursor-pointer items-center rounded-none bg-transparent px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground',
                activeTab === tab.id && 'text-primary-strong font-semibold'
              )}
              onClick={() => selectTab(tab.id)}
            >
              {t(tab.label)}
              <span
                aria-hidden
                className={cn(
                  'pointer-events-none absolute inset-x-0 bottom-0 h-0.5',
                  activeTab === tab.id ? 'bg-primary-strong' : 'bg-transparent'
                )}
              />
            </button>
          ))}
        </div>
      )}

      <div className='min-h-0 flex-1 overflow-y-auto px-4 pt-3 pb-4'>
        {loading ? (
          <div className='text-muted-foreground flex min-h-32 items-center justify-center gap-2 text-sm'>
            <Icons.spinner className='size-4 animate-spin' /> {t('sqlEditor.loading')}
          </div>
        ) : error instanceof Error ? (
          <ErrorState error={error} compact />
        ) : activeTab === 'schema' ? (
          <SchemaTab columns={tableDetails?.columns ?? []} />
        ) : activeTab === 'sample' ? (
          <SampleTab
            columns={sampleQuery.data?.meta ?? []}
            rows={sampleQuery.data?.data ?? []}
            isLoading={sampleQuery.isLoading}
          />
        ) : (
          <OverviewTab
            table={table}
            type={type}
            details={overviewDetails}
            ddlText={tableDetails?.create_table_query}
          />
        )}
      </div>
    </div>
  );
}
