'use client';

import * as React from 'react';

import type { DashboardDSL } from './dsl';

/**
 * 消息流摘要卡片 → 右侧面板的打开通道。
 *
 * `Thread`（thread.aui.tsx）是纯展示组件，不持有看板 state；
 * 打开回调由页面层（ai-agent-view.tsx）通过此 context 提供。
 * 没有 provider 的挂载点（如 docked agent panel）读到 null，
 * 摘要卡片只展示、不显示「查看看板」按钮。
 */

const DashboardOpenContext = React.createContext<{
  onOpen: (dsl: DashboardDSL) => void;
  activeDsl: DashboardDSL | null;
} | null>(null);

/** 会话内产出的看板历史（按时间顺序），供右侧面板标题下拉切换。 */
export interface DashboardHistoryItem {
  id: string;
  dsl: DashboardDSL;
  createdAt: Date;
}

export function DashboardOpenProvider({
  onOpen,
  activeDsl,
  children
}: {
  onOpen: (dsl: DashboardDSL) => void;
  activeDsl: DashboardDSL | null;
  children: React.ReactNode;
}) {
  const value = React.useMemo(() => ({ onOpen, activeDsl }), [onOpen, activeDsl]);
  return <DashboardOpenContext.Provider value={value}>{children}</DashboardOpenContext.Provider>;
}

export function useDashboardOpen(): {
  onOpen: (dsl: DashboardDSL) => void;
  activeDsl: DashboardDSL | null;
} | null {
  return React.useContext(DashboardOpenContext);
}
