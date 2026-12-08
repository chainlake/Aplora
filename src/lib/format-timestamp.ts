'use client';

type TFn = (key: string, options?: Record<string, unknown>) => string;

/**
 * Claude-style human-friendly timestamp ("19 hours ago", "Jun 30").
 *
 * Recent dates render as full-word relative time; anything 7+ days old
 * renders as "MMM d" ("Jun 30"), with the year appended when it is not the
 * current year. Compare with overview's `formatRelativeTime`, which uses
 * compact units ("19h ago") and a "yesterday" special case — this one
 * follows Claude's Projects page wording instead.
 */
export function formatHumanFriendlyDate(iso: string, t: TFn, locale: string): string {
  const value = new Date(iso);
  if (Number.isNaN(value.getTime())) return iso;

  const diff = Date.now() - value.getTime();
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;

  if (diff < minute) return t('common.timeJustNow');
  if (diff < hour) return t('common.timeMinuteAgo', { count: Math.floor(diff / minute) });
  if (diff < day) return t('common.timeHourAgo', { count: Math.floor(diff / hour) });
  if (diff < 7 * day) return t('common.timeDayAgo', { count: Math.floor(diff / day) });

  const sameYear = value.getFullYear() === new Date().getFullYear();
  return value.toLocaleDateString(locale, {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' })
  });
}

/**
 * Full absolute timestamp for hover tooltips ("Jun 30, 2026, 5:20 PM
 * GMT+8"). `shortOffset` renders the GMT offset; older ICU builds reject
 * it, so fall back to `short` (e.g. "GMT+8" vs "UTC") rather than throwing.
 */
export function formatFullTimestamp(iso: string, locale: string): string {
  const value = new Date(iso);
  if (Number.isNaN(value.getTime())) return iso;

  const options: Intl.DateTimeFormatOptions = {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true
  };
  try {
    return value.toLocaleString(locale, { ...options, timeZoneName: 'shortOffset' });
  } catch {
    return value.toLocaleString(locale, { ...options, timeZoneName: 'short' });
  }
}
