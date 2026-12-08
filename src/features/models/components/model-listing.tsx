'use client';

// Models listing — Batch B.
//
// Table of every visible semantic model in the current org. Mirrors the
// dashboard-listing data-fetching pattern (queryKey / queryFn / loading /
// empty / error states) and the enterprise table styling used across the
// console.

import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import Link from '@/spa/link';
import { useRouter, useSearchParams } from '@/spa/router';
import { useWorkspaceRoutes } from '@/features/workspaces/hooks/use-workspace-routes';
import { Icons } from '@/components/icons';
import { buttonVariants } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from '@/components/ui/table';

import { ModelSourceBadge } from './model-source-badge';
import { metricsQueryOptions, modelsQueryOptions } from '../api/queries';
import type { ModelSummary } from '../api/types';
import { ErrorState } from '@/components/ui/error-state';

function formatDate(value: string, locale: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString(locale);
}

export function ModelListing() {
  const { t, i18n } = useTranslation();
  const router = useRouter();
  const projectRoutes = useWorkspaceRoutes();
  const modelsHref = projectRoutes?.models ?? '/models';
  const query = useQuery(modelsQueryOptions());

  // Filter state lives in the URL (`?q=`, `?source=`) so it can be shared with
  // the global Models sidebar (app-sidebar.tsx) without a shared parent.
  const searchParams = useSearchParams();
  const search = searchParams.get('q') ?? '';
  const selectedConnection = searchParams.get('source');

  const models = useMemo(() => query.data ?? [], [query.data]);
  const isLoading = query.isLoading;
  const error = query.error instanceof Error ? query.error : null;

  const normalizedSearch = search.trim().toLowerCase();
  const filteredModels = useMemo(
    () =>
      models.filter(
        (m) =>
          (!selectedConnection || m.dataConnectionId === selectedConnection) &&
          (!normalizedSearch || m.name.toLowerCase().includes(normalizedSearch))
      ),
    [models, selectedConnection, normalizedSearch]
  );

  // One org-wide metrics request, grouped by modelId, gives real per-model
  // counts without an N+1 (one filtered call per row) request pattern.
  const metricsQuery = useQuery(metricsQueryOptions());
  const metricCountByModel = useMemo(() => {
    const counts = new Map<string, number>();
    for (const metric of metricsQuery.data ?? []) {
      counts.set(metric.modelId, (counts.get(metric.modelId) ?? 0) + 1);
    }
    return counts;
  }, [metricsQuery.data]);

  const openModel = (id: string) => {
    const href = projectRoutes?.model(id) ?? `/models/${id}`;
    router.push(href);
  };

  return (
    <div className='flex min-w-0 flex-1 flex-col gap-4'>
      <div className='flex items-center justify-end gap-2'>
        <Link
          href={projectRoutes?.modelCanvas ?? '/models/canvas'}
          className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'cursor-pointer')}
        >
          <Icons.share className='size-3.5' />
          {t('model.canvas.openModelView')}
        </Link>
        <Link
          href={`${modelsHref}/new`}
          className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'cursor-pointer')}
        >
          <Icons.add className='size-3.5' />
          {t('model.newModel')}
        </Link>
      </div>

      {isLoading && <div className='bg-muted h-96 animate-pulse rounded-xl' />}

      {error && <ErrorState error={error} onRetry={() => void query.refetch()} />}

      {!isLoading && !error && models.length === 0 && (
        <div className='border-border/70 bg-card flex min-h-72 flex-col items-center justify-center rounded-2xl border border-dashed p-8 text-center'>
          <h2 className='text-base font-semibold'>{t('model.noModels')}</h2>
          <p className='text-muted-foreground mt-1 max-w-sm text-sm'>{t('model.noModelsHint')}</p>
          <Link
            href={`${modelsHref}/new`}
            className={cn(buttonVariants({ size: 'sm' }), 'mt-4 cursor-pointer')}
          >
            <Icons.add className='size-3.5' />
            {t('model.newModel')}
          </Link>
        </div>
      )}

      {!isLoading && !error && models.length > 0 && (
        <div className='bg-card rounded-md border border-border/60'>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('model.colName')}</TableHead>
                <TableHead>{t('model.colBaseTable')}</TableHead>
                <TableHead className='text-right'>{t('model.colDimensions')}</TableHead>
                <TableHead className='text-right'>{t('model.colMetrics')}</TableHead>
                <TableHead>{t('model.colSource')}</TableHead>
                <TableHead>{t('model.colUpdated')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filteredModels.map((model: ModelSummary) => (
                <TableRow
                  key={model.id}
                  className='cursor-pointer'
                  onClick={() => openModel(model.id)}
                >
                  <TableCell className='font-medium'>{model.name}</TableCell>
                  <TableCell>
                    <span className='font-mono text-xs'>{model.baseTable}</span>
                  </TableCell>
                  <TableCell className='text-right tabular-nums'>
                    {model.dimensions.length}
                  </TableCell>
                  <TableCell className='text-right tabular-nums'>
                    {metricCountByModel.get(model.id) ?? 0}
                  </TableCell>
                  <TableCell>
                    <ModelSourceBadge source={model.source} />
                  </TableCell>
                  <TableCell className='text-muted-foreground text-xs'>
                    {formatDate(model.updatedAt, i18n.language)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}

      {!isLoading && !error && models.length > 0 && (
        <p className='text-muted-foreground text-xs'>
          {t('model.countOf', { count: models.length, filtered: filteredModels.length })}
          {selectedConnection && ` ${t('model.filteredBySource')}`}
        </p>
      )}
    </div>
  );
}
