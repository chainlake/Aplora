'use client';

import { useTranslation } from 'react-i18next';

import { Badge } from '@/components/ui/badge';
import { Icons } from '@/components/icons';
import { cn } from '@/lib/utils';
import { useDashboardOpen } from './dashboard-open-context';
import type { DashboardDSL } from './dsl';

/**
 * 消息流里的看板摘要卡片 — 轻量，不渲染任何图表。
 * 点击「查看看板」通过 context 回调把 DSL 交给右侧面板渲染完整看板。
 * 没有打开通道（如 docked 面板）时只展示摘要，不显示按钮。
 */

interface DashboardSummaryCardProps {
  dsl: DashboardDSL;
  onOpen?: () => void;
  /** 当前面板正在展示此看板时高亮 */
  isActive?: boolean;
}

export function summarizeDashboard(dsl: DashboardDSL): { charts: number; stats: number } {
  const sections = dsl.tabs ? dsl.tabs.flatMap((tab) => tab.sections) : (dsl.sections ?? []);
  // row 的列拍平后再计数
  const flat = sections.flatMap((section) =>
    section.type === 'row' ? section.columns.flat() : [section]
  );
  return {
    charts: flat.filter((section) => section.type === 'chart').length,
    stats: flat
      .filter((section) => section.type === 'stat_cards')
      .reduce(
        (total, section) => (section.type === 'stat_cards' ? total + section.cards.length : total),
        0
      )
  };
}

/**
 * Dashboard summary card bound to the surrounding DashboardOpenProvider:
 * used as the single terminal card of an assistant message (bottom of the
 * reply, always visible). Without a provider (docked panel) it renders as a
 * non-interactive summary — same fail-closed behaviour as before.
 */
export function DashboardOpenCard({ dsl }: { dsl: DashboardDSL }) {
  const dashboard = useDashboardOpen();
  return (
    <DashboardSummaryCard
      dsl={dsl}
      isActive={
        dashboard?.activeDsl != null &&
        dashboard.activeDsl.title === dsl.title &&
        dashboard.activeDsl.version === dsl.version
      }
      onOpen={dashboard ? () => dashboard.onOpen(dsl) : undefined}
    />
  );
}

export function DashboardSummaryCard({ dsl, onOpen, isActive }: DashboardSummaryCardProps) {
  const { t } = useTranslation();
  const { charts, stats } = summarizeDashboard(dsl);

  const body = (
    <>
      {/* Amber tone shared with the overview page dashboard badge
          (`ICON_TONE_CLASSES.amber` in overview.tsx): the same feature is
          always recognizable by color, in light and dark mode. */}
      <span className='flex size-8 shrink-0 items-center justify-center rounded-lg bg-amber-50 text-amber-600 dark:bg-amber-500/15 dark:text-amber-400'>
        <Icons.dashboard className='size-4' />
      </span>
      <div className='min-w-0 flex-1'>
        <div className='flex flex-wrap items-center gap-2'>
          <p className='truncate text-sm font-medium'>{dsl.title}</p>
          {dsl.period && (
            <Badge variant='outline' className='shrink-0 px-1.5 py-0 text-xs font-medium'>
              {dsl.period}
            </Badge>
          )}
        </div>
        <p className='text-muted-foreground mt-0.5 truncate text-xs'>
          {t('dashboard.summaryCounts', {
            charts,
            stats
          })}
        </p>
      </div>
      {onOpen && (
        <span className='text-muted-foreground flex shrink-0 items-center gap-1 text-xs'>
          {t('dashboard.viewDashboard')}
          <Icons.chevronRight className='size-3.5' />
        </span>
      )}
    </>
  );

  // 无打开通道（如 docked 面板）时只展示，不可交互。
  if (!onOpen) {
    return (
      <div className='border-border/60 bg-card my-2 flex min-w-0 items-center gap-3 rounded-xl border px-3 py-2.5'>
        {body}
      </div>
    );
  }

  return (
    <div
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onOpen();
        }
      }}
      role='button'
      tabIndex={0}
      className={cn(
        'my-2 flex min-w-0 cursor-pointer items-center gap-3 rounded-xl border px-3 py-2.5 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring',
        isActive ? 'border-primary/30 bg-primary/8' : 'border-border/60 bg-card hover:bg-muted/60'
      )}
    >
      {body}
    </div>
  );
}
