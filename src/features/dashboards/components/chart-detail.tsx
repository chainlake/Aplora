'use client';

import * as React from 'react';
import { useParams } from 'react-router-dom';
import { useWorkspaceRoutes } from '@/features/workspaces/hooks/use-workspace-routes';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';

import PageContainer from '@/components/layout/page-container';
import { Badge } from '@/components/ui/badge';
import { Icons } from '@/components/icons';
import { toast } from 'sonner';
import { GwChartCard } from '@/features/ai-agent/components/gw-chart-card';

import { getChart, refreshChartById } from '../api/charts-service';

// Batch 3 (Chart <-> Metric): a standalone view of a single chart asset. It
// reuses the existing `GwChartCard` renderer (no separate render path) and, for
// metric-backed charts, surfaces the originating metric + a Refresh button that
// re-runs the metric query via POST /api/charts/:id/refresh.
export function ChartDetail() {
  const { t } = useTranslation();
  const params = useParams<{ chartId: string }>();
  const routes = useWorkspaceRoutes();
  const workspaceId = routes?.workspaceId ?? '';
  const chartId = params.chartId ?? '';
  const queryClient = useQueryClient();
  const queryKey = ['charts', 'detail', chartId] as const;

  const { data, isLoading, error } = useQuery({
    queryKey,
    queryFn: () => getChart(chartId),
    enabled: Boolean(chartId)
  });

  const refresh = useMutation({
    mutationFn: () => refreshChartById(chartId),
    onSuccess: (result) => {
      // Persist the refreshed snapshot so the card re-renders with new rows.
      queryClient.setQueryData(queryKey, (prev: unknown) => {
        const prevData = (prev as { data?: Record<string, unknown> } | undefined)?.data ?? {};
        return { ...(prev as object), data: { ...prevData, config: result.config } };
      });
      if (result.status === 'success') {
        toast.success(t('dashboard.chartRefreshed'));
      } else {
        toast.error(result.error ?? t('dashboard.refreshFailed'));
      }
    },
    onError: (e: Error) => toast.error(e.message ?? t('dashboard.refreshFailed'))
  });

  if (!chartId) {
    return (
      <PageContainer pageTitle={t('dashboard.notFound')} pageDescription=''>
        <p className='text-muted-foreground text-sm'>{t('dashboard.noChartSpecified')}</p>
      </PageContainer>
    );
  }

  if (isLoading) {
    // Reuse PageContainer's built-in PageSkeleton (isLoading) for the loading
    // placeholder; the sr-only child satisfies the required `children` prop.
    return (
      <PageContainer pageTitle={t('dashboard.loading')} pageDescription='' isLoading>
        <span className='sr-only'>{t('dashboard.loadingChart')}</span>
      </PageContainer>
    );
  }

  if (error || !data) {
    return (
      <PageContainer pageTitle={t('dashboard.chart')} pageDescription=''>
        <p className='text-destructive text-sm'>
          {(error as Error)?.message ?? t('dashboard.chartNotFound')}
        </p>
      </PageContainer>
    );
  }

  const sourceMetric = data.config.sourceMetric;

  return (
    <PageContainer
      pageTitle={data.title || t('dashboard.chart')}
      pageDescription={t('dashboard.viewRefreshChart')}
    >
      <div className='flex flex-col gap-4'>
        <div className='flex flex-wrap items-center gap-2'>
          <Badge variant='outline' className='gap-1.5'>
            <Icons.chartBar className='size-3.5' />
            {data.chartType}
          </Badge>
          {sourceMetric ? (
            <Badge variant='secondary' className='gap-1.5'>
              <Icons.sparkles className='size-3.5' />
              {t('dashboard.sourceMetric', { name: sourceMetric.metricName })}
            </Badge>
          ) : (
            <Badge variant='outline' className='gap-1.5'>
              <Icons.terminal className='size-3.5' />
              {t('dashboard.fixedQuerySnapshot')}
            </Badge>
          )}
        </div>

        <GwChartCard
          spec={data.config}
          workspaceId={workspaceId}
          showSaveAction
          fillHeight
          onRefresh={sourceMetric ? () => refresh.mutate() : undefined}
          isRefreshing={refresh.isPending}
        />
      </div>
    </PageContainer>
  );
}
