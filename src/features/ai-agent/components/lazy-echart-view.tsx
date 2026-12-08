'use client';

import dynamic from '@/spa/dynamic';
import { Skeleton } from '@/components/ui/skeleton';

/**
 * Lazy-loaded wrapper around EChartView (echart-view.tsx), using this
 * codebase's own `dynamic()` shim (spa/dynamic.tsx -- a next/dynamic-
 * compatible wrapper over React.lazy + Suspense, kept from the original
 * Next.js-era migration and already the established pattern elsewhere)
 * rather than hand-rolling a second React.lazy/Suspense pattern that does
 * the same thing slightly differently.
 *
 * Found live (Mike, testing the AI Agent workspace): echart-view was
 * statically imported from gw-chart-card.tsx, which meant opening the
 * AI Agent page at all forced a ~595KB (203KB gzipped) echarts
 * download -- the single largest chunk in the whole app, bigger than
 * the main framework bundle -- before the workspace could even finish
 * loading, regardless of whether that particular conversation had a
 * chart in it yet. Workspace chart cards are rendered on demand, but
 * gw-chart-card.tsx's static import pulled the full echarts
 * payload in immediately regardless of whether a chart was actually
 * about to render. Same root cause, second call site, in
 * build-chart-dialog.tsx (Models -> Build chart).
 *
 * Not a bytes-saved fix -- a real chart still needs the same echarts
 * code eventually. What changes is WHEN: the chunk now only starts
 * downloading once a chart is actually about to render (option is
 * non-null), instead of blocking whatever page/tab happens to contain
 * this component's module.
 */

const EChartViewLazy = dynamic(
  () => import('./echart-view').then((module) => ({ default: module.EChartView })),
  { loading: () => <Skeleton className='h-full w-full' /> }
);

export function LazyEChartView({
  option,
  className,
  onEvents
}: {
  option: Record<string, unknown> | null;
  className?: string;
  onEvents?: Record<string, (...args: never[]) => void>;
}): React.ReactElement {
  return <EChartViewLazy option={option} className={className} onEvents={onEvents} />;
}
