import type { DashboardVariable } from '../api/types';

/**
 * Minimal crossfilter helpers (Metabase-style "click a chart to filter the
 * dashboard", first iteration).
 *
 * Design constraints for this first cut:
 * - Only `dimension_filter` / `text` variables are eligible targets. Date
 *   ranges cannot be derived from a single category click.
 * - The clicked value is the ECharts category name (`params.name` on
 *   bar/line/area/pie). Numeric / axis-value clicks on scatter charts are
 *   intentionally ignored — they rarely map to a declared dimension.
 * - Toggle semantics: clicking the currently-applied value clears the filter
 *   (empty string), matching Metabase's crossfilter toggle.
 */

export type EChartsClickParams = {
  componentType?: string;
  seriesType?: string;
  /** Category / slice name for cartesian + pie charts. */
  name?: unknown;
  seriesName?: unknown;
};

/**
 * Extract the clicked category from an ECharts click event payload.
 * Returns null when the click carries no usable category (e.g. scatter
 * axis-value clicks, legend clicks, blank-canvas clicks).
 */
export function extractClickCategory(params: unknown): string | null {
  if (!params || typeof params !== 'object') return null;
  const p = params as EChartsClickParams;
  // Scatter value-axis clicks expose numeric `name` (the x value) — not a
  // dimension member, so they must not drive a dimension filter.
  if (p.seriesType === 'scatter') return null;
  if (typeof p.name === 'string') {
    const trimmed = p.name.trim();
    return trimmed ? trimmed : null;
  }
  if (typeof p.name === 'number' && Number.isFinite(p.name)) {
    return String(p.name);
  }
  return null;
}

/** Variables that a category click can drive. */
export function isCrossfilterEligible(variable: DashboardVariable): boolean {
  return variable.type === 'dimension_filter' || variable.type === 'text';
}

/**
 * Pick the crossfilter target: the first eligible variable in dashboard
 * order. Prefer `dimension_filter` over free `text` when both exist so a
 * click lands on the most constrained control.
 */
export function pickCrossfilterTarget(variables: DashboardVariable[]): DashboardVariable | null {
  const eligible = variables.filter(isCrossfilterEligible);
  if (eligible.length === 0) return null;
  return eligible.find((v) => v.type === 'dimension_filter') ?? eligible[0];
}

/**
 * Toggle semantics for a click: clicking the value that is already applied
 * clears the filter (empty string), otherwise the clicked value applies.
 */
export function nextCrossfilterValue(current: unknown, clicked: string): string {
  return String(current ?? '') === clicked ? '' : clicked;
}
