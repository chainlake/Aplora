'use client';

import { useMemo, useState } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { useActiveOrgStore } from '@/lib/auth/use-active-org';
import PageContainer from '@/components/layout/page-container';
import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select';
import { ProviderLogo } from '@/features/ai-agent/aui/provider-logo';
import {
  formatCost,
  formatDuration,
  formatLogTime,
  formatTokens,
  invocationsQueryOptions,
  type InvocationLogEntry,
  type LogsFilter
} from '../api/queries';

type Tab = 'inference' | 'api';
type RangeKey = '7d' | '30d';

function rangeSince(key: RangeKey): string {
  const days = key === '7d' ? 7 : 30;
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

function downloadCsv(filename: string, entries: InvocationLogEntry[]) {
  const header =
    'time,status,model,provider,user,duration_ms,input_tokens,output_tokens,total_tokens,cost_usd,error\n';
  const escape = (value: unknown) => {
    const text = value === null || value === undefined ? '' : String(value);
    return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  const body = entries
    .map((e) =>
      [
        e.created_at,
        e.status,
        e.model_name ?? e.model_id,
        e.provider,
        e.user_id,
        e.duration_ms,
        e.input_tokens,
        e.output_tokens,
        e.total_tokens,
        e.cost_usd,
        e.error_message
      ]
        .map(escape)
        .join(',')
    )
    .join('\n');
  const url = URL.createObjectURL(new Blob([header + body], { type: 'text/csv' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

function StatusCell({ entry }: { entry: InvocationLogEntry }) {
  const ok = entry.status === 'ok';
  const label =
    entry.status_code !== null && entry.status_code !== undefined
      ? String(entry.status_code)
      : ok
        ? 'OK'
        : 'Error';
  return (
    <span className='inline-flex items-center gap-1.5'>
      <span
        aria-hidden
        className={
          ok ? 'size-1.5 rounded-full bg-emerald-500' : 'size-1.5 rounded-full bg-destructive'
        }
      />
      <span className={ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-destructive'}>
        {label}
      </span>
    </span>
  );
}

export default function LogsPage() {
  const { t, i18n } = useTranslation();
  const activeOrgId = useActiveOrgStore((state) => state.activeOrgId);
  const [tab, setTab] = useState<Tab>('inference');
  const [range, setRange] = useState<RangeKey>('7d');
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [modelFilter, setModelFilter] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<'ok' | 'error' | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const filter: LogsFilter = useMemo(
    () => ({
      since: rangeSince(range),
      until: null,
      model: modelFilter,
      status: statusFilter
    }),
    [range, modelFilter, statusFilter]
  );

  const query = useInfiniteQuery(invocationsQueryOptions(activeOrgId, filter));
  const entries = useMemo(
    () => query.data?.pages.flatMap((page) => page.entries) ?? [],
    [query.data]
  );
  const models = useMemo(() => {
    const seen = new Map<string, string>();
    for (const entry of entries) {
      if (!seen.has(entry.model_id)) seen.set(entry.model_id, entry.model_name ?? entry.model_id);
    }
    return [...seen.entries()];
  }, [entries]);

  const rangeLabel = range === '7d' ? t('logs.last7Days') : t('logs.last30Days');

  return (
    <PageContainer contained>
      <div className='mb-4 flex flex-wrap items-center gap-2'>
        <div className='border-border inline-flex items-center rounded-md border p-0.5'>
          <button
            type='button'
            onClick={() => setTab('inference')}
            aria-pressed={tab === 'inference'}
            className={
              tab === 'inference'
                ? 'bg-sidebar-accent text-sidebar-accent-foreground rounded-sm px-2.5 py-1 text-xs font-medium'
                : 'text-muted-foreground hover:text-foreground rounded-sm px-2.5 py-1 text-xs font-medium'
            }
          >
            {t('logs.inference')}
          </button>
          <button
            type='button'
            onClick={() => setTab('api')}
            aria-pressed={tab === 'api'}
            className={
              tab === 'api'
                ? 'bg-sidebar-accent text-sidebar-accent-foreground rounded-sm px-2.5 py-1 text-xs font-medium'
                : 'text-muted-foreground hover:text-foreground rounded-sm px-2.5 py-1 text-xs font-medium'
            }
          >
            {t('logs.api')}
          </button>
        </div>
        <Button
          variant='outline'
          className='h-7 text-xs'
          onClick={() => setFiltersOpen((open) => !open)}
          aria-expanded={filtersOpen}
        >
          <Icons.filter className='size-3.5' />
          {t('logs.filter')}
        </Button>
        <div className='ml-auto flex items-center gap-2'>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button variant='outline' className='h-7 text-xs' aria-label={t('logs.rangeAria')}>
                  <Icons.calendar className='size-3.5' />
                  {rangeLabel}
                </Button>
              }
            />
            <DropdownMenuContent align='end'>
              <DropdownMenuRadioGroup value={range} onValueChange={(v) => setRange(v as RangeKey)}>
                <DropdownMenuRadioItem value='7d' className='cursor-pointer'>
                  {t('logs.last7Days')}
                </DropdownMenuRadioItem>
                <DropdownMenuRadioItem value='30d' className='cursor-pointer'>
                  {t('logs.last30Days')}
                </DropdownMenuRadioItem>
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          <Button
            variant='ghost'
            size='icon'
            className='size-7'
            aria-label={t('common.refresh')}
            onClick={() => void query.refetch()}
          >
            <Icons.refresh className='size-4' />
          </Button>
          <Button
            variant='ghost'
            size='icon'
            className='size-7'
            aria-label={t('logs.downloadCsv')}
            disabled={entries.length === 0}
            onClick={() => downloadCsv(`inference-logs-${range}.csv`, entries)}
          >
            <Icons.download className='size-4' />
          </Button>
        </div>
      </div>

      {filtersOpen && tab === 'inference' && (
        <div className='mb-4 flex flex-wrap items-center gap-2'>
          <Select
            value={modelFilter ?? 'all'}
            onValueChange={(v) => setModelFilter(v === 'all' ? null : v)}
          >
            <SelectTrigger className='h-7 w-52 text-xs' aria-label={t('logs.modelFilter')}>
              <SelectValue placeholder={t('logs.allModels')} />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value='all'>{t('logs.allModels')}</SelectItem>
              {models.map(([id, name]) => (
                <SelectItem key={id} value={id}>
                  {name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select
            value={statusFilter ?? 'all'}
            onValueChange={(v) => setStatusFilter(v === 'all' ? null : (v as 'ok' | 'error'))}
          >
            <SelectTrigger className='h-7 w-36 text-xs' aria-label={t('logs.statusFilter')}>
              <SelectValue placeholder={t('logs.allStatuses')} />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value='all'>{t('logs.allStatuses')}</SelectItem>
              <SelectItem value='ok'>{t('logs.statusOk')}</SelectItem>
              <SelectItem value='error'>{t('logs.statusError')}</SelectItem>
            </SelectContent>
          </Select>
          {(modelFilter || statusFilter) && (
            <Button
              variant='ghost'
              className='h-7 text-xs'
              onClick={() => {
                setModelFilter(null);
                setStatusFilter(null);
              }}
            >
              {t('logs.clearFilters')}
            </Button>
          )}
        </div>
      )}

      {tab === 'api' ? (
        <div className='text-muted-foreground rounded-lg border border-dashed p-8 text-center text-sm'>
          {t('logs.apiEmpty')}
        </div>
      ) : query.isLoading ? (
        <div className='text-muted-foreground text-sm'>{t('common.loading')}</div>
      ) : query.isError ? (
        <div className='text-muted-foreground rounded-lg border border-dashed p-8 text-center text-sm'>
          {t('logs.loadError')}
        </div>
      ) : entries.length === 0 ? (
        <div className='text-muted-foreground rounded-lg border border-dashed p-8 text-center text-sm'>
          {t('logs.empty')}
        </div>
      ) : (
        <>
          <div className='border-border bg-card overflow-x-auto rounded-lg border'>
            <table className='w-full text-sm'>
              <thead className='text-muted-foreground text-sm uppercase'>
                <tr className='border-border border-b text-left'>
                  <th className='px-4 py-2.5 font-medium'>{t('logs.colTime')}</th>
                  <th className='px-4 py-2.5 font-medium'>{t('logs.colStatus')}</th>
                  <th className='px-4 py-2.5 font-medium'>{t('logs.colModel')}</th>
                  <th className='px-4 py-2.5 font-medium'>{t('logs.colUser')}</th>
                  <th className='px-4 py-2.5 text-right font-medium'>{t('logs.colDuration')}</th>
                  <th className='px-4 py-2.5 text-right font-medium'>{t('logs.colTokens')}</th>
                  <th className='px-4 py-2.5 text-right font-medium'>{t('logs.colCost')}</th>
                </tr>
              </thead>
              <tbody>
                {entries.map((entry) => (
                  <>
                    <tr
                      key={entry.id}
                      className='border-border hover:bg-row-hover border-b transition-none last:border-b-0 dark:transition-colors'
                      onClick={
                        entry.status !== 'ok'
                          ? () => setExpandedId((id) => (id === entry.id ? null : entry.id))
                          : undefined
                      }
                      aria-expanded={entry.status !== 'ok' ? expandedId === entry.id : undefined}
                    >
                      <td className='text-muted-foreground px-4 py-2.5 whitespace-nowrap'>
                        {formatLogTime(entry.created_at, i18n.language)}
                      </td>
                      <td className='px-4 py-2.5 whitespace-nowrap'>
                        <StatusCell entry={entry} />
                      </td>
                      <td className='max-w-56 px-4 py-2.5'>
                        <span className='flex items-center gap-2'>
                          <ProviderLogo slug={entry.provider} className='size-4 shrink-0' />
                          <span className='min-w-0'>
                            <span className='block truncate font-medium'>
                              {entry.model_name ?? entry.model_id}
                            </span>
                            <span className='text-muted-foreground block truncate text-xs capitalize'>
                              {entry.provider}
                            </span>
                          </span>
                        </span>
                      </td>
                      <td
                        className='text-muted-foreground max-w-44 truncate px-4 py-2.5'
                        title={entry.user_id ?? ''}
                      >
                        {entry.user_id ?? '—'}
                      </td>
                      <td className='px-4 py-2.5 text-right whitespace-nowrap tabular-nums'>
                        {formatDuration(entry.duration_ms)}
                      </td>
                      <td className='px-4 py-2.5 text-right whitespace-nowrap tabular-nums'>
                        {formatTokens(entry.total_tokens)}
                      </td>
                      <td className='px-4 py-2.5 text-right whitespace-nowrap tabular-nums'>
                        {formatCost(entry.cost_usd)}
                      </td>
                    </tr>
                    {entry.status !== 'ok' && expandedId === entry.id && (
                      <tr
                        key={`${entry.id}-detail`}
                        className='border-border border-b last:border-b-0'
                      >
                        <td colSpan={7} className='bg-muted/40 px-4 py-2.5 text-xs'>
                          <span className='text-muted-foreground font-medium'>
                            {t('logs.errorDetail')}:{' '}
                          </span>
                          <span className='break-words font-mono'>
                            {entry.error_message || t('logs.unknownError')}
                          </span>
                        </td>
                      </tr>
                    )}
                  </>
                ))}
              </tbody>
            </table>
          </div>
          {query.hasNextPage && (
            <div className='mt-4 text-center'>
              <Button
                variant='outline'
                className='h-7 text-xs'
                disabled={query.isFetchingNextPage}
                onClick={() => void query.fetchNextPage()}
              >
                {query.isFetchingNextPage ? t('common.loading') : t('logs.loadMore')}
              </Button>
            </div>
          )}
        </>
      )}
    </PageContainer>
  );
}
