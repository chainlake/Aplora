'use client';

import * as React from 'react';
import ReactEChartsCore from 'echarts-for-react/esm/core';
import * as echarts from 'echarts/core';
import { BarChart, LineChart, PieChart, ScatterChart } from 'echarts/charts';
import { GridComponent, TooltipComponent, LegendComponent } from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';

echarts.use([
  BarChart,
  LineChart,
  PieChart,
  ScatterChart,
  GridComponent,
  TooltipComponent,
  LegendComponent,
  CanvasRenderer
]);

/**
 * Single shared ECharts renderer used by both `GwChartCard` (agent / dashboard
 * charts) and the Models "Build chart" preview. Keeps the echarts module
 * registration in exactly one place so the two surfaces never drift.
 *
 * `onEvents` is the echarts-for-react event map (e.g. `{ click: handler }`).
 * It is optional and defaults to no listeners so non-interactive surfaces
 * (agent message stream, build-chart preview) pay nothing.
 */
export function EChartView({
  option,
  className,
  onEvents
}: {
  option: Record<string, unknown> | null;
  className?: string;
  onEvents?: Record<string, (...args: never[]) => void>;
}) {
  const ref = React.useRef<HTMLDivElement>(null);
  const chartRef = React.useRef<{ getEchartsInstance?: () => { resize: () => void } } | null>(null);

  const resizeChart = React.useCallback(() => {
    chartRef.current?.getEchartsInstance?.()?.resize();
  }, []);

  React.useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let raf = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => resizeChart());
    });
    observer.observe(el);
    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
    };
  }, [resizeChart]);

  // Grid-layout drag/resize keeps the container size animating for ~200ms
  // after mouse-up (CSS transform -> final position). One extra resize
  // after the transition settles prevents a half-width chart.
  const handleChartReady = React.useCallback(() => {
    requestAnimationFrame(() => resizeChart());
  }, [resizeChart]);

  return (
    <div ref={ref} className={className}>
      {option ? (
        <ReactEChartsCore
          // echarts-for-react's public ref type predates this wrapper's
          // narrower imperative handle; the runtime shape is compatible.
          ref={chartRef as never}
          echarts={echarts}
          option={option}
          style={{ height: '100%', width: '100%' }}
          notMerge
          lazyUpdate
          onChartReady={handleChartReady}
          onEvents={onEvents}
        />
      ) : null}
    </div>
  );
}
