'use client';

// DashboardSpec v2 renderer (Batch 1 unified spec).
//
// Renders a stored v2 dashboard: tabs + grid cards. Chart cards execute
// their inline QuerySpec live (per card, user permissions + audit via the
// existing metric endpoint); referenced chart assets and frozen snapshots
// render from stored rows. v1 DSL keeps rendering through DashboardRenderer.
import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { Responsive as ResponsiveReactGridLayout, type Layout } from 'react-grid-layout';

import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { AiMarkdown } from '../components/ai-markdown';
import type { DashboardVariable } from '@/features/dashboards/api/types';
import { DashboardFilterBar } from '@/features/dashboards/components/dashboard-filter-bar';
import { toast } from 'sonner';
import { applyV2Filters, fetchDimensionValues } from './dashboard-api';
import type { DashboardCard, DashboardSpecV2 } from './spec-v2';
import { ChartCardView, RefChartCard, StatCardView, type CardOverride } from './v2-card';
import { userFacingError } from '@/lib/user-error';

const BREAKPOINTS = { lg: 1024, md: 640, sm: 0 };
const COLS = { lg: 12, md: 8, sm: 4 };

/** Same derivation as the dashboards page: clamp lg layout into 8 cols,
 * stack full-width on phones. */
function adaptLayoutForCols(base: Layout[], cols: number): Layout[] {
  return base.map((item, index) => {
    if (cols <= 4) {
      return {
        ...item,
        x: 0,
        y: index * (item.h || 8),
        w: cols,
        minW: Math.min(item.minW ?? 2, cols)
      };
    }
    const w = Math.min(item.w, cols);
    return {
      ...item,
      w,
      x: Math.min(item.x, Math.max(0, cols - w)),
      minW: Math.min(item.minW ?? 4, cols)
    };
  });
}

export function DashboardV2Renderer({
  spec,
  workspaceId,
  showTitle = true,
  dashboardId
}: {
  spec: DashboardSpecV2;
  workspaceId: string;
  showTitle?: boolean;
  /** Persisted dashboard id. Without it the filter bar is hidden: filter
   * values can only be applied server-side against a stored dashboard. */
  dashboardId?: string;
}) {
  const { t } = useTranslation();
  const [activeTab, setActiveTab] = React.useState<string | undefined>(spec.tabs[0]?.id);
  const tabs = spec.tabs;
  const visibleCards = React.useMemo(() => {
    if (!tabs.length) return spec.cards;
    const tabId = activeTab ?? tabs[0]?.id;
    return spec.cards.filter((card) => card.tabId === tabId);
  }, [spec.cards, tabs, activeTab]);
  const layouts = React.useMemo(() => {
    const lg: Layout[] = spec.layout
      .filter((item) => visibleCards.some((card) => card.id === item.cardId))
      .map((item) => ({ i: item.cardId, ...item }));
    return { lg, md: adaptLayoutForCols(lg, 8), sm: adaptLayoutForCols(lg, 4) };
  }, [spec.layout, visibleCards]);

  // ---- Batch 2 filters -------------------------------------------------
  // Variables mirror the v2 spec filters for the shared filter bar. Applied
  // values live here (keyed by filter id); overrides carry the server's
  // refreshed rows per card and suspend those cards' own live queries.
  const variables = React.useMemo<DashboardVariable[]>(
    () =>
      spec.filters.map((filter) => ({
        id: filter.id,
        name: filter.name,
        type: filter.type,
        config: {
          ...(filter.target.modelId ? { modelId: filter.target.modelId } : {}),
          dimension: filter.target.dimension,
          ...(filter.default !== undefined ? { default: filter.default } : {})
        }
      })),
    [spec.filters]
  );
  const [appliedValues, setAppliedValues] = React.useState<Record<string, unknown>>({});
  const [overrides, setOverrides] = React.useState<
    Record<
      string,
      { rows: Record<string, unknown>[]; columns: Array<{ name: string; type?: string }> }
    >
  >({});
  const [applying, setApplying] = React.useState(false);
  const filterActive = React.useMemo(
    () =>
      spec.filters.some((filter) => {
        const value = appliedValues[filter.id];
        if (value === undefined || value === null || value === '') return false;
        if (typeof value === 'object' && !Array.isArray(value)) {
          const { from, to } = value as { from?: unknown; to?: unknown };
          return Boolean(from || to);
        }
        return true;
      }),
    [spec.filters, appliedValues]
  );
  // The shared bar keys pending state by variable *name*.
  const pendingNames = React.useMemo(
    () => new Set<string>(applying ? spec.filters.map((f) => f.name) : []),
    [applying, spec.filters]
  );
  const handleApplyFilter = React.useCallback(
    async (variable: DashboardVariable, value: unknown) => {
      const next = { ...appliedValues, [variable.id]: value };
      setAppliedValues(next);
      if (!dashboardId) return;
      setApplying(true);
      try {
        const result = await applyV2Filters(dashboardId, next);
        const nextOverrides: Record<
          string,
          { rows: Record<string, unknown>[]; columns: Array<{ name: string; type?: string }> }
        > = {};
        for (const refreshed of result.refreshed) {
          nextOverrides[refreshed.cardId] = { rows: refreshed.rows, columns: refreshed.columns };
        }
        setOverrides(nextOverrides);
      } catch (error) {
        toast.error(userFacingError(error, t('dashboard.failedToApplyFilter')));
      } finally {
        setApplying(false);
      }
    },
    [appliedValues, dashboardId, t]
  );
  const resolveDimensionOptions = React.useCallback(
    async (variable: DashboardVariable): Promise<string[]> => {
      const modelId = variable.config.modelId;
      const dimension = variable.config.dimension;
      if (!modelId || !dimension) return [];
      try {
        return await fetchDimensionValues(modelId, dimension, undefined, 200);
      } catch {
        return [];
      }
    },
    []
  );

  if (spec.cards.length === 0) {
    return (
      <div className='ai-dashboard-canvas flex min-w-0 flex-col gap-4'>
        {showTitle && <h3 className='text-sm font-semibold'>{spec.title}</h3>}
        <p className='text-muted-foreground py-10 text-center text-sm'>{t('dashboard.v2Empty')}</p>
      </div>
    );
  }

  return (
    <div className='ai-dashboard-canvas flex min-w-0 flex-col gap-4'>
      {showTitle && (
        <div className='flex min-w-0 flex-col gap-1'>
          <h3 className='text-sm font-semibold'>{spec.title}</h3>
          {spec.description && (
            <p className='text-muted-foreground text-xs leading-relaxed'>{spec.description}</p>
          )}
        </div>
      )}
      {dashboardId && variables.length > 0 ? (
        <DashboardFilterBar
          variables={variables}
          pendingNames={pendingNames}
          onApply={(variable, value) => void handleApplyFilter(variable, value)}
          resolveOptions={resolveDimensionOptions}
          dateRangePresets
        />
      ) : null}
      {tabs.length > 0 ? (
        <Tabs value={activeTab ?? tabs[0].id} onValueChange={setActiveTab} className='min-w-0'>
          <TabsList>
            {tabs.map((tab) => (
              <TabsTrigger key={tab.id} value={tab.id} className='text-xs'>
                {tab.label}
              </TabsTrigger>
            ))}
          </TabsList>
          {tabs.map((tab) => (
            <TabsContent key={tab.id} value={tab.id} className='mt-3 min-w-0'>
              <CardsGrid
                cards={visibleCards}
                layouts={layouts}
                workspaceId={workspaceId}
                overrides={overrides}
                filterActive={filterActive}
              />
            </TabsContent>
          ))}
        </Tabs>
      ) : (
        <CardsGrid
          cards={visibleCards}
          layouts={layouts}
          workspaceId={workspaceId}
          overrides={overrides}
          filterActive={filterActive}
        />
      )}
    </div>
  );
}

function CardsGrid({
  cards,
  layouts,
  workspaceId,
  overrides,
  filterActive
}: {
  cards: DashboardCard[];
  layouts: { lg: Layout[]; md: Layout[]; sm: Layout[] };
  workspaceId: string;
  overrides: Record<string, CardOverride>;
  filterActive: boolean;
}) {
  return (
    <ResponsiveReactGridLayout
      className='dashboard-chart-grid min-h-48'
      layouts={layouts}
      breakpoints={BREAKPOINTS}
      cols={COLS}
      rowHeight={34}
      margin={[16, 16]}
      containerPadding={[0, 0]}
      compactType='vertical'
      preventCollision={false}
      isDraggable={false}
      isResizable={false}
    >
      {cards.map((card) => (
        <div key={card.id} className='min-w-0'>
          {card.kind === 'text' ? (
            <div className='border-border/60 bg-card min-w-0 rounded-xl border p-3 text-sm leading-relaxed'>
              <AiMarkdown content={card.markdown} />
            </div>
          ) : card.kind === 'stat' ? (
            <StatCardView card={card} workspaceId={workspaceId} overrideRows={overrides[card.id]} />
          ) : card.kind === 'chart' && card.ref ? (
            <RefChartCard chartId={card.ref.chartId} workspaceId={workspaceId} />
          ) : card.kind === 'chart' && card.inline ? (
            <ChartCardView
              card={card}
              workspaceId={workspaceId}
              overrideRows={overrides[card.id]}
              filterActive={filterActive}
            />
          ) : null}
        </div>
      ))}
    </ResponsiveReactGridLayout>
  );
}
