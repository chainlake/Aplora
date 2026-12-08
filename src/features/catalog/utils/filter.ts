'use client';

export interface CatalogFilterItem {
  name: string;
}

export function filterCatalogNames<T extends CatalogFilterItem>(
  items: readonly T[],
  query: string
): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...items];
  return items.filter((item) => item.name.toLowerCase().includes(q));
}

export function buildCatalogOpenParams(input: {
  database?: string;
  schema?: string;
  table?: string;
  connectionId?: string | null;
}): URLSearchParams {
  const params = new URLSearchParams();
  if (input.database) params.set('database', input.database);
  if (input.schema) params.set('schema', input.schema);
  if (input.table) params.set('table', input.table);
  if (input.connectionId) params.set('conn', input.connectionId);
  return params;
}
