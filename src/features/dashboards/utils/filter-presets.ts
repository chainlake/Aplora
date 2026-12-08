// Date-range presets for dashboard filter bars (Batch 2).
// Pure helpers (no JSX) so they stay unit-testable under plain node.
// All bounds are local calendar days, formatted as YYYY-MM-DD.

export interface DateRangeValue {
  from: string;
  to: string;
}

function toISODate(date: Date): string {
  const year = date.getFullYear();
  const month = `${date.getMonth() + 1}`.padStart(2, '0');
  const day = `${date.getDate()}`.padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function shiftDays(base: Date, days: number): Date {
  const next = new Date(base.getFullYear(), base.getMonth(), base.getDate());
  next.setDate(next.getDate() + days);
  return next;
}

export interface DateRangePreset {
  id: 'today' | 'last7Days' | 'last30Days' | 'thisMonth';
  labelKey: string;
  range: (today: Date) => DateRangeValue;
}

/** Preset definitions; the component maps labelKey through i18n. */
export const DATE_RANGE_PRESETS: DateRangePreset[] = [
  {
    id: 'today',
    labelKey: 'dashboard.presetToday',
    range: (today) => ({ from: toISODate(today), to: toISODate(today) })
  },
  {
    id: 'last7Days',
    labelKey: 'dashboard.presetLast7Days',
    range: (today) => ({ from: toISODate(shiftDays(today, -6)), to: toISODate(today) })
  },
  {
    id: 'last30Days',
    labelKey: 'dashboard.presetLast30Days',
    range: (today) => ({ from: toISODate(shiftDays(today, -29)), to: toISODate(today) })
  },
  {
    id: 'thisMonth',
    labelKey: 'dashboard.presetThisMonth',
    range: (today) => ({
      from: toISODate(new Date(today.getFullYear(), today.getMonth(), 1)),
      to: toISODate(today)
    })
  }
];

export function applyDatePreset(
  presetId: DateRangePreset['id'],
  today: Date = new Date()
): DateRangeValue {
  const preset = DATE_RANGE_PRESETS.find((p) => p.id === presetId);
  if (!preset) throw new Error(`Unknown date preset: ${presetId}.`);
  return preset.range(today);
}
