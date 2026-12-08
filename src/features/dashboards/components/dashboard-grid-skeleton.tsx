'use client';

import { useTranslation } from 'react-i18next';

import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';

/**
 * Layout-shaped loading skeleton (Metabase `DashboardGridSkeleton` pattern,
 * first iteration).
 *
 * On first load the real RGL layouts are not known yet, so we render the
 * same 2-column rhythm `defaultLayout` produces (w6/h8 alternating) with
 * card-shaped placeholders: a title bar + a chart wave block. This reads as
 * the dashboard taking shape instead of one anonymous pulse block.
 */
export function DashboardGridSkeleton({ count = 4 }: { count?: number }) {
  const { t } = useTranslation();
  const cards = Array.from({ length: Math.max(1, Math.min(count, 6)) }, (_, i) => i);
  return (
    <div
      aria-busy='true'
      aria-label={t('dashboard.loadingDashboard')}
      className='grid grid-cols-1 gap-4 md:grid-cols-2'
    >
      {cards.map((i) => (
        <div
          key={i}
          className={cn(
            'border-border/60 bg-card min-w-0 rounded-lg border px-4 py-4 shadow-sm',
            // Alternate heights slightly so the skeleton echoes a real grid.
            i % 2 === 0 ? 'md:mb-0' : 'md:mt-6'
          )}
        >
          <Skeleton className='h-4 w-2/5' />
          <Skeleton className='mt-2 h-3 w-3/5' />
          <div className='mt-3 flex h-56 items-end gap-1.5'>
            {[40, 65, 30, 80, 55, 90, 45, 70, 52, 78, 38, 62].map((h, j) => (
              <Skeleton
                key={j}
                className='flex-1 rounded-sm'
                style={{ height: `${(h * (i % 3 === 0 ? 0.8 : 1)) | 0}%` }}
              />
            ))}
          </div>
        </div>
      ))}
      <span className='sr-only'>{t('common.loading')}</span>
    </div>
  );
}
