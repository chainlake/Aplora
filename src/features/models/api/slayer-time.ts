/**
 * SLayer time-bucketing shapes for the semantic playground. The Gateway
 * accepts the day|week|month|quarter|year subset for `time_dimensions`
 * (anything else is a 400 there), so the UI only ever offers these grains
 * and only names the model's declared time column — never an arbitrary
 * SQL expression.
 */

export const SLAYER_TIME_GRAINS = ['day', 'week', 'month', 'quarter', 'year'] as const;

export type SlayerTimeGrain = (typeof SLAYER_TIME_GRAINS)[number];

export interface SlayerTimeDimension {
  dimension: string;
  granularity: SlayerTimeGrain;
}

export function isSlayerTimeGrain(value: unknown): value is SlayerTimeGrain {
  return (
    typeof value === 'string' && (SLAYER_TIME_GRAINS as readonly string[]).includes(value)
  );
}

export interface TimeDimensionDecl {
  name: string;
  column: string;
}

/**
 * Resolve the queryable dimension that maps to the model's declared time
 * column. Returns null when the model declares no time column or no
 * dimension maps to it — callers hide the bucketing control in that case.
 */
export function resolveModelTimeDimension(
  dimensions: TimeDimensionDecl[],
  timeColumn: string | null
): string | null {
  if (!timeColumn || !timeColumn.trim()) return null;
  return dimensions.find((dim) => dim.column === timeColumn)?.name ?? null;
}

/**
 * Build the `timeDimensions` payload for `/api/slayer/query`. Returns
 * undefined (field omitted, backward compatible) when bucketing is off or
 * no time dimension resolved — the Gateway treats a missing field exactly
 * like the old requests.
 */
export function buildSlayerTimeDimensions(
  timeDimension: string | null,
  grain: string
): SlayerTimeDimension[] | undefined {
  if (!timeDimension || !isSlayerTimeGrain(grain)) return undefined;
  return [{ dimension: timeDimension, granularity: grain }];
}
