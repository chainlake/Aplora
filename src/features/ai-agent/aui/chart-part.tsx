'use client';

// Renders `data-chart` message parts (Gateway `chart-data` SSE events,
// persisted as `chart_specs_json`) with the existing ECharts card.
// Lazy-loaded so the Thread bundle stays light — same code-splitting
// rationale the message list always had.

import * as React from 'react';

import { Skeleton } from '@/components/ui/skeleton';
import type { AgentChartSpec } from '../utils/types';

const GwChartCard = React.lazy(() =>
  import('../components/gw-chart-card').then((module) => ({ default: module.GwChartCard }))
);

const WorkspaceIdContext = React.createContext<string>('');

export function ChartPartProjectProvider({
  workspaceId,
  children
}: {
  workspaceId: string;
  children: React.ReactNode;
}) {
  return <WorkspaceIdContext.Provider value={workspaceId}>{children}</WorkspaceIdContext.Provider>;
}

export function ChartDataPart({ data }: { data: unknown }) {
  const workspaceId = React.useContext(WorkspaceIdContext);
  const spec = data as AgentChartSpec;
  if (!spec || typeof spec !== 'object' || !spec.chartType) return null;
  return (
    <React.Suspense fallback={<Skeleton className='h-64 w-full rounded-xl' />}>
      <GwChartCard spec={spec} workspaceId={workspaceId} />
    </React.Suspense>
  );
}
