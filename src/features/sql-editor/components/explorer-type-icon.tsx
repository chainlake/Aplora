'use client';

import { Icons } from '@/components/icons';

/**
 * Case-insensitive, variant-tolerant check for view-type nodes.
 *
 * Backend type values are not guaranteed to be the lowercase literal `'view'`
 * (e.g. `VIEW`, `View`, `MaterializedView`, `materialized_view`). Normalize and
 * match on the " view" suffix so every variant resolves to the same branch.
 */
export function isViewType(type: unknown): boolean {
  const normalized = String(type ?? '')
    .trim()
    .toLowerCase()
    .replaceAll('_', ' ');
  return normalized === 'view' || normalized.endsWith(' view');
}

/**
 * Fallback check against the ClickHouse engine name, used when the list-level
 * `type` field is missing (e.g. a view opened through the AI agent catalog).
 * Engine values: `View`, `MaterializedView`, `LiveView`, etc.
 */
export function isViewEngine(engine: unknown): boolean {
  const normalized = String(engine ?? '')
    .trim()
    .toLowerCase()
    .replaceAll('_', '')
    .replaceAll(' ', '');
  return normalized === 'view' || normalized.endsWith('view');
}

/**
 * Single source of truth for entity-type icons:
 *  - view (incl. materialized/live views) -> eye
 *  - database -> database
 *  - anything else (table / unknown)     -> table
 */
export function EntityTypeIcon({
  type,
  isDatabase,
  className
}: {
  type?: unknown;
  isDatabase?: boolean;
  className?: string;
}) {
  if (isViewType(type)) return <Icons.eye className={className} />;
  if (isDatabase) return <Icons.database className={className} />;
  return <Icons.table className={className} />;
}
