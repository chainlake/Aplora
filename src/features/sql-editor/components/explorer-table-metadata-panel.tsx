'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { Icons } from '@/components/icons';
import { useWorkspaceRoutes } from '@/features/workspaces/hooks/use-workspace-routes';
import { LineageGraph } from '@/features/lineage/components/lineage-graph';
import { parseLineageNodeId } from '@/features/lineage/api/service';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from '@/components/ui/table';
import { cn } from '@/lib/utils';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { EntityTypeIcon, isViewEngine, isViewType } from './explorer-type-icon';

import { explorerTableDetailsQueryOptions, explorerTableSampleQueryOptions } from '../api/queries';
import type { QueryColumn } from '../api/types';
import { formatExplorerSql } from '../api/service';
import { resolveDialect } from '../dialects';
import { highlightSqlText } from './sql-highlight';
import {
  formatBytes,
  formatCellValue,
  formatInteger,
  getTypeColorClass,
  getTypeTextClass
} from './explorer-metadata-utils';
import { userFacingError } from '@/lib/user-error';

type DetailTab = 'overview' | 'schema' | 'sample' | 'lineage';

const DETAIL_TABS: { id: DetailTab; label: string }[] = [
  { id: 'overview', label: 'sqlEditor.tabOverview' },
  { id: 'schema', label: 'sqlEditor.tabSchema' },
  { id: 'sample', label: 'sqlEditor.tabSample' },
  { id: 'lineage', label: 'sqlEditor.tabLineage' }
];

export function ExplorerTableMetadataPanel({
  database,
  schema,
  table,
  workspaceId,
  type,
  connectionId
}: {
  database: string;
  schema?: string;
  table: string;
  workspaceId: string;
  type?: string;
  /** Owning data source id. Threaded into the table-details /
   *  sample fetch so the gateway hits the right data source
   *  instead of falling back to `getDefaultConnection` (which
   *  can 502 if the default doesn't own this table). */
  connectionId: string | null;
}) {
  const { t } = useTranslation();
  const [activeTab, setActiveTab] = useState<DetailTab>('overview');
  const [ddlCollapsed, setDdlCollapsed] = useState(false);
  const [ddlCopied, setDdlCopied] = useState(false);
  const [formattedDdl, setFormattedDdl] = useState<string>();
  const [ddlFormatting, setDdlFormatting] = useState(false);
  const ddlCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const detailsQuery = useQuery({
    ...explorerTableDetailsQueryOptions(workspaceId, database, table, schema, connectionId),
    enabled: Boolean(workspaceId && database && table)
  });
  const details = detailsQuery.data;

  const sampleQuery = useQuery({
    ...explorerTableSampleQueryOptions(workspaceId, database, table, 100, schema, connectionId),
    enabled: Boolean(workspaceId && database && table) && activeTab === 'sample'
  });
  const sample = sampleQuery.data;

  const navigate = useNavigate();
  const routes = useWorkspaceRoutes();

  // Downstream-only view: every node sits downstream of this table. Clicking a
  // non-centre node routes to that resource's detail page. (No `table` case: a
  // downstream-only graph never surfaces another raw table.)
  const handleLineageNavigate = useCallback(
    (nodeId: string) => {
      if (!routes) return;
      const { type, resourceId } = parseLineageNodeId(nodeId);
      switch (type) {
        case 'model':
          navigate(routes.model(resourceId));
          break;
        case 'metric':
          navigate(routes.metric(resourceId));
          break;
        case 'chart':
          navigate(routes.chart(resourceId));
          break;
        case 'dashboard':
          navigate(routes.dashboard(resourceId));
          break;
      }
    },
    [routes, navigate]
  );

  const dialect = useMemo(() => resolveDialect('clickhouse'), []);

  useEffect(() => {
    const source = details?.create_table_query;
    if (!source) return;
    let cancelled = false;
    setDdlFormatting(true);
    setFormattedDdl(undefined);
    formatExplorerSql(source)
      .then((formatted) => {
        if (!cancelled) setFormattedDdl(formatted);
      })
      .catch(() => {
        if (!cancelled) setFormattedDdl(undefined);
      })
      .finally(() => {
        if (!cancelled) setDdlFormatting(false);
      });
    return () => {
      cancelled = true;
    };
  }, [details?.create_table_query]);

  const ddlHtml = useMemo(() => {
    const source = formattedDdl ?? details?.create_table_query;
    if (!source) return '';
    return highlightSqlText(source, dialect);
  }, [formattedDdl, details?.create_table_query, dialect]);

  const copyDdl = useCallback(async () => {
    if (!details?.create_table_query) return;
    try {
      await navigator.clipboard.writeText(details.create_table_query);
      setDdlCopied(true);
      if (ddlCopyTimerRef.current) clearTimeout(ddlCopyTimerRef.current);
      ddlCopyTimerRef.current = setTimeout(() => setDdlCopied(false), 2000);
    } catch {
      // clipboard unavailable
    }
  }, [details?.create_table_query]);

  if (detailsQuery.isLoading) {
    return (
      <div className='text-muted-foreground flex min-h-48 items-center justify-center gap-2 bg-card text-sm'>
        <Icons.spinner className='size-4 animate-spin' /> {t('sqlEditor.loadingTableDetails')}
      </div>
    );
  }

  if (detailsQuery.error instanceof Error) {
    return (
      <div className='bg-card p-4'>
        <Alert variant='destructive' className='w-auto'>
          <Icons.alertCircle />
          <AlertTitle>{t('sqlEditor.unableToLoadTableDetails')}</AlertTitle>
          <AlertDescription>{userFacingError(detailsQuery.error)}</AlertDescription>
        </Alert>
      </div>
    );
  }

  if (!details) return null;

  return (
    <div className='flex min-h-0 flex-1 flex-col bg-card'>
      <div className='flex h-(--panel-header-height) shrink-0 items-center gap-2 border-b px-4'>
        <Tooltip>
          <TooltipTrigger
            render={
              <div className='flex min-w-0 flex-1 items-center gap-1.5'>
                <EntityTypeIcon type={type} className='text-muted-foreground size-4 shrink-0' />
                <span className='text-muted-foreground max-w-[45%] truncate text-xs'>
                  {database}
                </span>
                <Icons.slash className='text-muted-foreground/60 size-3 shrink-0' />
                <span className='text-foreground min-w-0 flex-1 truncate text-xs font-medium'>
                  {table}
                </span>
              </div>
            }
          >
            <span className='sr-only'>
              {database}.{table}
            </span>
          </TooltipTrigger>
          <TooltipContent side='bottom' align='start'>
            {database}.{table}
          </TooltipContent>
        </Tooltip>
      </div>

      <div className='relative flex h-9 shrink-0 items-stretch gap-1 px-4'>
        <span
          aria-hidden
          className='pointer-events-none absolute inset-x-0 bottom-0 h-px bg-border'
        />
        {DETAIL_TABS.map((tab) => (
          <button
            key={tab.id}
            type='button'
            className={cn(
              'relative flex h-full cursor-pointer items-center rounded-none bg-transparent px-3 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground',
              activeTab === tab.id && 'text-primary-strong font-semibold'
            )}
            onClick={() => setActiveTab(tab.id)}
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

      <div
        className={cn(
          // Lineage needs the canvas to fill the tab area edge-to-edge
          // (legend / stats / controls / copy are all overlays on the
          // canvas). The other tabs still need the normal page padding
          // for their text content, so we drop it only when lineage is
          // active.
          'min-h-0 flex-1 overflow-hidden',
          activeTab !== 'lineage' && 'flex flex-col px-4 pt-4 pb-0'
        )}
      >
        {activeTab === 'overview' && (
          <OverviewTab
            type={type}
            ddlHtml={ddlHtml}
            ddlFormatting={ddlFormatting}
            ddlCollapsed={ddlCollapsed}
            setDdlCollapsed={setDdlCollapsed}
            ddlCopied={ddlCopied}
            copyDdl={copyDdl}
            details={details}
            ddlText={details.create_table_query}
          />
        )}

        {activeTab === 'schema' && <SchemaTab columns={details.columns} />}

        {activeTab === 'sample' && (
          <SampleTab
            columns={sample?.meta ?? []}
            rows={sample?.data ?? []}
            isLoading={sampleQuery.isLoading}
            error={sampleQuery.error instanceof Error ? sampleQuery.error : null}
          />
        )}

        {activeTab === 'lineage' && (
          <LineageGraph
            centerNodeId={`table:${database}.${table}`}
            direction='downstream'
            initialDepth={1}
            onNavigateToNode={handleLineageNavigate}
          />
        )}
      </div>
    </div>
  );
}

function PropertyGroup({
  title,
  rows
}: {
  title: string;
  rows: Array<{ key: string; label: string; value: string; mono?: boolean }>;
}) {
  return (
    <div className='min-w-0'>
      <h3 className='text-muted-foreground mb-2 text-xs font-medium tracking-[0.1em] uppercase'>
        {title}
      </h3>
      <dl className='divide-y divide-border'>
        {rows.map((row) => (
          <div key={row.key} className='flex items-baseline justify-between gap-4 py-2.5'>
            <dt className='text-muted-foreground shrink-0 text-xs'>{row.label}</dt>
            <dd
              className={cn('min-w-0 truncate text-right text-sm', row.mono && 'font-mono')}
              title={row.value}
            >
              {row.value}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function OverviewTab({
  type,
  ddlHtml,
  ddlFormatting,
  ddlCollapsed,
  setDdlCollapsed,
  ddlCopied,
  copyDdl,
  details,
  ddlText
}: {
  type?: string;
  ddlHtml: string;
  ddlFormatting: boolean;
  ddlCollapsed: boolean;
  setDdlCollapsed: (v: boolean) => void;
  ddlCopied: boolean;
  copyDdl: () => void;
  details: {
    engine?: string;
    comment?: string;
    total_rows?: string | number;
    total_bytes?: string | number;
    partition_key?: string;
    sorting_key?: string;
    primary_key?: string;
  };
  ddlText?: string;
}) {
  const { t } = useTranslation();
  const isView = isViewType(type) || isViewEngine(details.engine);
  const truncatedDdl = ddlText ? `${ddlText.slice(0, 100)}...` : undefined;

  return (
    <div className='min-h-0 flex-1 space-y-6 overflow-auto'>
      <div className='flex items-center gap-1.5 text-sm text-muted-foreground'>
        {isView ? (
          <span className='bg-muted text-foreground rounded-md px-1.5 py-0.5 text-xs font-medium'>
            {t('sqlEditor.viewBadge')}
          </span>
        ) : details.engine ? (
          <span className='bg-muted text-foreground rounded-md px-1.5 py-0.5 font-mono text-xs font-medium'>
            {details.engine}
          </span>
        ) : null}
      </div>

      {ddlHtml && (
        <div className='rounded-md border bg-muted/10'>
          <Collapsible open={ddlCollapsed} onOpenChange={setDdlCollapsed}>
            <CollapsibleTrigger
              render={
                <button
                  type='button'
                  aria-label={t('sqlEditor.toggleDdl')}
                  className='flex w-full cursor-pointer items-center justify-between px-4 py-2.5 text-left'
                />
              }
            >
              <span className='flex items-center gap-2 text-xs font-medium tracking-[0.1em] uppercase'>
                <Icons.code className='size-3' />
                {isView ? t('sqlEditor.createView') : t('sqlEditor.createTable')}
              </span>
              <div className='flex items-center gap-2'>
                <Button
                  variant='ghost'
                  size='sm'
                  className='h-6 gap-1 rounded px-2 text-xs'
                  onClick={(e) => {
                    e.stopPropagation();
                    copyDdl();
                  }}
                >
                  {ddlCopied ? (
                    <>
                      <Icons.check className='size-3 text-emerald-500 dark:text-emerald-400' />
                      {t('sqlEditor.copied')}
                    </>
                  ) : (
                    <>
                      <Icons.copy className='size-3' />
                      {t('sqlEditor.copy')}
                    </>
                  )}
                </Button>
                {ddlCollapsed ? (
                  <Icons.chevronUp className='text-muted-foreground size-3.5' />
                ) : (
                  <Icons.chevronDown className='text-muted-foreground size-3.5' />
                )}
              </div>
            </CollapsibleTrigger>
            {!ddlCollapsed && truncatedDdl && (
              <p className='text-muted-foreground truncate px-4 pb-2 font-mono text-xs'>
                {truncatedDdl}
              </p>
            )}
            <CollapsibleContent>
              {ddlFormatting ? (
                <div className='text-muted-foreground flex items-center gap-2 border-t px-4 py-3 text-xs'>
                  <Icons.spinner className='size-3.5 animate-spin' /> {t('sqlEditor.formattingDdl')}
                </div>
              ) : (
                <pre
                  className='text-muted-foreground max-h-[300px] overflow-auto border-t px-4 py-3 font-mono text-xs leading-relaxed whitespace-pre-wrap'
                  dangerouslySetInnerHTML={{ __html: `${ddlHtml}\n` }}
                />
              )}
            </CollapsibleContent>
          </Collapsible>
        </div>
      )}

      {isView ? (
        <PropertyGroup
          title={t('sqlEditor.fieldComment')}
          rows={[
            { key: 'comment', label: t('sqlEditor.fieldComment'), value: details.comment || '—' }
          ]}
        />
      ) : (
        <div className='grid grid-cols-1 gap-x-8 gap-y-6 lg:grid-cols-2'>
          <PropertyGroup
            title={t('sqlEditor.fieldStorage')}
            rows={[
              {
                key: 'total_rows',
                label: t('sqlEditor.fieldRows'),
                value: formatInteger(details.total_rows)
              },
              {
                key: 'total_bytes',
                label: t('sqlEditor.fieldSize'),
                value: formatBytes(details.total_bytes)
              },
              { key: 'comment', label: t('sqlEditor.fieldComment'), value: details.comment || '—' }
            ]}
          />
          <PropertyGroup
            title={t('sqlEditor.fieldKeys')}
            rows={[
              {
                key: 'partition_key',
                label: t('sqlEditor.fieldPartitionKey'),
                value: details.partition_key || '—',
                mono: true
              },
              {
                key: 'sorting_key',
                label: t('sqlEditor.fieldSortingKey'),
                value: details.sorting_key || '—',
                mono: true
              },
              {
                key: 'primary_key',
                label: t('sqlEditor.fieldPrimaryKey'),
                value: details.primary_key || '—',
                mono: true
              }
            ]}
          />
        </div>
      )}
    </div>
  );
}

function SchemaTab({
  columns
}: {
  columns: Array<{
    name: string;
    type: string;
    default_kind?: string;
    default_expression?: string;
    comment?: string;
  }>;
}) {
  const { t } = useTranslation();
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(100);
  const totalPages = Math.max(1, Math.ceil(columns.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const visibleColumns = columns.slice((safePage - 1) * pageSize, safePage * pageSize);

  if (!columns.length) {
    return (
      <div className='text-muted-foreground flex h-[300px] items-center justify-center text-xs'>
        {t('sqlEditor.noSchemaInfo')}
      </div>
    );
  }

  return (
    <div className='flex min-h-0 flex-1 flex-col'>
      <div className='min-h-0 flex-1 overflow-auto rounded-md border border-border/40 bg-card mb-2'>
        <Table className='[&_th]:border-r [&_th]:border-border/40 [&_th:last-child]:border-r-0 [&_th]:border-b [&_th]:border-border/40 [&_td]:border-r [&_td]:border-border/30 [&_td:last-child]:border-r-0 [&_td]:border-b [&_td]:border-border/30 [&_tr:last-child_td]:border-b-0'>
          <TableHeader className='sticky top-0 z-20 bg-sidebar shadow-xs dark:border-b'>
            <TableRow className='hover:bg-transparent'>
              <TableHead className='text-muted-foreground text-sm font-medium tracking-[0.1em] uppercase'>
                {t('sqlEditor.colColumn')}
              </TableHead>
              <TableHead className='text-muted-foreground text-sm font-medium tracking-[0.1em] uppercase'>
                {t('sqlEditor.colType')}
              </TableHead>
              <TableHead className='text-muted-foreground text-sm font-medium tracking-[0.1em] uppercase'>
                {t('sqlEditor.colDefaultType')}
              </TableHead>
              <TableHead className='text-muted-foreground text-sm font-medium tracking-[0.1em] uppercase'>
                {t('sqlEditor.colDefaultExpression')}
              </TableHead>
              <TableHead className='text-muted-foreground text-sm font-medium tracking-[0.1em] uppercase'>
                {t('sqlEditor.fieldComment')}
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {visibleColumns.map((column) => (
              <TableRow key={column.name}>
                <TableCell className='text-xs font-medium'>{column.name}</TableCell>
                <TableCell>
                  <div className='flex items-center gap-2'>
                    <span
                      className={cn(
                        'inline-block size-1.5 shrink-0 rounded-full',
                        getTypeColorClass(column.type)
                      )}
                    />
                    <span className={cn('text-xs', getTypeTextClass(column.type))}>
                      {column.type}
                    </span>
                  </div>
                </TableCell>
                <TableCell className='text-muted-foreground text-dense italic'>
                  {column.default_kind || '—'}
                </TableCell>
                <TableCell className='text-muted-foreground max-w-48 truncate text-dense'>
                  {column.default_expression || '—'}
                </TableCell>
                <TableCell className='text-muted-foreground max-w-48 truncate text-dense'>
                  {column.comment || '—'}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      <div className='flex shrink-0 items-center justify-between gap-3 rounded-b-md bg-sidebar px-2 h-[45px]'>
        <div className='flex items-center gap-2'>
          <span className='text-muted-foreground text-xs'>{t('sqlEditor.rowsPerPage')}</span>
          <Select
            value={String(pageSize)}
            onValueChange={(value) => {
              setPageSize(Number(value));
              setPage(1);
            }}
          >
            <SelectTrigger size='sm' className='w-18 text-xs'>
              <SelectValue />
            </SelectTrigger>
            <SelectContent side='top'>
              {[10, 20, 50, 100].map((size) => (
                <SelectItem key={size} value={String(size)} className='text-xs'>
                  {size}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <span className='text-muted-foreground flex-1 text-center text-xs'>
          {t('sqlEditor.columnsCount', { count: columns.length })}
        </span>
        <div className='flex items-center gap-6'>
          <span className='text-muted-foreground text-xs'>
            {t('sqlEditor.pageOf', { page: safePage, total: totalPages })}
          </span>
          <div className='flex items-center gap-1'>
            <Button
              size='icon'
              variant='outline'
              className='hidden size-7 lg:inline-flex'
              aria-label={t('common.goToFirstPage')}
              onClick={() => setPage(1)}
              disabled={safePage === 1}
            >
              <Icons.chevronsLeft />
            </Button>
            <Button
              size='icon'
              variant='outline'
              className='size-7'
              aria-label={t('common.goToPreviousPage')}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              disabled={safePage === 1}
            >
              <Icons.chevronLeft />
            </Button>
            <Button
              size='icon'
              variant='outline'
              className='size-7'
              aria-label={t('common.goToNextPage')}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              disabled={safePage === totalPages}
            >
              <Icons.chevronRight />
            </Button>
            <Button
              size='icon'
              variant='outline'
              className='hidden size-7 lg:inline-flex'
              aria-label={t('common.goToLastPage')}
              onClick={() => setPage(totalPages)}
              disabled={safePage === totalPages}
            >
              <Icons.chevronsRight />
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

function SampleTab({
  columns,
  rows,
  isLoading,
  error
}: {
  columns: QueryColumn[];
  rows: Record<string, unknown>[];
  isLoading: boolean;
  error: Error | null;
}) {
  const { t } = useTranslation();
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const totalPages = Math.max(1, Math.ceil(rows.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const visibleRows = rows.slice((safePage - 1) * pageSize, safePage * pageSize);

  if (isLoading) {
    return (
      <div className='text-muted-foreground flex h-[300px] items-center justify-center gap-2 text-sm'>
        <Icons.spinner className='size-4 animate-spin' /> {t('sqlEditor.loadingSampleData')}
      </div>
    );
  }

  if (error) {
    return (
      <Alert variant='destructive' className='w-auto'>
        <Icons.alertCircle />
        <AlertTitle>{t('sqlEditor.unableToLoadSample')}</AlertTitle>
        <AlertDescription>{userFacingError(error)}</AlertDescription>
      </Alert>
    );
  }

  if (!columns.length) {
    return (
      <div className='text-muted-foreground flex h-[300px] items-center justify-center text-xs'>
        {t('sqlEditor.noColumns')}
      </div>
    );
  }

  if (!rows.length) {
    return (
      <div className='text-muted-foreground flex h-[300px] items-center justify-center text-xs'>
        {t('sqlEditor.noRows')}
      </div>
    );
  }

  return (
    <div className='flex min-h-0 flex-1 flex-col'>
      <div className='min-h-0 flex-1 overflow-auto rounded-md border border-border/40 bg-card mb-2'>
        <Table className='[&_th]:border-r [&_th]:border-border/40 [&_th:last-child]:border-r-0 [&_th]:border-b [&_th]:border-border/40 [&_td]:border-r [&_td]:border-border/30 [&_td:last-child]:border-r-0 [&_td]:border-b [&_td]:border-border/30 [&_tr:last-child_td]:border-b-0'>
          <TableHeader className='sticky top-0 z-20 bg-sidebar shadow-xs dark:border-b'>
            <TableRow className='hover:bg-transparent'>
              <TableHead className='text-muted-foreground w-12 text-sm'>#</TableHead>
              {columns.map((column) => (
                <TableHead key={column.name} className='min-w-28'>
                  <div className='flex items-center justify-between gap-2'>
                    <span className='text-muted-foreground truncate text-sm font-medium tracking-[0.1em] uppercase'>
                      {column.name}
                    </span>
                    <span
                      className={cn(
                        'shrink-0 rounded px-1 py-0.5 text-xs',
                        getTypeTextClass(column.type)
                      )}
                    >
                      {column.type}
                    </span>
                  </div>
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {visibleRows.map((row, rowIndex) => (
              <TableRow key={rowIndex}>
                <TableCell className='text-muted-foreground text-xs tabular-nums'>
                  {(safePage - 1) * pageSize + rowIndex + 1}
                </TableCell>
                {columns.map((column) => {
                  const value = formatCellValue(row[column.name]);
                  return (
                    <TableCell
                      key={column.name}
                      className={cn(
                        'max-w-72 truncate text-xs tabular-nums',
                        value === 'NULL' && 'text-muted-foreground italic'
                      )}
                      title={value}
                    >
                      {value}
                    </TableCell>
                  );
                })}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      <div className='flex shrink-0 items-center justify-between gap-3 rounded-b-md bg-sidebar px-2 h-[45px]'>
        <div className='flex items-center gap-2'>
          <span className='text-muted-foreground text-xs'>{t('sqlEditor.rowsPerPage')}</span>
          <Select
            value={String(pageSize)}
            onValueChange={(value) => {
              setPageSize(Number(value));
              setPage(1);
            }}
          >
            <SelectTrigger size='sm' className='w-18 text-xs'>
              <SelectValue />
            </SelectTrigger>
            <SelectContent side='top'>
              {[10, 20, 30, 50, 100].map((size) => (
                <SelectItem key={size} value={String(size)} className='text-xs'>
                  {size}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <span className='text-muted-foreground flex-1 text-center text-xs'>
          {t('sqlEditor.top100Rows')}
        </span>
        <div className='flex items-center gap-6'>
          <span className='text-muted-foreground text-xs'>
            {t('sqlEditor.pageOf', { page: safePage, total: totalPages })}
          </span>
          <div className='flex items-center gap-1'>
            <Button
              size='icon'
              variant='outline'
              className='hidden size-7 lg:inline-flex'
              aria-label={t('common.goToFirstPage')}
              onClick={() => setPage(1)}
              disabled={safePage === 1}
            >
              <Icons.chevronsLeft />
            </Button>
            <Button
              size='icon'
              variant='outline'
              className='size-7'
              aria-label={t('common.goToPreviousPage')}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              disabled={safePage === 1}
            >
              <Icons.chevronLeft />
            </Button>
            <Button
              size='icon'
              variant='outline'
              className='size-7'
              aria-label={t('common.goToNextPage')}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              disabled={safePage === totalPages}
            >
              <Icons.chevronRight />
            </Button>
            <Button
              size='icon'
              variant='outline'
              className='hidden size-7 lg:inline-flex'
              aria-label={t('common.goToLastPage')}
              onClick={() => setPage(totalPages)}
              disabled={safePage === totalPages}
            >
              <Icons.chevronsRight />
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
