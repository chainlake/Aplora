'use client';

import { cn } from '@/lib/utils';

/**
 * Compact vendor badge used in the explorer sidebar to identify a
 * data source at a glance. Without per-vendor logos on hand (the
 * icon set is intentionally light), a small color-coded chip with
 * the first 1-2 letters of the database type reads as "this is the
 * Postgres one" / "this is the ClickHouse one" without the user
 * having to parse a full label. The color is derived from the
 * dbType string so the same connection always shows the same
 * badge; if a connection's dbType is unknown we fall back to a
 * neutral gray and the raw text.
 */
interface VendorPalette {
  bg: string;
  text: string;
  ring: string;
}

const VENDOR_PALETTE: VendorPalette[] = [
  { bg: 'bg-sky-500/15', text: 'text-sky-700 dark:text-sky-300', ring: 'ring-sky-500/30' },
  {
    bg: 'bg-emerald-500/15',
    text: 'text-emerald-700 dark:text-emerald-300',
    ring: 'ring-emerald-500/30'
  },
  { bg: 'bg-amber-500/15', text: 'text-amber-700 dark:text-amber-300', ring: 'ring-amber-500/30' },
  { bg: 'bg-rose-500/15', text: 'text-rose-700 dark:text-rose-300', ring: 'ring-rose-500/30' },
  {
    bg: 'bg-violet-500/15',
    text: 'text-violet-700 dark:text-violet-300',
    ring: 'ring-violet-500/30'
  },
  { bg: 'bg-cyan-500/15', text: 'text-cyan-700 dark:text-cyan-300', ring: 'ring-cyan-500/30' },
  {
    bg: 'bg-orange-500/15',
    text: 'text-orange-700 dark:text-orange-300',
    ring: 'ring-orange-500/30'
  },
  {
    bg: 'bg-indigo-500/15',
    text: 'text-indigo-700 dark:text-indigo-300',
    ring: 'ring-indigo-500/30'
  }
];

const VENDOR_FALLBACK: VendorPalette = {
  bg: 'bg-muted',
  text: 'text-muted-foreground',
  ring: 'ring-border'
};

/**
 * Stable, dbType-aware palette pick. The same string always maps to
 * the same color (so the user's eye learns "green = postgres,
 * amber = clickhouse") but distinct enough to tell siblings apart
 * in a sidebar that lists 3+ connections.
 */
function pickPalette(dbType: string): VendorPalette {
  const normalized = dbType.trim().toLowerCase();
  if (!normalized) return VENDOR_FALLBACK;
  let hash = 0;
  for (let index = 0; index < normalized.length; index += 1) {
    hash = (hash * 31 + normalized.charCodeAt(index)) | 0;
  }
  return VENDOR_PALETTE[Math.abs(hash) % VENDOR_PALETTE.length] ?? VENDOR_FALLBACK;
}

/**
 * Short label for a vendor badge. Strips common prefixes
 * ("postgresql" -> "PG", "clickhouse" -> "CH", "bigquery" -> "BQ")
 * and falls back to the first 2 letters uppercased.
 */
export function vendorShortLabel(dbType: string): string {
  const normalized = dbType.trim();
  if (!normalized) return '?';
  const lower = normalized.toLowerCase();
  const aliases: Record<string, string> = {
    postgresql: 'PG',
    postgres: 'PG',
    mysql: 'MY',
    mariadb: 'MD',
    mssql: 'MS',
    sqlserver: 'MS',
    clickhouse: 'CH',
    bigquery: 'BQ',
    snowflake: 'SF',
    duckdb: 'DK',
    mongodb: 'MG',
    redis: 'RD',
    trino: 'TR',
    presto: 'PR',
    oracle: 'OR',
    sqlite: 'SQ',
    redshift: 'RS',
    athena: 'AT',
    uploads: 'UP'
  };
  if (aliases[lower]) return aliases[lower];
  // Strip "db" suffix, split on `-`/space/underscore, take first segment.
  const base = lower.replace(/(^|[-_ ])db$/, '');
  const firstSegment = base.split(/[-_ ]+/)[0] ?? base;
  const letters = firstSegment.replace(/[^a-z0-9]/g, '');
  if (!letters) return normalized.slice(0, 2).toUpperCase();
  return letters.slice(0, 2).toUpperCase();
}

interface VendorBadgeProps {
  dbType: string;
  className?: string;
}

export function VendorBadge({ dbType, className }: VendorBadgeProps) {
  const palette = pickPalette(dbType);
  const label = vendorShortLabel(dbType);
  return (
    <span
      aria-hidden='true'
      className={cn(
        'inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-dense font-semibold tracking-tight ring-1 ring-inset',
        palette.bg,
        palette.text,
        palette.ring,
        className
      )}
    >
      {label}
    </span>
  );
}
