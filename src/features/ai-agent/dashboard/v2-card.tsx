'use client';

// Shared v2 card views (Batch 3b).
//
// The read-only renderer (`dashboard-v2-renderer.tsx`) and the workspace
// editor (`dashboard-v2-editor.tsx`) render identical cards; these pieces
// live here so both stay in sync. Moved verbatim from the renderer — no
// behavior change.
import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';

import { Button } from '@/components/ui/button';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from '@/components/ui/table';
import { Icons } from '@/components/icons';
import { cn } from '@/lib/utils';
import { GwChartCard } from '../components/gw-chart-card';
import { getChart } from '@/features/dashboards/api/charts-service';
import type { AgentChartSpec } from '../utils/types';
import { runQuerySpec } from './dashboard-api';
import { resolveMapping } from './chart-registry';
import type { DashboardCard, QuerySpec } from './spec-v2';
import { userFacingError } from '@/lib/user-error';

export interface CardRows {
  rows: Record<string, unknown>[];
  columns: Array<{ name: string; type?: string }>;
  isLoading: boolean;
  error: string | null;
  refetch: () => void;
  isRefetching: boolean;
  /** True when rendering frozen snapshot rows instead of live results. */
  stale: boolean;
}

export function snapshotOf(card: {
  inline?: {
    snapshot?:
      | { rows: Record<string, unknown>[]; columns: Array<{ name: string; type?: string }> }
      | undefined;
  };
}): {
  rows: Record<string, unknown>[];
  columns: Array<{ name: string; type?: string }>;
} | null {
  const snapshot = card.inline?.snapshot;
  if (!snapshot) return null;
  return { rows: snapshot.rows, columns: snapshot.columns };
}

/** Live rows for an inline QuerySpec, falling back to the frozen snapshot.
 * `suspended` skips the live query entirely (a filter-apply override supplies
 * the rows instead). */
export function useInlineQueryRows(
  query: QuerySpec | undefined,
  workspaceId: string,
  snapshot: {
    rows: Record<string, unknown>[];
    columns: Array<{ name: string; type?: string }>;
  } | null,
  suspended = false
): CardRows {
  const { t } = useTranslation();
  const enabled = query !== undefined && query.kind === 'metric' && !suspended;
  const result = useQuery({
    queryKey: ['metric-query', workspaceId, query],
    queryFn: () => runQuerySpec(query as Extract<QuerySpec, { kind: 'metric' }>, 1000),
    enabled,
    staleTime: 30 * 1000,
    retry: false
  });
  const refetch = React.useCallback(() => {
    void result.refetch();
  }, [result]);
  if (!enabled) {
    if (snapshot) {
      return {
        ...snapshot,
        isLoading: false,
        error: null,
        refetch,
        isRefetching: false,
        stale: true
      };
    }
    return {
      rows: [],
      columns: [],
      isLoading: false,
      error: query?.kind === 'sql' ? t('dashboard.v2SqlNotSupported') : t('dashboard.v2NoQuery'),
      refetch,
      isRefetching: false,
      stale: false
    };
  }
  if (result.isSuccess) {
    return {
      rows: result.data.rows,
      columns: result.data.columns,
      isLoading: false,
      error: null,
      refetch,
      isRefetching: result.isFetching,
      stale: false
    };
  }
  if (snapshot) {
    return {
      ...snapshot,
      isLoading: false,
      error: result.error ? userFacingError(result.error) : null,
      refetch,
      isRefetching: result.isFetching,
      stale: true
    };
  }
  return {
    rows: [],
    columns: [],
    isLoading: result.isLoading,
    error: result.error ? userFacingError(result.error) : null,
    refetch,
    isRefetching: result.isFetching,
    stale: false
  };
}

export function toAgentSpec(
  cardId: string,
  title: string | undefined,
  vizType: string,
  mapping: { x?: string; y?: string | string[] },
  rows: Record<string, unknown>[],
  columns: Array<{ name: string; type?: string }>
): AgentChartSpec {
  const columnNames = columns.length > 0 ? columns.map((c) => c.name) : Object.keys(rows[0] ?? {});
  const columnTypes = new Map(columns.map((c) => [c.name, c.type]));
  const { xAxis, yAxis } = resolveMapping(mapping, columnNames);
  return {
    id: cardId,
    chartType: vizType,
    title,
    xAxis: xAxis ?? columnNames[0] ?? '',
    yAxis: yAxis.length === 1 ? yAxis[0] : yAxis,
    columns: columnNames.map((name) => ({ name, type: columnTypes.get(name) ?? 'Unknown' })),
    rows
  };
}

export function CardShell({
  title,
  stale,
  error,
  isLoading,
  onRetry,
  children
}: {
  title?: string;
  stale: boolean;
  error: string | null;
  isLoading: boolean;
  onRetry?: () => void;
  children: React.ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <div className='border-border/60 bg-card flex h-full min-w-0 flex-col overflow-hidden rounded-xl border p-3'>
      <div className='mb-1 flex min-w-0 flex-1 flex-col'>
        {(title || stale) && (
          <div className='mb-1 flex min-w-0 items-center gap-2'>
            {title && <p className='truncate text-sm font-medium'>{title}</p>}
            {stale && (
              <span
                className='border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-500 inline-flex shrink-0 items-center gap-1 rounded-md border px-1.5 py-0.5 text-xs font-medium'
                title={t('dashboard.v2StaleSnapshot')}
              >
                <Icons.alertCircle className='size-3' />
                {t('dashboard.v2StaleSnapshotShort')}
              </span>
            )}
          </div>
        )}
        {isLoading ? (
          <p className='text-muted-foreground py-8 text-center text-xs'>
            {t('dashboard.loadingChart')}
          </p>
        ) : error && !stale ? (
          <div className='flex flex-col items-center gap-2 py-8 text-center'>
            <p className='text-muted-foreground max-w-60 text-xs'>{error}</p>
            {onRetry && (
              <Button
                type='button'
                size='sm'
                variant='outline'
                className='h-7 px-2.5 text-xs'
                onClick={onRetry}
              >
                <Icons.refresh className='size-3.5' />
                {t('common.retry')}
              </Button>
            )}
          </div>
        ) : (
          children
        )}
      </div>
    </div>
  );
}

export function TableCardView({
  title,
  columns,
  rows
}: {
  title?: string;
  columns: string[];
  rows: Record<string, unknown>[];
}) {
  return (
    <div className='border-border/60 bg-card h-full min-w-0 overflow-hidden rounded-xl border p-3'>
      {title && <p className='mb-2 truncate text-sm font-medium'>{title}</p>}
      <div className='min-w-0 overflow-auto'>
        <Table>
          <TableHeader>
            <TableRow>
              {columns.map((column) => (
                <TableHead key={column} className='text-sm'>
                  {column}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row, index) => (
              <TableRow key={index}>
                {columns.map((column) => (
                  <TableCell key={column} className='text-sm tabular-nums'>
                    {String(row[column] ?? '')}
                  </TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}

export function ChartCardView({
  card,
  workspaceId,
  overrideRows,
  filterActive
}: {
  card: Extract<DashboardCard, { kind: 'chart' }>;
  workspaceId: string;
  /** Filter-apply result rows: when present the live query is suspended. */
  overrideRows?: {
    rows: Record<string, unknown>[];
    columns: Array<{ name: string; type?: string }>;
  };
  /** A filter value is set somewhere on the board. */
  filterActive?: boolean;
}) {
  const { t } = useTranslation();
  const snapshot = React.useMemo(() => snapshotOf(card), [card]);
  const inlineQuery = card.inline?.query;
  const live = useInlineQueryRows(inlineQuery, workspaceId, snapshot, overrideRows !== undefined);
  const shown: CardRows =
    overrideRows !== undefined
      ? {
          rows: overrideRows.rows,
          columns: overrideRows.columns,
          isLoading: false,
          error: null,
          refetch: live.refetch,
          isRefetching: false,
          stale: false
        }
      : live;
  const vizType = card.inline?.viz.type ?? 'bar';
  const mapping = card.inline?.viz.mapping ?? {};

  if (!shown.isLoading && !shown.error && shown.rows.length === 0) {
    return (
      <CardShell title={card.title} stale={shown.stale} error={null} isLoading={false}>
        <p className='text-muted-foreground py-8 text-center text-xs'>{t('dashboard.v2NoData')}</p>
      </CardShell>
    );
  }

  if (vizType === 'table') {
    const columns =
      shown.columns.length > 0
        ? shown.columns.map((c) => c.name)
        : Object.keys(shown.rows[0] ?? {});
    return (
      <CardShell
        title={undefined}
        stale={shown.stale}
        error={shown.stale ? null : shown.error}
        isLoading={shown.isLoading}
        onRetry={shown.refetch}
      >
        <TableCardView title={card.title} columns={columns} rows={shown.rows} />
        {shown.stale && shown.error && (
          <p className='text-muted-foreground mt-1 text-dense'>{shown.error}</p>
        )}
      </CardShell>
    );
  }

  // Raw-SQL cards never auto-bind (Batch 2): they keep rendering their own
  // rows, with an explicit badge while a filter is active.
  const sqlNoFilter = inlineQuery?.kind === 'sql' && Boolean(filterActive);
  const spec = toAgentSpec(card.id, card.title, vizType, mapping, shown.rows, shown.columns);
  return (
    <CardShell
      title={undefined}
      stale={shown.stale}
      error={shown.stale ? null : shown.error}
      isLoading={shown.isLoading}
      onRetry={shown.refetch}
    >
      <div className={cn('min-h-0 flex-1', shown.stale && 'opacity-90')}>
        {sqlNoFilter && (
          <p className='text-muted-foreground mb-1 flex items-center gap-1 text-dense'>
            <Icons.alertCircle className='size-3 shrink-0' />
            {t('dashboard.v2SqlNoFilter')}
          </p>
        )}
        <GwChartCard
          spec={spec}
          workspaceId={workspaceId}
          showSaveAction={false}
          fillHeight
          className='h-full'
          onRefresh={inlineQuery?.kind === 'metric' ? shown.refetch : undefined}
          isRefreshing={shown.isRefetching}
        />
      </div>
      {shown.stale && shown.error && (
        <p className='text-muted-foreground mt-1 text-dense'>{shown.error}</p>
      )}
    </CardShell>
  );
}

export function RefChartCard({ chartId, workspaceId }: { chartId: string; workspaceId: string }) {
  const { t } = useTranslation();
  const assetQuery = useQuery({
    queryKey: ['chart-asset', chartId],
    queryFn: () => getChart(chartId),
    staleTime: 30 * 1000,
    retry: false
  });
  if (assetQuery.isError) {
    return (
      <CardShell
        title={undefined}
        stale={false}
        error={t('dashboard.chartNotFound')}
        isLoading={false}
      >
        <span />
      </CardShell>
    );
  }
  if (!assetQuery.data) {
    return (
      <CardShell title={undefined} stale={false} error={null} isLoading>
        <span />
      </CardShell>
    );
  }
  return (
    <div className='h-full min-h-0'>
      <GwChartCard
        spec={assetQuery.data.config}
        workspaceId={workspaceId}
        showSaveAction={false}
        fillHeight
        className='h-full'
      />
    </div>
  );
}

export function StatCardView({
  card,
  workspaceId,
  overrideRows
}: {
  card: Extract<DashboardCard, { kind: 'stat' }>;
  workspaceId: string;
  overrideRows?: {
    rows: Record<string, unknown>[];
    columns: Array<{ name: string; type?: string }>;
  };
}) {
  const { t } = useTranslation();
  const live = useInlineQueryRows(card.query, workspaceId, null, overrideRows !== undefined);
  const rows = overrideRows !== undefined ? overrideRows.rows : live.rows;
  let value = card.value;
  if (card.query && card.query.kind === 'metric' && rows.length > 0) {
    const first = rows[0] as Record<string, unknown>;
    const aliases = card.query.metrics.map((_, index) =>
      card.query && card.query.kind === 'metric' && card.query.metrics.length === 1
        ? 'metric_value'
        : `metric_value_${index}`
    );
    const key =
      aliases.find((k) => first[k] !== undefined && first[k] !== null) ?? Object.keys(first)[0];
    if (key !== undefined) value = String(first[key] ?? '');
  }
  return (
    <div className='border-border/60 bg-card min-w-0 rounded-xl border px-3 py-2.5'>
      {card.label && <p className='text-muted-foreground truncate text-dense'>{card.label}</p>}
      {overrideRows === undefined && live.isLoading ? (
        <p className='text-muted-foreground mt-0.5 text-lg'>{t('dashboard.loading')}</p>
      ) : overrideRows === undefined && live.error ? (
        <p className='text-muted-foreground mt-0.5 truncate text-sm' title={live.error}>
          {card.value ?? '—'}
        </p>
      ) : (
        <p className='mt-0.5 truncate text-lg font-semibold tracking-tight'>{value ?? '—'}</p>
      )}
      {card.delta && (
        <p className='text-muted-foreground mt-0.5 truncate text-dense'>{card.delta}</p>
      )}
    </div>
  );
}

export type CardOverride = {
  rows: Record<string, unknown>[];
  columns: Array<{ name: string; type?: string }>;
};
