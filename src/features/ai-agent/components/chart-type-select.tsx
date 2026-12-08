'use client';

import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { NativeSelect } from '@/components/ui/native-select';

export interface ChartTypeOption {
  value: string;
  label: string;
}

/**
 * Full set of chart types the renderer (`specToEChartsOption`) understands and
 * that `ChartEditor` lets you switch an existing chart to. Shared by
 * `ChartEditor` (edit an existing chart's display type) and the Models
 * "Build chart" wizard so the two never drift into two implementations.
 */
export const CHART_TYPE_OPTIONS: ChartTypeOption[] = [
  { value: 'bar', label: 'chartType.bar' },
  { value: 'horizontal_bar', label: 'chartType.horizontal_bar' },
  { value: 'stacked_bar', label: 'chartType.stacked_bar' },
  { value: 'line', label: 'chartType.line' },
  { value: 'area', label: 'chartType.area' },
  { value: 'stacked_area', label: 'chartType.stacked_area' },
  { value: 'pie', label: 'chartType.pie' },
  { value: 'donut', label: 'chartType.donut' },
  { value: 'scatter', label: 'chartType.scatter' }
];

/**
 * Subset accepted by `POST /api/charts` `chartType` CHECK at *create* time AND
 * renderable by `specToEChartsOption`. The "Build chart" wizard passes this so
 * a freshly created chart can never be rejected for an unsupported type.
 *
 * Excludes `donut` (the create endpoint rejects it — a known gateway
 * limitation, also reachable via the Agent's `render_query_metric` zod but it
 * 400s there too) and `table` (accepted by the gateway but has no ECharts
 * preview; tables render as a results grid elsewhere). `horizontal_bar` /
 * `stacked_bar` / `stacked_area` are likewise excluded because the create
 * endpoint only accepts `line | bar | pie | scatter | area | table`.
 */
export const BUILD_CHART_TYPE_OPTIONS: ChartTypeOption[] = CHART_TYPE_OPTIONS.filter((o) =>
  ['bar', 'line', 'area', 'pie', 'scatter'].includes(o.value)
);

export function ChartTypeSelect({
  value,
  onChange,
  types = CHART_TYPE_OPTIONS,
  label,
  id,
  className
}: {
  value: string;
  onChange: (value: string) => void;
  types?: ChartTypeOption[];
  label?: ReactNode;
  id?: string;
  className?: string;
}) {
  const { t } = useTranslation();
  return (
    <label className={cn('grid gap-1 text-xs font-medium', className)}>
      {label}
      <NativeSelect
        id={id}
        className='border-input bg-background h-8 rounded-md border px-2 text-xs outline-none focus-visible:ring-[2px] focus-visible:ring-ring/30'
        value={value}
        onChange={(e) => onChange(e.target.value)}
      >
        {types.map((o) => (
          <option key={o.value} value={o.value}>
            {t(o.label)}
          </option>
        ))}
      </NativeSelect>
    </label>
  );
}
