'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useTheme } from 'next-themes';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from '@/components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Icons } from '@/components/icons';
import { cn } from '@/lib/utils';
import { AiMarkdown } from '../components/ai-markdown';
import { LazyEChartView } from '../components/lazy-echart-view';
import type { ChartSection, DashboardDSL, DashboardSection, TableSection } from './dsl';
import { toEChartsOption } from './to-echarts-option';
import { refreshDslChartData, type ChartDataOverride } from './dashboard-api';
import { userFacingError } from '@/lib/user-error';

/**
 * 完整看板渲染 — 只在右侧面板使用，直接填满面板宽度，
 * 无需全宽突破。纯渲染：DSL in → JSX out。
 */

interface DashboardRendererProps {
  dsl: DashboardDSL;
  /** 标题默认渲染；右侧面板 header 已有标题时传 false 去重 */
  showTitle?: boolean;
  /** query_id → 最新数据（菜单级整板刷新写入，优先于 section 内联数据）。 */
  dataOverrides?: Record<string, ChartDataOverride>;
}

export function DashboardRenderer({
  dsl,
  showTitle = true,
  dataOverrides
}: DashboardRendererProps) {
  return (
    <div className='ai-dashboard-canvas flex min-w-0 flex-col gap-4'>
      <div className='flex min-w-0 flex-col gap-1'>
        {showTitle && <h3 className='text-sm font-semibold'>{dsl.title}</h3>}
        {dsl.period && (
          <div>
            <Badge variant='outline' className='shrink-0 px-1.5 py-0 text-xs font-medium'>
              {dsl.period}
            </Badge>
          </div>
        )}
        {dsl.description && (
          <p className='text-muted-foreground text-xs leading-relaxed'>{dsl.description}</p>
        )}
      </div>

      {dsl.tabs && dsl.tabs.length > 0 ? (
        <Tabs defaultValue={dsl.tabs[0].id} className='min-w-0'>
          <TabsList>
            {dsl.tabs.map((tab) => (
              <TabsTrigger key={tab.id} value={tab.id} className='text-xs'>
                {tab.label}
              </TabsTrigger>
            ))}
          </TabsList>
          {dsl.tabs.map((tab) => (
            <TabsContent key={tab.id} value={tab.id} className='mt-3 min-w-0'>
              <SectionList sections={tab.sections} dataOverrides={dataOverrides} />
            </TabsContent>
          ))}
        </Tabs>
      ) : (
        <SectionList sections={dsl.sections ?? []} dataOverrides={dataOverrides} />
      )}

      {dsl.footnote && (
        <div className='border-t border-border/60 pt-2'>
          <p className='text-muted-foreground text-dense leading-relaxed'>{dsl.footnote}</p>
        </div>
      )}
    </div>
  );
}

function SectionList({
  sections,
  dataOverrides
}: {
  sections: DashboardSection[];
  dataOverrides?: Record<string, ChartDataOverride>;
}) {
  return (
    <div className='flex min-w-0 flex-col gap-4'>
      {sections.map((section, index) =>
        renderSection(section, `${section.type}-${index}`, dataOverrides)
      )}
    </div>
  );
}

function renderSection(
  section: DashboardSection,
  key: string,
  dataOverrides?: Record<string, ChartDataOverride>
): React.ReactNode {
  switch (section.type) {
    case 'stat_cards':
      return <StatCards key={key} cards={section.cards} />;
    case 'chart':
      return <ChartCard key={key} section={section} dataOverrides={dataOverrides} />;
    case 'table':
      return <TableCard key={key} section={section} />;
    case 'text':
      return (
        <div key={key} className='min-w-0 text-sm leading-relaxed'>
          <AiMarkdown content={section.content} />
        </div>
      );
    case 'row':
      return (
        <div
          key={key}
          data-cols={section.columns.length}
          className='ai-dashboard-row min-w-0'
          style={{ gridTemplateColumns: `repeat(${section.columns.length}, minmax(0, 1fr))` }}
        >
          {section.columns.map((colSections, columnIndex) => (
            <div key={columnIndex} className='flex min-w-0 flex-col gap-3'>
              {colSections.map((child, childIndex) =>
                renderSection(child, `${key}-${columnIndex}-${childIndex}`, dataOverrides)
              )}
            </div>
          ))}
        </div>
      );
  }
}

function StatCards({
  cards
}: {
  cards: { label: string; value: string; delta?: string; trend?: 'up' | 'down' | 'neutral' }[];
}) {
  return (
    <div className='flex flex-wrap gap-2'>
      {cards.map((card, index) => (
        <div
          key={`${card.label}-${index}`}
          className='border-border/60 bg-card min-w-32 flex-1 rounded-xl border px-3 py-2.5'
        >
          <p className='text-muted-foreground truncate text-dense'>{card.label}</p>
          <p className='mt-0.5 truncate text-lg font-semibold tracking-tight'>{card.value}</p>
          {card.delta && (
            <p
              className={cn(
                'mt-0.5 flex items-center gap-1 text-dense font-medium',
                card.trend === 'up' && 'text-emerald-600 dark:text-emerald-500',
                card.trend === 'down' && 'text-red-500',
                (!card.trend || card.trend === 'neutral') && 'text-muted-foreground'
              )}
            >
              {card.trend === 'up' && <Icons.trendingUp className='size-3' />}
              {card.trend === 'down' && <Icons.trendingDown className='size-3' />}
              {card.trend === 'neutral' && <Icons.minus className='size-3' />}
              <span className='truncate'>{card.delta}</span>
            </p>
          )}
        </div>
      ))}
    </div>
  );
}

function ChartCard({
  section,
  dataOverrides
}: {
  section: ChartSection;
  dataOverrides?: Record<string, ChartDataOverride>;
}) {
  const { t } = useTranslation();
  const { resolvedTheme } = useTheme();
  const dark = resolvedTheme === 'dark';
  const [refreshing, setRefreshing] = React.useState(false);
  const [refreshError, setRefreshError] = React.useState<string | null>(null);
  // 单卡刷新写入本地；菜单级整板刷新的 overrides 到达时优先采用。
  const [liveData, setLiveData] = React.useState(section.data);
  const override = section.query_id ? dataOverrides?.[section.query_id] : undefined;
  const data = override ?? liveData;
  const option = React.useMemo(
    () => toEChartsOption({ ...section, data }, dark) as unknown as Record<string, unknown>,
    [section, data, dark]
  );

  const handleRefresh = async () => {
    if (!section.query_id || refreshing) return;
    setRefreshing(true);
    setRefreshError(null);
    try {
      setLiveData(await refreshDslChartData(section.query_id, section));
    } catch (error) {
      setRefreshError(userFacingError(error, t('dashboard.refreshFailed')));
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <div className='border-border/60 bg-card min-w-0 rounded-xl border p-3'>
      <div className='flex items-start justify-between gap-2'>
        <div className='min-w-0'>
          <p className='truncate text-sm font-medium'>{section.title}</p>
          {section.subtitle && (
            <p className='text-muted-foreground mt-0.5 text-xs leading-relaxed'>
              {section.subtitle}
            </p>
          )}
        </div>
        {section.query_id && (
          <Button
            type='button'
            size='sm'
            variant='ghost'
            className='h-7 shrink-0 gap-1.5 px-2 text-xs'
            disabled={refreshing}
            onClick={() => void handleRefresh()}
            aria-label={t('dashboard.refreshChart')}
          >
            <Icons.refresh className={cn('size-3.5', refreshing && 'animate-spin')} />
            {t('dashboard.refreshChart')}
          </Button>
        )}
      </div>
      {refreshError && <p className='text-muted-foreground mt-1 text-dense'>{refreshError}</p>}
      {section.error && (
        <p className='mt-1 text-dense leading-relaxed text-red-600 dark:text-red-400' role='alert'>
          {t('dashboard.chartLoadFailed')}: {section.error}
        </p>
      )}
      {/* 固定高度：EChartView 按容器 ResizeObserver 重绘，不依赖百分比撑开 */}
      <LazyEChartView option={option} className='mt-1 h-64 w-full min-w-0' />
    </div>
  );
}

function formatCell(
  value: string | number,
  format: TableSection['columns'][number]['format']
): string {
  if (typeof value === 'string' || format === 'string') return String(value);
  switch (format) {
    case 'currency':
      return `$${value.toLocaleString()}`;
    case 'percent':
      return `${value}%`;
    default:
      return value.toLocaleString();
  }
}

function TableCard({ section }: { section: TableSection }) {
  return (
    <div className='border-border/60 bg-card min-w-0 rounded-xl border p-3'>
      <p className='mb-2 truncate text-sm font-medium'>{section.title}</p>
      <div className='min-w-0 overflow-x-auto'>
        <Table>
          <TableHeader>
            <TableRow>
              {section.columns.map((column) => (
                <TableHead
                  key={column.key}
                  className={cn(
                    'text-sm',
                    column.align === 'right' && 'text-right',
                    column.align === 'center' && 'text-center'
                  )}
                >
                  {column.label}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {section.rows.map((row, index) => (
              <TableRow key={index}>
                {section.columns.map((column) => {
                  const value = row[column.key];
                  return (
                    <TableCell
                      key={column.key}
                      className={cn(
                        'text-sm',
                        (column.align === 'right' || column.format !== 'string') &&
                          'text-right tabular-nums',
                        column.align === 'center' && 'text-center'
                      )}
                    >
                      {formatCell(value ?? '', column.format)}
                    </TableCell>
                  );
                })}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}
